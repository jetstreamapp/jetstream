import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DbCacheProvider } from '../db-cache-provider.config';

const dbMock = await vi.hoisted(async () =>
  (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
);

vi.mock('../api-db-config', () => ({ prisma: dbMock }));

const { CacheEntry } = dbMock.orm.public;

/** The shape of the error the database driver raises for a duplicate key */
function sqlError(sqlState: string) {
  return Object.assign(new Error('query failed'), { kind: 'sql_query', sqlState });
}

/** Runs a `where` callback against a recording model, e.g. `id.lt(date)` becomes `{ id: { lt: date } }` */
function describeFilter(filter: (model: unknown) => unknown) {
  const model = new Proxy(
    {},
    {
      get: (_target, field: string) =>
        new Proxy({}, { get: (_operators, operator: string) => (value: unknown) => ({ [field]: { [operator]: value } }) }),
    },
  );
  return filter(model);
}

describe('DbCacheProvider.consumeOnceAsync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    CacheEntry.deleteAndCount.mockResolvedValue(0);
  });

  it('returns true when the key has not been consumed yet (INSERT succeeds)', async () => {
    CacheEntry.create.mockResolvedValueOnce({});
    const provider = new DbCacheProvider('saml:test', 60_000);

    const result = await provider.consumeOnceAsync('assertion-id-1');

    expect(result).toBe(true);
    expect(CacheEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'saml:test:assertion-id-1',
        value: '1',
      }),
    );
  });

  it('reclaims an expired row for the same key so a stale marker does not block a new first use', async () => {
    CacheEntry.deleteAndCount.mockResolvedValueOnce(1);
    CacheEntry.create.mockResolvedValueOnce({});
    const provider = new DbCacheProvider('saml:test', 60_000);

    const result = await provider.consumeOnceAsync('assertion-id-1');

    expect(result).toBe(true);
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    expect(CacheEntry.where).toHaveBeenNthCalledWith(1, { key: 'saml:test:assertion-id-1' });
    expect(describeFilter(CacheEntry.where.mock.calls[1][0])).toEqual({ expiresAt: { lt: expect.any(Date) } });
    expect(CacheEntry.deleteAndCount).toHaveBeenCalledTimes(1);
    expect(CacheEntry.create).toHaveBeenCalled();
  });

  it('returns false when the key is already present (unique-key violation)', async () => {
    CacheEntry.create.mockRejectedValueOnce(sqlError('23505'));
    const provider = new DbCacheProvider('saml:test', 60_000);

    const result = await provider.consumeOnceAsync('assertion-id-1');

    expect(result).toBe(false);
  });

  it('namespaces the key so two providers do not collide on the same id', async () => {
    CacheEntry.create.mockResolvedValue({});
    const providerA = new DbCacheProvider('saml:consumed-assertion', 60_000);
    const providerB = new DbCacheProvider('saml:authn-request', 60_000);

    await providerA.consumeOnceAsync('shared-id');
    await providerB.consumeOnceAsync('shared-id');

    const firstCall = CacheEntry.create.mock.calls[0][0];
    const secondCall = CacheEntry.create.mock.calls[1][0];
    expect(firstCall.key).toBe('saml:consumed-assertion:shared-id');
    expect(secondCall.key).toBe('saml:authn-request:shared-id');
  });

  it('rethrows other errors so unexpected failures are not silently treated as replays', async () => {
    const unexpected = sqlError('08006');
    CacheEntry.create.mockRejectedValueOnce(unexpected);
    const provider = new DbCacheProvider('saml:test', 60_000);

    await expect(provider.consumeOnceAsync('assertion-id-1')).rejects.toBe(unexpected);
  });

  it('writes an expiration derived from ttlMs so stale entries are cleaned up lazily', async () => {
    CacheEntry.create.mockResolvedValueOnce({});
    const provider = new DbCacheProvider('saml:test', 5 * 60_000);

    const before = Date.now();
    await provider.consumeOnceAsync('assertion-id-1');
    const after = Date.now();

    const { createdAt, expiresAt } = CacheEntry.create.mock.calls[0][0];
    expect(createdAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(createdAt.getTime()).toBeLessThanOrEqual(after);
    expect(expiresAt.getTime() - createdAt.getTime()).toBe(5 * 60_000);
  });
});

describe('DbCacheProvider.incrementAsync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the total the database reports after the atomic upsert', async () => {
    dbMock.query.mockResolvedValueOnce([{ value: '3' }]);
    const provider = new DbCacheProvider('auth:2fa-attempts', 60_000);

    await expect(provider.incrementAsync('user-1')).resolves.toBe(3);
    expect(dbMock.query).toHaveBeenCalledTimes(1);
  });

  it('parameterizes the namespaced key and a window derived from ttlMs', async () => {
    dbMock.query.mockResolvedValueOnce([{ value: '1' }]);
    const before = Date.now();
    const provider = new DbCacheProvider('auth:2fa-attempts', 60_000);

    await provider.incrementAsync('user-1');

    // Tagged-template call: the first argument is the SQL fragments, the rest are the bound values.
    const [, dbKey, { value: now }, { value: expiresAt }] = dbMock.raw.sql.mock.calls[0] as [
      unknown,
      string,
      { value: Date },
      { value: Date },
    ];
    expect(dbKey).toBe('auth:2fa-attempts:user-1');
    expect(expiresAt.getTime() - now.getTime()).toBe(60_000);
    expect(now.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('treats a missing row in the result as the first increment', async () => {
    dbMock.query.mockResolvedValueOnce([]);
    const provider = new DbCacheProvider('auth:2fa-attempts', 60_000);

    await expect(provider.incrementAsync('user-1')).resolves.toBe(1);
  });
});
