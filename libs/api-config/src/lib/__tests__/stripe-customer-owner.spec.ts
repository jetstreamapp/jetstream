import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  StripeCustomerOwnershipError,
  withStripeCustomerOwner,
  withStripeCustomerOwnerTransaction,
  withTeamStripeSeatMutationLock,
} from '../stripe-customer-owner';

const dbMock = await vi.hoisted(async () =>
  (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
);
const client = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn() }));
vi.mock('../api-db-config', () => ({
  stripeCustomerLockPool: { connect: async () => client },
  prisma: dbMock,
}));
vi.mock('../api-logger', () => ({ logger: { warn: vi.fn() } }));

describe('Stripe customer ownership', () => {
  const user = { userId: 'user-1' };
  const team = { teamId: 'team-1' };
  const operation = vi.fn(async () => 'portal-session');

  beforeEach(() => vi.clearAllMocks());

  it.each([
    [user, { ...user, teamId: null }],
    [team, { ...team, userId: null }],
  ])('keeps the remote operation inside the PostgreSQL transaction for owner %o', async (owner, binding) => {
    client.query.mockResolvedValue({ rows: [binding] });
    await expect(withStripeCustomerOwner('cus_1', owner, operation)).resolves.toBe('portal-session');
    expect(client.query.mock.calls).toEqual([
      ['BEGIN'],
      [expect.stringContaining('lock_timeout')],
      [expect.stringContaining('pg_advisory_xact_lock'), ['cus_1']],
      [expect.stringContaining('FROM stripe_customer_owner'), ['cus_1']],
      ['COMMIT'],
    ]);
    expect(operation.mock.invocationCallOrder[0]).toBeGreaterThan(client.query.mock.invocationCallOrder[3]);
    expect(operation.mock.invocationCallOrder[0]).toBeLessThan(client.query.mock.invocationCallOrder[4]);
    expect(client.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each([
    [user, { userId: null, ...team }],
    [team, { teamId: null, ...user }],
    [user, { ...team, ...user }],
    [team, { ...team, ...user }],
  ])('blocks a conflicting or disputed customer even during checkout', async (owner, binding) => {
    client.query.mockResolvedValue({ rows: [binding] });
    await expect(withStripeCustomerOwner('cus_1', owner, operation, { allowUnclaimed: true })).rejects.toBeInstanceOf(
      StripeCustomerOwnershipError,
    );
    expect(operation).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('requires explicit permission to use an unbound customer', async () => {
    client.query.mockResolvedValue({ rows: [] });
    await expect(withStripeCustomerOwner('cus_1', user, operation)).rejects.toBeInstanceOf(StripeCustomerOwnershipError);
    expect(operation).not.toHaveBeenCalled();
    await expect(withStripeCustomerOwner('cus_1', user, operation, { allowUnclaimed: true })).resolves.toBe('portal-session');
  });

  it.each([false, true])('releases the connection after Stripe fails (rollback error %s)', async (rollbackFails) => {
    client.query.mockImplementation(async (sql: string) => {
      if (rollbackFails && sql === 'ROLLBACK') {
        throw new Error('connection closed');
      }
      return { rows: [{ ...user, teamId: null }] };
    });
    operation.mockRejectedValueOnce(new Error('Stripe unavailable'));
    await expect(withStripeCustomerOwner('cus_1', user, operation)).rejects.toThrow('Stripe unavailable');
    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledExactlyOnceWith(rollbackFails);
  });

  it('returns the result and drops the connection when the lock transaction cannot commit', async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql === 'COMMIT') {
        throw new Error('connection closed');
      }
      return { rows: [{ ...user, teamId: null }] };
    });
    await expect(withStripeCustomerOwner('cus_1', user, operation)).resolves.toBe('portal-session');
    expect(client.query).not.toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('checks ownership and writes against the same Prisma transaction', async () => {
    const { StripeCustomerOwner } = dbMock.orm.public;
    StripeCustomerOwner.first.mockResolvedValue({ ...team, userId: null });
    await withStripeCustomerOwnerTransaction('cus_1', team, operation);
    expect(StripeCustomerOwner.first).toHaveBeenCalledWith({ customerId: 'cus_1' });
    // The customer lock is taken before the owner is read
    expect(dbMock.raw.sql).toHaveBeenCalledWith(expect.arrayContaining([expect.stringContaining('pg_advisory_xact_lock')]), 'cus_1');
    expect(dbMock.query).toHaveBeenCalledBefore(StripeCustomerOwner.first);
    expect(StripeCustomerOwner.first).toHaveBeenCalledBefore(operation);
    expect(operation).toHaveBeenCalledExactlyOnceWith(dbMock);
  });
});

describe('team seat change lock', () => {
  it.each([false, true])('holds a separate advisory lock until the operation settles (failure %s)', async (fail) => {
    client.query.mockReset();
    client.release.mockClear();
    const operation = vi.fn(async () => {
      expect(client.query).toHaveBeenLastCalledWith('SELECT pg_advisory_xact_lock(hashtextextended($1, 193742))', ['team-1']);
      expect(client.release).not.toHaveBeenCalled();
      if (fail) throw new Error('Stripe unavailable');
      return 'done';
    });
    const result = withTeamStripeSeatMutationLock('TEAM-1', operation);
    if (fail) await expect(result).rejects.toThrow('Stripe unavailable');
    else await expect(result).resolves.toBe('done');
    expect(client.query).toHaveBeenNthCalledWith(1, 'BEGIN');
    expect(client.query).toHaveBeenLastCalledWith(fail ? 'ROLLBACK' : 'COMMIT');
    expect(client.release).toHaveBeenCalledExactlyOnceWith(false);
  });
});
