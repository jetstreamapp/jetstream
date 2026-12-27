import type { DbClient } from '@jetstream/prisma';
import { createDbMock, type DbMock } from '@jetstream/prisma/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { syncBlockedEmailDomains } from '../utils/blocked-email-domain-sync.utils';

vi.mock('../config/logger.config', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../config/env-config', () => ({
  ENV: { BLOCKED_EMAIL_DOMAIN_LIST_URL: 'https://example.com/blocklist.conf' },
}));

/** The sync aborts below 5000 usable domains, so every fixture needs enough filler to clear that. */
function buildList(...domains: string[]) {
  const filler = Array.from({ length: 5200 }, (_, i) => `filler-${i}.example`);
  return ['// comment line', '', ...filler, ...domains].join('\n');
}

/** Runs a query callback against a recording model, e.g. `id.in(ids)` becomes `{ id: { in: ids } }` */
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

function mockPrisma(existingRows: { domain: string; source: 'MANUAL' | 'LIST_SYNC' }[] = []) {
  const dbMock = createDbMock();
  const { BlockedEmailDomain } = dbMock.orm.public;
  BlockedEmailDomain.all.mockResolvedValue(existingRows);
  BlockedEmailDomain.createAll.mockImplementation((rows: { domain: string }[]) => Promise.resolve(rows));
  BlockedEmailDomain.deleteAndCount.mockResolvedValue(0);
  BlockedEmailDomain.aggregate.mockResolvedValue({ total: 0 });
  return dbMock;
}

/** The mock only implements what the sync touches; keeping it untyped preserves the vi.fn() call records. */
const asPrismaClient = (mock: DbMock) => mock as unknown as DbClient;

const insertedRows = (prisma: DbMock): { domain: string }[] =>
  prisma.orm.public.BlockedEmailDomain.createAll.mock.calls.flatMap(([rows]) => rows);

const insertedDomains = (prisma: DbMock) => insertedRows(prisma).map(({ domain }) => domain);

function mockFetchResponse(body: string, ok = true, status = 200) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok, status, statusText: 'Error', text: () => Promise.resolve(body) }));
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.TEST_MODE;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('syncBlockedEmailDomains', () => {
  it('should insert domains that are not already stored', async () => {
    mockFetchResponse(buildList('burner.example'));
    const prisma = mockPrisma();

    const result = await syncBlockedEmailDomains(asPrismaClient(prisma));

    expect(result.added).toBe(5201);
    expect(result.removed).toBe(0);
    const inserted = insertedRows(prisma);
    expect(inserted).toContainEqual({ domain: 'burner.example', blocked: true, source: 'LIST_SYNC' });
  });

  it('should skip comments and malformed entries', async () => {
    mockFetchResponse(buildList('# hash comment', 'not a domain', 'no-dot', 'valid.example'));
    const prisma = mockPrisma();

    const result = await syncBlockedEmailDomains(asPrismaClient(prisma));

    expect(result.skippedInvalid).toBe(2);
    expect(result.fetched).toBe(5201);
  });

  it('should leave the seeded forwarding-service allowlist rows alone when the upstream list includes them', async () => {
    mockFetchResponse(buildList('privaterelay.appleid.com', 'duck.com', 'burner.example'));
    const prisma = mockPrisma([
      { domain: 'privaterelay.appleid.com', source: 'MANUAL' },
      { domain: 'duck.com', source: 'MANUAL' },
    ]);

    await syncBlockedEmailDomains(asPrismaClient(prisma));

    const inserted = insertedDomains(prisma);
    expect(inserted).not.toContain('privaterelay.appleid.com');
    expect(inserted).not.toContain('duck.com');
    expect(prisma.orm.public.BlockedEmailDomain.deleteAndCount).not.toHaveBeenCalled();
  });

  it('should delete only LIST_SYNC rows that fell off the upstream list', async () => {
    mockFetchResponse(buildList('still-listed.example'));
    const prisma = mockPrisma([
      { domain: 'still-listed.example', source: 'LIST_SYNC' },
      { domain: 'delisted.example', source: 'LIST_SYNC' },
      { domain: 'hand-added.example', source: 'MANUAL' },
    ]);

    await syncBlockedEmailDomains(asPrismaClient(prisma));

    const { BlockedEmailDomain } = prisma.orm.public;
    expect(describeFilter(BlockedEmailDomain.where.mock.calls[0][0])).toEqual({ domain: { in: ['delisted.example'] } });
    expect(BlockedEmailDomain.where).toHaveBeenNthCalledWith(2, { source: 'LIST_SYNC' });
    expect(BlockedEmailDomain.deleteAndCount).toHaveBeenCalledTimes(1);
  });

  it('should never rewrite a domain that already has a row, so a MANUAL allowlist entry survives', async () => {
    mockFetchResponse(buildList('burner.example'));
    const prisma = mockPrisma([{ domain: 'burner.example', source: 'MANUAL' }]);

    await syncBlockedEmailDomains(asPrismaClient(prisma));

    expect(insertedDomains(prisma)).not.toContain('burner.example');
  });

  it('should abort without writing when the list comes back suspiciously short', async () => {
    mockFetchResponse(['a.example', 'b.example'].join('\n'));
    const prisma = mockPrisma([{ domain: 'delisted.example', source: 'LIST_SYNC' }]);

    await expect(syncBlockedEmailDomains(asPrismaClient(prisma))).rejects.toThrow(/expected at least 5000/);
    expect(prisma.orm.public.BlockedEmailDomain.createAll).not.toHaveBeenCalled();
    expect(prisma.orm.public.BlockedEmailDomain.deleteAndCount).not.toHaveBeenCalled();
  });

  it('should abort without writing when a run would remove more domains than a real delisting ever does', async () => {
    // Clears the size floor, but is missing every one of 501 previously synced domains.
    mockFetchResponse(buildList());
    const prisma = mockPrisma(Array.from({ length: 501 }, (_, i) => ({ domain: `delisted-${i}.example`, source: 'LIST_SYNC' as const })));

    await expect(syncBlockedEmailDomains(asPrismaClient(prisma))).rejects.toThrow(/would remove 501 domains/);
    expect(prisma.orm.public.BlockedEmailDomain.createAll).not.toHaveBeenCalled();
    expect(prisma.orm.public.BlockedEmailDomain.deleteAndCount).not.toHaveBeenCalled();
  });

  it('should throw without writing when the fetch fails', async () => {
    mockFetchResponse('', false, 503);
    const prisma = mockPrisma();

    await expect(syncBlockedEmailDomains(asPrismaClient(prisma))).rejects.toThrow(/503/);
    expect(prisma.orm.public.BlockedEmailDomain.createAll).not.toHaveBeenCalled();
  });

  it('should report counts without writing in test mode', async () => {
    process.env.TEST_MODE = 'true';
    mockFetchResponse(buildList('burner.example'));
    const prisma = mockPrisma([{ domain: 'delisted.example', source: 'LIST_SYNC' }]);

    const result = await syncBlockedEmailDomains(asPrismaClient(prisma));

    expect(result.testMode).toBe(true);
    expect(result.added).toBe(5201);
    expect(result.removed).toBe(1);
    expect(prisma.orm.public.BlockedEmailDomain.createAll).not.toHaveBeenCalled();
    expect(prisma.orm.public.BlockedEmailDomain.deleteAndCount).not.toHaveBeenCalled();
  });
});
