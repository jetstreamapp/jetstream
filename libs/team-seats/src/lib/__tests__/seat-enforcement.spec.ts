import { prisma } from '@jetstream/api-config';
import { createDbMock, DbMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assertSeatAvailable, checkSeatAvailability, getTeamSeatSummary, SeatLimitError, withTeamLock } from '../seat-enforcement';

vi.mock('@jetstream/api-config', async () => ({
  prisma: (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  ENV: {},
}));

const db = prisma as unknown as DbMock;

/** Evaluates every filter a model was queried with, turning the callback form into a plain object */
function filtersOf(model: DbMock['orm']['public'][string]) {
  const fields: any = new Proxy(
    {},
    {
      get: (_target, field: string) => ({
        in: (value: unknown) => ({ [field]: { in: value } }),
        gte: (value: unknown) => ({ [field]: { gte: value } }),
      }),
    },
  );
  return model.where.mock.calls.map(([filter]) => (typeof filter === 'function' ? filter(fields) : filter));
}

function mockTeam({ licenseCountLimit = 5, pendingSeatQuantity = null as number | null, billingStatus = 'ACTIVE' } = {}) {
  db.orm.public['Team'].firstOrThrow.mockResolvedValue({
    billingStatus,
    billingAccount: { licenseCountLimit, pendingSeatQuantity, pendingSeatEffectiveAt: null },
  });
}

beforeEach(() => Object.assign(db, createDbMock()));

describe('withTeamLock', () => {
  it('locks the team row inside a transaction, with a bounded wait, before running the callback', async () => {
    const order: string[] = [];
    db.execute.mockImplementation(async () => {
      order.push('lock timeout');
    });
    db.query.mockImplementation(async () => {
      order.push('lock');
      return [];
    });

    const result = await withTeamLock('team-1', async () => {
      order.push('callback');
      return 'done';
    });

    expect(result).toBe('done');
    expect(order).toEqual(['lock timeout', 'lock', 'callback']);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    const [[timeoutStrings], [lockStrings, teamId]] = db.raw.sql.mock.calls;
    expect(timeoutStrings.join('?')).toBe("SET LOCAL lock_timeout = '15s'");
    expect(lockStrings.join('?')).toContain('FOR UPDATE');
    expect(teamId).toBe('team-1');
  });
});

describe('getTeamSeatSummary', () => {
  it('counts active billable members and unexpired billable invitations', async () => {
    mockTeam({ licenseCountLimit: 5 });
    db.orm.public['TeamMember'].aggregate.mockResolvedValue({ total: 3 });
    db.orm.public['TeamMemberInvitation'].aggregate.mockResolvedValue({ total: 1 });

    const now = new Date('2026-09-10T00:00:00Z');
    const { seats } = await getTeamSeatSummary(prisma, { teamId: 'team-1', now });

    expect(seats).toEqual(expect.objectContaining({ purchased: 5, used: 3, reserved: 1, available: 1 }));
    expect(filtersOf(db.orm.public['Team'])).toEqual([{ id: 'team-1' }]);
    expect(filtersOf(db.orm.public['TeamMember'])).toEqual([{ teamId: 'team-1', status: 'ACTIVE' }, { role: { in: ['ADMIN', 'MEMBER'] } }]);
    expect(filtersOf(db.orm.public['TeamMemberInvitation'])).toEqual([
      { teamId: 'team-1' },
      { role: { in: ['ADMIN', 'MEMBER'] } },
      { expiresAt: { gte: now } },
    ]);
  });

  it('is unlimited when the team has no billing account', async () => {
    db.orm.public['Team'].firstOrThrow.mockResolvedValue({ billingStatus: 'ACTIVE', billingAccount: null });
    db.orm.public['TeamMember'].aggregate.mockResolvedValue({ total: 2 });
    db.orm.public['TeamMemberInvitation'].aggregate.mockResolvedValue({ total: 0 });

    const { seats } = await getTeamSeatSummary(prisma, { teamId: 'team-1' });
    expect(seats.isUnlimited).toBe(true);
  });
});

describe('assertSeatAvailable', () => {
  it('throws PAST_DUE for both kinds regardless of availability', async () => {
    mockTeam({ licenseCountLimit: 10, billingStatus: 'PAST_DUE' });
    db.orm.public['TeamMember'].aggregate.mockResolvedValue({ total: 0 });
    db.orm.public['TeamMemberInvitation'].aggregate.mockResolvedValue({ total: 0 });

    await expect(assertSeatAvailable(prisma, { teamId: 'team-1', kind: 'ADD' })).rejects.toMatchObject({ code: 'PAST_DUE', kind: 'ADD' });
    await expect(assertSeatAvailable(prisma, { teamId: 'team-1', kind: 'ACCEPT_INVITATION' })).rejects.toMatchObject({ code: 'PAST_DUE' });
  });

  it('throws NO_SEATS with the seat snapshot attached when the cap is reached', async () => {
    mockTeam({ licenseCountLimit: 3 });
    db.orm.public['TeamMember'].aggregate.mockResolvedValue({ total: 2 });
    db.orm.public['TeamMemberInvitation'].aggregate.mockResolvedValue({ total: 1 });

    const error = await assertSeatAvailable(prisma, { teamId: 'team-1', kind: 'ADD' }).catch((ex) => ex);
    expect(error).toBeInstanceOf(SeatLimitError);
    expect(error.code).toBe('NO_SEATS');
    expect(error.role).toBeNull();
    expect(error.seats).toEqual(expect.objectContaining({ purchased: 3, used: 2, reserved: 1, available: 0 }));
  });

  it('carries the role being granted and exposes the API-facing status and additionalData without an import', async () => {
    mockTeam({ licenseCountLimit: 1 });
    db.orm.public['TeamMember'].aggregate.mockResolvedValue({ total: 1 });
    db.orm.public['TeamMemberInvitation'].aggregate.mockResolvedValue({ total: 0 });

    const error: SeatLimitError = await assertSeatAvailable(prisma, { teamId: 'team-1', kind: 'ADD', role: 'ADMIN' }).catch((ex) => ex);
    expect(error.role).toBe('ADMIN');
    expect(error.status).toBe(400);
    expect(error.additionalData).toEqual({ code: 'NO_SEATS', kind: 'ADD', role: 'ADMIN', seats: error.seats });
  });

  it('keeps the team seat counts out of the response for someone accepting an invitation', async () => {
    mockTeam({ licenseCountLimit: 1 });
    db.orm.public['TeamMember'].aggregate.mockResolvedValue({ total: 1 });
    db.orm.public['TeamMemberInvitation'].aggregate.mockResolvedValue({ total: 0 });

    const error: SeatLimitError = await assertSeatAvailable(prisma, { teamId: 'team-1', kind: 'ACCEPT_INVITATION', role: 'MEMBER' }).catch(
      (ex) => ex,
    );
    expect(error.additionalData).toEqual({ code: 'NO_SEATS', kind: 'ACCEPT_INVITATION', role: 'MEMBER', seats: null });
    // The audit entry still records the snapshot
    expect(error.seats).toEqual(expect.objectContaining({ purchased: 1, used: 1 }));
  });

  it('passes when a null limit means unlimited', async () => {
    mockTeam({ licenseCountLimit: null as unknown as number });
    db.orm.public['TeamMember'].aggregate.mockResolvedValue({ total: 50 });
    db.orm.public['TeamMemberInvitation'].aggregate.mockResolvedValue({ total: 50 });

    await expect(assertSeatAvailable(prisma, { teamId: 'team-1', kind: 'ADD' })).resolves.toEqual(
      expect.objectContaining({ isUnlimited: true }),
    );
  });
});

describe('checkSeatAvailability', () => {
  it('returns the limit error instead of throwing', async () => {
    mockTeam({ licenseCountLimit: 1 });
    db.orm.public['TeamMember'].aggregate.mockResolvedValue({ total: 1 });
    db.orm.public['TeamMemberInvitation'].aggregate.mockResolvedValue({ total: 0 });

    const result = await checkSeatAvailability(prisma, { teamId: 'team-1', kind: 'ADD' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('NO_SEATS');
    }
  });

  it('rethrows unexpected errors', async () => {
    db.orm.public['Team'].firstOrThrow.mockRejectedValue(new Error('db down'));
    await expect(checkSeatAvailability(prisma, { teamId: 'team-1', kind: 'ADD' })).rejects.toThrow('db down');
  });
});
