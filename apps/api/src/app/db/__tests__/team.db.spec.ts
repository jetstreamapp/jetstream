/**
 * Seat enforcement in the membership paths. A seat is checked only when a change makes a member (or
 * invitation) start consuming one, every check runs inside the team seat lock, and a rejected check
 * aborts before anything is written. The last-admin invariant shares the same lock.
 */
import { prisma } from '@jetstream/api-config';
import { OauthProviderType, SsoProviderType } from '@jetstream/auth/types';
import { createDbMock, DbMock, ModelMock } from '@jetstream/prisma/testing';
import { SeatLimitError } from '@jetstream/team-seats';
import { TeamAccessProfileRequest, TeamAccessProfileUpdateRequest, TeamInvitationRequest, TeamSeatSummary } from '@jetstream/types';
import { beforeEach, describe, expect, it, Mock, vi } from 'vitest';
import { NotAllowedError, NotFoundError, UserFacingError } from '../../utils/error-handler';
import * as teamDb from '../team.db';

const teamSeatsMock = vi.hoisted(() => ({
  withTeamLock: vi.fn(),
  assertSeatAvailable: vi.fn(),
  addMemberFromInvitation: vi.fn(),
  findDefaultAccessProfileId: vi.fn(),
}));

vi.mock('@jetstream/api-config', async () => ({
  prisma: (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
  ENV: {},
  assertStripeCustomerOwner: vi.fn(),
  lockStripeCustomer: vi.fn(),
  StripeCustomerOwnershipError: class extends Error {},
  getExceptionLog: (error: unknown) => ({ error: error instanceof Error ? error.message : error }),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  DbCacheProvider: vi.fn().mockImplementation(function () {
    this.saveAsync = vi.fn().mockResolvedValue(null);
    this.getAsync = vi.fn().mockResolvedValue(null);
    this.removeAsync = vi.fn().mockResolvedValue(null);
    this.consumeOnceAsync = vi.fn().mockResolvedValue(true);
  }),
  rollbarServer: { error: vi.fn(), warn: vi.fn() },
}));

// The lock runs the callback against the same prisma mock so tx.* calls resolve to the per-test
// mocks; the seat math helpers (isBillableRole, isSeatConsumingMember, ...) stay real.
vi.mock('@jetstream/team-seats', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jetstream/team-seats')>();
  return { ...actual, ...teamSeatsMock };
});

/** Stands in for the field accessor of a `where` callback, so a filter can be asserted on as a plain object */
function fieldRecorder(field = ''): any {
  return new Proxy(
    {},
    {
      get: (_target, property: string) => {
        if (['eq', 'neq', 'in', 'notIn', 'gte', 'lte'].includes(property)) {
          return (value: unknown) => ({ [field]: { [property]: value } });
        }
        if (property === 'some') {
          return (filter: unknown) => ({ [field]: { some: filter } });
        }
        return fieldRecorder(property);
      },
    },
  );
}

function toFilter(filter: unknown) {
  return typeof filter === 'function' ? filter(fieldRecorder()) : filter;
}

/** Every filter a model was queried with, in order */
function filtersOf(model: ModelMock) {
  return model.where.mock.calls.map(([filter]) => toFilter(filter));
}

/** Runs a fragment or include refinement against a stand-in collection to see what it selects and filters */
function recordQuery(build: (collection: any) => unknown) {
  const query = { select: [] as string[], where: [] as unknown[], include: {} as Record<string, any> };
  const collection: any = new Proxy(
    {},
    {
      get:
        (_target, method: string) =>
        (first: any, second: any, ...rest: any[]) => {
          if (method === 'select') {
            query.select.push(first, second, ...rest);
          } else if (method === 'where') {
            query.where.push(toFilter(first));
          } else if (method === 'include' && second) {
            query.include[first] = recordQuery(second);
          } else if (method === 'with') {
            first?.(collection);
          }
          return collection;
        },
    },
  );
  build(collection);
  return query;
}

const db = prisma as unknown as DbMock;

/** `TeamMember.first` answers several different reads, told apart by the columns each one selects */
const memberReads = {
  /** The running user's role, re-read under the team lock */
  actor: vi.fn(),
  /** The target's role and status, read by the last-admin guard */
  state: vi.fn(),
  /** Whether an invitee has since joined a team */
  membership: vi.fn(),
};
/** The check that a profile belongs to the team, apart from reads of the whole profile */
const ownedAccessProfileRead = vi.fn();

function resetDbMock() {
  Object.assign(db, createDbMock());
  const { Team, TeamMember, TeamMemberInvitation, TeamAccessProfile } = db.orm.public;

  const readsBySelection: Record<string, Mock> = {
    role: memberReads.actor,
    'role,status': memberReads.state,
    teamId: memberReads.membership,
  };
  TeamMember.select.mockImplementation((...fields: string[]) => {
    const read = readsBySelection[fields.join()];
    return read ? { ...TeamMember, first: read } : TeamMember;
  });
  TeamAccessProfile.select.mockImplementation(() => ({ ...TeamAccessProfile, first: ownedAccessProfileRead }));
}

const TEAM_ID = 'team-id';
const USER_ID = 'user-id';
// updateTeamMemberRole validates its request, which requires profile ids to be uuids
const ACCESS_PROFILE_ID = '6b1f8d4e-2c3a-4e5f-9a7b-1c2d3e4f5a6b';
const OTHER_ACCESS_PROFILE_ID = '0d9c8b7a-6f5e-4d3c-8b2a-1f0e9d8c7b6a';

function makeSeatSummary(overrides: Partial<TeamSeatSummary> = {}): TeamSeatSummary {
  return {
    purchased: 5,
    pending: null,
    pendingEffectiveAt: null,
    effective: 5,
    used: 2,
    reserved: 1,
    available: 2,
    includedSeats: 0,
    isUnlimited: false,
    isOverAllocated: false,
    ...overrides,
  };
}

function makeSeatLimitError(kind: 'ADD' | 'ACCEPT_INVITATION' = 'ADD') {
  return new SeatLimitError({ code: 'NO_SEATS', teamId: TEAM_ID, kind, seats: makeSeatSummary({ available: 0 }) });
}

function makeFullTeamMember(role: string, status = 'ACTIVE') {
  const now = new Date();
  return {
    teamId: TEAM_ID,
    userId: USER_ID,
    role,
    status,
    createdAt: now,
    updatedAt: now,
    user: {
      id: USER_ID,
      email: 'user@example.com',
      name: 'Test User',
      lastLoggedIn: null,
      emailVerified: true,
      passwordUpdatedAt: null,
      hasPasswordSet: false,
      authFactors: [],
      identities: [],
    },
  };
}

function makePreReadMember(role: string, status = 'ACTIVE') {
  return { role, status, user: { email: 'user@example.com' } };
}

function makeInvitation(overrides: Record<string, unknown> = {}) {
  const now = new Date();
  return {
    id: 'invite-id',
    email: 'invitee@example.com',
    expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
    lastSentAt: now,
    role: 'MEMBER',
    team: { name: 'Test Team' },
    token: 'token',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeSqlError(sqlState: string) {
  return Object.assign(new Error('Database error'), { kind: 'sql_query', sqlState });
}

/** Evaluates the callback form of an update, which is used to increment the version in the database */
function toUpdateData(update: Mock) {
  const [data] = update.mock.calls[0];
  return data({ version: 'version' }, { fns: { raw: (_strings: unknown, column: string) => ({ returns: () => `${column} + 1` }) } });
}

/** An access profile row as selected by team.db, including the assignment counts */
function makeAccessProfileRecord({
  members = 0,
  invitations = 0,
  ...overrides
}: { members?: number; invitations?: number } & Record<string, unknown> = {}) {
  const now = new Date();
  return {
    id: 'profile-1',
    name: 'Read only',
    description: null,
    policy: { v: 1, tools: ['query'], operations: [], surfaces: [] },
    isDefault: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
    members,
    invitations,
    ...overrides,
  };
}

/**
 * Marks when the team seat lock is released, so a test can assert a call happened inside the locked
 * callback rather than before or after it. Returns the assertion.
 */
function trackTeamSeatLockWindow() {
  const lockReleased = vi.fn();
  teamSeatsMock.withTeamLock.mockImplementation(async (_teamId: string, fn: (tx: unknown) => Promise<unknown>) => {
    try {
      return await fn(db);
    } finally {
      lockReleased();
    }
  });
  return function expectCalledUnderLock(mockFn: Mock, callIndex = 0) {
    const callOrder = mockFn.mock.invocationCallOrder[callIndex];
    expect(callOrder).toBeGreaterThan(teamSeatsMock.withTeamLock.mock.invocationCallOrder[0]);
    expect(callOrder).toBeLessThan(lockReleased.mock.invocationCallOrder[0]);
  };
}

beforeEach(() => {
  // resetAllMocks (not clearAllMocks) also drains mockResolvedValueOnce queues: the "aborts before the
  // write" tests queue an update result that is never consumed and would leak into the next test.
  vi.resetAllMocks();
  resetDbMock();
  teamSeatsMock.withTeamLock.mockImplementation(async (_teamId: string, fn: (tx: unknown) => Promise<unknown>) => fn(db));
  teamSeatsMock.assertSeatAvailable.mockResolvedValue(makeSeatSummary());
  teamSeatsMock.addMemberFromInvitation.mockResolvedValue({ role: 'MEMBER', status: 'ACTIVE' });
  // Default: the team has no default access profile, so new invitations get full access
  teamSeatsMock.findDefaultAccessProfileId.mockResolvedValue(null);
  memberReads.actor.mockResolvedValue({ role: 'ADMIN' });
  memberReads.state.mockResolvedValue({ role: 'ADMIN', status: 'ACTIVE' });
  // Default: at least one OTHER active admin exists so demotion/deactivation is allowed.
  db.orm.public.TeamMember.aggregate.mockResolvedValue({ total: 1 });
  db.orm.public.TeamMemberInvitation.aggregate.mockResolvedValue({ total: 0 });
});

describe('updateTeamMemberRole — seat check transitions', () => {
  async function run(previousRole: string, data: { role?: string; accessProfileId?: string | null }, previousStatus = 'ACTIVE') {
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember(previousRole, previousStatus));
    db.orm.public.TeamMember.updateFirst.mockResolvedValueOnce(makeFullTeamMember(data.role ?? previousRole, previousStatus));
    return teamDb.updateTeamMemberRole({
      teamId: TEAM_ID,
      userId: USER_ID,
      runningUserId: 'admin-id',
      data: data as any,
    });
  }

  it('access-profile-only update never checks seats', async () => {
    await run('MEMBER', { accessProfileId: null });

    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMember.updateFirst).toHaveBeenCalledTimes(1);
  });

  it('MEMBER → ADMIN is seat-neutral and never checks', async () => {
    await run('MEMBER', { role: 'ADMIN' });

    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMember.updateFirst).toHaveBeenCalledTimes(1);
  });

  it('BILLING → MEMBER takes a seat', async () => {
    await run('BILLING', { role: 'MEMBER' });

    expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
    expect(teamSeatsMock.assertSeatAvailable).toHaveBeenCalledWith(db, {
      teamId: TEAM_ID,
      kind: 'ADD',
      role: 'MEMBER',
    });
    expect(db.orm.public.TeamMember.updateFirst).toHaveBeenCalledTimes(1);
  });

  it('BILLING → ADMIN takes a seat', async () => {
    await run('BILLING', { role: 'ADMIN' });

    expect(teamSeatsMock.assertSeatAvailable).toHaveBeenCalledWith(db, {
      teamId: TEAM_ID,
      kind: 'ADD',
      role: 'ADMIN',
    });
  });

  it('MEMBER → BILLING releases a seat and never checks', async () => {
    await run('MEMBER', { role: 'BILLING' });

    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
  });

  it('BILLING → MEMBER on an INACTIVE member never checks (an inactive member consumes nothing)', async () => {
    await run('BILLING', { role: 'MEMBER' }, 'INACTIVE');

    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
  });

  it('a rejected seat check aborts before the update is written', async () => {
    teamSeatsMock.assertSeatAvailable.mockRejectedValueOnce(makeSeatLimitError());

    await expect(run('BILLING', { role: 'MEMBER' })).rejects.toBeInstanceOf(SeatLimitError);
    expect(db.orm.public.TeamMember.updateFirst).not.toHaveBeenCalled();
  });
});

describe('updateTeamMemberRole — access profile assignment', () => {
  function run(data: { role?: string; accessProfileId?: string | null }) {
    return teamDb.updateTeamMemberRole({
      teamId: TEAM_ID,
      userId: USER_ID,
      runningUserId: 'admin-id',
      data: data as any,
    });
  }

  beforeEach(() => {
    // The single read under the lock
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue({
      role: 'MEMBER',
      status: 'ACTIVE',
      accessProfileId: OTHER_ACCESS_PROFILE_ID,
      user: { email: 'user@example.com' },
    });
    db.orm.public.TeamMember.updateFirst.mockResolvedValue(makeFullTeamMember('MEMBER'));
  });

  it("rejects another team's profile before the member is written", async () => {
    ownedAccessProfileRead.mockResolvedValue(null);

    await expect(run({ accessProfileId: ACCESS_PROFILE_ID })).rejects.toBeInstanceOf(NotFoundError);
    expect(filtersOf(db.orm.public.TeamAccessProfile)).toEqual([{ id: ACCESS_PROFILE_ID, teamId: TEAM_ID }]);
    expect(db.orm.public.TeamMember.updateFirst).not.toHaveBeenCalled();
  });

  it('assigns a profile that belongs to the team', async () => {
    ownedAccessProfileRead.mockResolvedValue({ id: ACCESS_PROFILE_ID });

    await run({ accessProfileId: ACCESS_PROFILE_ID });

    expect(db.orm.public.TeamMember.updateFirst).toHaveBeenCalledWith({ accessProfileId: ACCESS_PROFILE_ID, updatedById: 'admin-id' });
  });

  it('writes null for an explicit null, which moves the member to full access', async () => {
    await run({ accessProfileId: null });

    expect(ownedAccessProfileRead).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMember.updateFirst).toHaveBeenCalledWith({ accessProfileId: null, updatedById: 'admin-id' });
  });

  it('leaves the profile unchanged when the request omits it', async () => {
    await run({ role: 'ADMIN' });

    expect(ownedAccessProfileRead).not.toHaveBeenCalled();
    const [data] = db.orm.public.TeamMember.updateFirst.mock.calls[0];
    // An undefined accessProfileId is left untouched by Prisma
    expect(data).toEqual({ role: 'ADMIN', updatedById: 'admin-id' });
  });

  it('reports the previous role, profile and email from the single read under the lock', async () => {
    const expectCalledUnderLock = trackTeamSeatLockWindow();
    ownedAccessProfileRead.mockResolvedValue({ id: ACCESS_PROFILE_ID });

    const result = await run({ accessProfileId: ACCESS_PROFILE_ID });

    expect(result.previousMember).toEqual({ role: 'MEMBER', accessProfileId: OTHER_ACCESS_PROFILE_ID, email: 'user@example.com' });
    expect(db.orm.public.TeamMember.firstOrThrow).toHaveBeenCalledTimes(1);
    expect(db.orm.public.TeamMember.select).toHaveBeenCalledWith('role', 'status', 'accessProfileId');
    expectCalledUnderLock(db.orm.public.TeamMember.firstOrThrow, 0);
  });
});

describe('updateTeamMemberStatusAndRole — seat check transitions', () => {
  async function run({
    previousRole,
    previousStatus = 'ACTIVE',
    newRole,
    newStatus,
  }: {
    previousRole: string;
    previousStatus?: string;
    newRole?: string;
    newStatus: string;
  }) {
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember(previousRole, previousStatus));
    db.orm.public.TeamMember.updateFirst.mockResolvedValueOnce(makeFullTeamMember(newRole ?? previousRole, newStatus));
    return teamDb.updateTeamMemberStatusAndRole({
      teamId: TEAM_ID,
      userId: USER_ID,
      runningUserId: 'admin-id',
      status: newStatus as any,
      role: (newRole ?? undefined) as any,
    });
  }

  it('INACTIVE → ACTIVE MEMBER takes a seat', async () => {
    await run({ previousRole: 'MEMBER', previousStatus: 'INACTIVE', newStatus: 'ACTIVE' });

    expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
    expect(teamSeatsMock.assertSeatAvailable).toHaveBeenCalledWith(db, {
      teamId: TEAM_ID,
      kind: 'ADD',
      role: 'MEMBER',
    });
    expect(db.orm.public.TeamMember.updateFirst).toHaveBeenCalledTimes(1);
  });

  it('INACTIVE → ACTIVE as BILLING never checks', async () => {
    await run({ previousRole: 'MEMBER', previousStatus: 'INACTIVE', newRole: 'BILLING', newStatus: 'ACTIVE' });

    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMember.updateFirst).toHaveBeenCalledTimes(1);
  });

  it('INACTIVE MEMBER → ACTIVE ADMIN takes a seat', async () => {
    await run({ previousRole: 'MEMBER', previousStatus: 'INACTIVE', newRole: 'ADMIN', newStatus: 'ACTIVE' });

    expect(teamSeatsMock.assertSeatAvailable).toHaveBeenCalledWith(db, {
      teamId: TEAM_ID,
      kind: 'ADD',
      role: 'ADMIN',
    });
  });

  it('ACTIVE → INACTIVE never checks', async () => {
    await run({ previousRole: 'MEMBER', previousStatus: 'ACTIVE', newStatus: 'INACTIVE' });

    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMember.updateFirst).toHaveBeenCalledTimes(1);
  });

  it('ACTIVE MEMBER → ACTIVE ADMIN keeps the seat it already holds and never checks', async () => {
    await run({ previousRole: 'MEMBER', previousStatus: 'ACTIVE', newRole: 'ADMIN', newStatus: 'ACTIVE' });

    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
  });

  it('NOOP (same status, same role) neither checks seats nor writes', async () => {
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValueOnce(makeFullTeamMember('ADMIN', 'ACTIVE'));

    await teamDb.updateTeamMemberStatusAndRole({
      teamId: TEAM_ID,
      userId: USER_ID,
      runningUserId: 'admin-id',
      status: 'ACTIVE' as any,
      role: 'ADMIN' as any,
    });

    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
    expect(teamSeatsMock.withTeamLock).toHaveBeenCalled();
    expect(db.orm.public.TeamMember.updateFirst).not.toHaveBeenCalled();
  });

  it('a rejected seat check aborts before the update is written', async () => {
    teamSeatsMock.assertSeatAvailable.mockRejectedValueOnce(makeSeatLimitError());

    await expect(run({ previousRole: 'MEMBER', previousStatus: 'INACTIVE', newStatus: 'ACTIVE' })).rejects.toBeInstanceOf(SeatLimitError);
    expect(db.orm.public.TeamMember.updateFirst).not.toHaveBeenCalled();
  });
});

describe('createTeamInvitation', () => {
  function run(role: string, overrides: Partial<TeamInvitationRequest> = {}) {
    return teamDb.createTeamInvitation({
      teamId: TEAM_ID,
      runningUserId: 'admin-id',
      request: { email: 'invitee@example.com', role: role as any, ...overrides },
    });
  }

  beforeEach(() => {
    // No existing member or unexpired invitation for the email
    db.orm.public.TeamMember.aggregate.mockResolvedValue({ total: 0 });
    db.orm.public.TeamMemberInvitation.aggregate.mockResolvedValue({ total: 0 });
    db.orm.public.TeamMemberInvitation.deleteAndCount.mockResolvedValue(0);
    db.orm.public.TeamMemberInvitation.create.mockResolvedValue(makeInvitation());
  });

  it('a MEMBER invitation reserves a seat inside the team lock', async () => {
    await run('MEMBER');

    expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
    expect(teamSeatsMock.assertSeatAvailable).toHaveBeenCalledWith(db, { teamId: TEAM_ID, kind: 'ADD', role: 'MEMBER' });
    expect(db.orm.public.TeamMemberInvitation.create).toHaveBeenCalledTimes(1);
  });

  it('a BILLING invitation never checks seats', async () => {
    await run('BILLING');

    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMemberInvitation.create).toHaveBeenCalledTimes(1);
  });

  it('a rejected seat check aborts before the invitation is written', async () => {
    teamSeatsMock.assertSeatAvailable.mockRejectedValueOnce(makeSeatLimitError());

    await expect(run('MEMBER')).rejects.toBeInstanceOf(SeatLimitError);
    expect(db.orm.public.TeamMemberInvitation.create).not.toHaveBeenCalled();
  });

  it('an email that already belongs to a team member is rejected before any seat check', async () => {
    db.orm.public.TeamMember.aggregate.mockResolvedValueOnce({ total: 1 });

    await expect(run('MEMBER')).rejects.toThrow(/already a member/i);
    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMemberInvitation.create).not.toHaveBeenCalled();
  });

  describe('cap on pending invitations that take no seat', () => {
    const seatlessPendingFilters = [
      { teamId: TEAM_ID },
      { role: { notIn: ['ADMIN', 'MEMBER'] } },
      { expiresAt: { gte: expect.any(Date) } },
    ];

    it('refuses a BILLING invitation once the team is at the cap', async () => {
      db.orm.public.TeamMemberInvitation.aggregate
        // no unexpired invitation for this email
        .mockResolvedValueOnce({ total: 0 })
        .mockResolvedValueOnce({ total: teamDb.MAX_PENDING_SEATLESS_TEAM_INVITATIONS });

      await expect(run('BILLING')).rejects.toThrow(/reached the limit of 25 pending invitations/);

      expect(filtersOf(db.orm.public.TeamMemberInvitation).slice(-3)).toEqual(seatlessPendingFilters);
      expect(db.orm.public.TeamMemberInvitation.create).not.toHaveBeenCalled();
    });

    it('allows a BILLING invitation below the cap, counted inside the team lock', async () => {
      db.orm.public.TeamMemberInvitation.aggregate
        .mockResolvedValueOnce({ total: 0 })
        .mockResolvedValueOnce({ total: teamDb.MAX_PENDING_SEATLESS_TEAM_INVITATIONS - 1 });

      await run('BILLING');

      expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
      expect(db.orm.public.TeamMemberInvitation.create).toHaveBeenCalledTimes(1);
    });

    it('does not apply to billable invitations, which are bounded by seats', async () => {
      db.orm.public.TeamMemberInvitation.aggregate.mockResolvedValueOnce({ total: 0 }).mockResolvedValue({ total: 1000 });

      await run('MEMBER');

      expect(db.orm.public.TeamMemberInvitation.aggregate).toHaveBeenCalledTimes(1);
      expect(db.orm.public.TeamMemberInvitation.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('access profile', () => {
    it("applies the team's default profile when the request omits one", async () => {
      teamSeatsMock.findDefaultAccessProfileId.mockResolvedValue('profile-default');
      ownedAccessProfileRead.mockResolvedValue({ id: 'profile-default' });

      await run('MEMBER');

      expect(teamSeatsMock.findDefaultAccessProfileId).toHaveBeenCalledWith(db, TEAM_ID);
      expect(db.orm.public.TeamMemberInvitation.create).toHaveBeenCalledWith(
        expect.objectContaining({ accessProfileId: 'profile-default' }),
      );
    });

    it('creates a full access invitation when the request omits a profile and the team has no default', async () => {
      await run('MEMBER');

      expect(ownedAccessProfileRead).not.toHaveBeenCalled();
      expect(db.orm.public.TeamMemberInvitation.create).toHaveBeenCalledWith(expect.objectContaining({ accessProfileId: null }));
    });

    it('creates a full access invitation for an explicit null, ignoring the team default', async () => {
      teamSeatsMock.findDefaultAccessProfileId.mockResolvedValue('profile-default');

      await run('MEMBER', { accessProfileId: null });

      expect(teamSeatsMock.findDefaultAccessProfileId).not.toHaveBeenCalled();
      expect(ownedAccessProfileRead).not.toHaveBeenCalled();
      expect(db.orm.public.TeamMemberInvitation.create).toHaveBeenCalledWith(expect.objectContaining({ accessProfileId: null }));
    });

    it('checks that a provided profile belongs to the team before using it', async () => {
      ownedAccessProfileRead.mockResolvedValue({ id: 'profile-1' });

      await run('MEMBER', { accessProfileId: 'profile-1' });

      expect(teamSeatsMock.findDefaultAccessProfileId).not.toHaveBeenCalled();
      expect(filtersOf(db.orm.public.TeamAccessProfile)).toEqual([{ id: 'profile-1', teamId: TEAM_ID }]);
      expect(db.orm.public.TeamMemberInvitation.create).toHaveBeenCalledWith(expect.objectContaining({ accessProfileId: 'profile-1' }));
    });

    it("rejects another team's profile before the invitation is written", async () => {
      ownedAccessProfileRead.mockResolvedValue(null);

      await expect(run('MEMBER', { accessProfileId: 'other-team-profile' })).rejects.toBeInstanceOf(NotFoundError);
      expect(db.orm.public.TeamMemberInvitation.create).not.toHaveBeenCalled();
    });
  });
});

describe('updateTeamInvitation (resend)', () => {
  const YESTERDAY = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const TOMORROW = new Date(Date.now() + 24 * 60 * 60 * 1000);

  function run({ currentRole, expiresAt, requestRole }: { currentRole: string; expiresAt: Date; requestRole?: string }) {
    db.orm.public.TeamMemberInvitation.first
      .mockResolvedValueOnce({ email: 'invitee@example.com', role: currentRole, expiresAt })
      .mockResolvedValueOnce(makeInvitation({ role: requestRole ?? currentRole }));
    db.orm.public.TeamMemberInvitation.updateAndCount.mockResolvedValueOnce(1);
    return teamDb.updateTeamInvitation({
      id: 'invite-id',
      teamId: TEAM_ID,
      expectedRole: currentRole,
      runningUserId: 'admin-id',
      request: { role: requestRole as any },
    });
  }

  it('resending an expired billable invitation re-reserves a seat', async () => {
    await run({ currentRole: 'MEMBER', expiresAt: YESTERDAY });

    expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
    expect(teamSeatsMock.assertSeatAvailable).toHaveBeenCalledWith(db, { teamId: TEAM_ID, kind: 'ADD', role: 'MEMBER' });
    expect(db.orm.public.TeamMemberInvitation.updateAndCount).toHaveBeenCalledTimes(1);
  });

  it('resending an unexpired billable invitation keeps its seat and never checks', async () => {
    await run({ currentRole: 'MEMBER', expiresAt: TOMORROW });

    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMemberInvitation.updateAndCount).toHaveBeenCalledTimes(1);
  });

  it('moving an unexpired BILLING invitation to MEMBER reserves a seat', async () => {
    await run({ currentRole: 'BILLING', expiresAt: TOMORROW, requestRole: 'MEMBER' });

    expect(teamSeatsMock.assertSeatAvailable).toHaveBeenCalledWith(db, { teamId: TEAM_ID, kind: 'ADD', role: 'MEMBER' });
  });

  it('resending an expired BILLING invitation never checks', async () => {
    await run({ currentRole: 'BILLING', expiresAt: YESTERDAY });

    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
  });

  describe('cap on pending invitations that take no seat', () => {
    beforeEach(() => {
      db.orm.public.TeamMemberInvitation.aggregate.mockResolvedValue({ total: teamDb.MAX_PENDING_SEATLESS_TEAM_INVITATIONS });
    });

    it('refuses to revive an expired BILLING invitation at the cap', async () => {
      await expect(run({ currentRole: 'BILLING', expiresAt: YESTERDAY })).rejects.toThrow(/reached the limit of 25 pending invitations/);

      expect(db.orm.public.TeamMemberInvitation.aggregate).toHaveBeenCalledTimes(1);
      // The excluded invitation is filtered inside `with`, which the mock does not run
      const [excludeInvitation] = db.orm.public.TeamMemberInvitation.with.mock.calls.at(-1)!;
      expect(recordQuery(excludeInvitation).where).toEqual([{ id: { neq: 'invite-id' } }]);
      expect(filtersOf(db.orm.public.TeamMemberInvitation)).toEqual(
        expect.arrayContaining([{ role: { notIn: ['ADMIN', 'MEMBER'] } }, { expiresAt: { gte: expect.any(Date) } }]),
      );
      expect(db.orm.public.TeamMemberInvitation.updateAndCount).not.toHaveBeenCalled();
    });

    it('refuses to move a MEMBER invitation into BILLING at the cap', async () => {
      await expect(run({ currentRole: 'MEMBER', expiresAt: TOMORROW, requestRole: 'BILLING' })).rejects.toThrow(/reached the limit/);

      expect(db.orm.public.TeamMemberInvitation.updateAndCount).not.toHaveBeenCalled();
    });

    it('still extends a BILLING invitation that is already pending, since the count does not change', async () => {
      await run({ currentRole: 'BILLING', expiresAt: TOMORROW });

      expect(db.orm.public.TeamMemberInvitation.aggregate).not.toHaveBeenCalled();
      expect(db.orm.public.TeamMemberInvitation.updateAndCount).toHaveBeenCalledTimes(1);
    });
  });

  it('a rejected seat check aborts before the invitation is updated', async () => {
    teamSeatsMock.assertSeatAvailable.mockRejectedValueOnce(makeSeatLimitError());

    await expect(run({ currentRole: 'MEMBER', expiresAt: YESTERDAY })).rejects.toBeInstanceOf(SeatLimitError);
    expect(db.orm.public.TeamMemberInvitation.updateAndCount).not.toHaveBeenCalled();
  });

  it('refuses to resend to someone who has since joined a team, so no second seat is reserved for them', async () => {
    memberReads.membership.mockResolvedValueOnce({ teamId: TEAM_ID });

    await expect(run({ currentRole: 'MEMBER', expiresAt: YESTERDAY })).rejects.toThrow(/already a member/);
    expect(filtersOf(db.orm.public.TeamMember)).toContainEqual({ user: { some: { email: 'invitee@example.com' } } });
    expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMemberInvitation.updateAndCount).not.toHaveBeenCalled();
  });
});

describe('updateTeamInvitation — access profile assignment', () => {
  const TOMORROW = new Date(Date.now() + 24 * 60 * 60 * 1000);

  function run(request: { accessProfileId?: string | null }) {
    const nextAccessProfileId = request.accessProfileId === undefined ? OTHER_ACCESS_PROFILE_ID : request.accessProfileId;
    db.orm.public.TeamMemberInvitation.first
      .mockResolvedValueOnce({
        email: 'invitee@example.com',
        role: 'MEMBER',
        accessProfileId: OTHER_ACCESS_PROFILE_ID,
        expiresAt: TOMORROW,
      })
      .mockResolvedValueOnce(makeInvitation({ accessProfileId: nextAccessProfileId }));
    db.orm.public.TeamMemberInvitation.updateAndCount.mockResolvedValueOnce(1);
    return teamDb.updateTeamInvitation({
      id: 'invite-id',
      teamId: TEAM_ID,
      expectedRole: 'MEMBER',
      runningUserId: 'admin-id',
      request,
    });
  }

  it("rejects another team's profile before the invitation is updated", async () => {
    ownedAccessProfileRead.mockResolvedValue(null);

    await expect(run({ accessProfileId: ACCESS_PROFILE_ID })).rejects.toBeInstanceOf(NotFoundError);
    expect(filtersOf(db.orm.public.TeamAccessProfile)).toEqual([{ id: ACCESS_PROFILE_ID, teamId: TEAM_ID }]);
    expect(db.orm.public.TeamMemberInvitation.updateAndCount).not.toHaveBeenCalled();
  });

  it('writes null for an explicit null, which moves the invitation to full access', async () => {
    await run({ accessProfileId: null });

    expect(ownedAccessProfileRead).not.toHaveBeenCalled();
    const [data] = db.orm.public.TeamMemberInvitation.updateAndCount.mock.calls[0];
    expect(data).toHaveProperty('accessProfileId', null);
  });

  it('leaves the profile unchanged when the request omits it', async () => {
    await run({});

    expect(ownedAccessProfileRead).not.toHaveBeenCalled();
    const [data] = db.orm.public.TeamMemberInvitation.updateAndCount.mock.calls[0];
    expect(data).not.toHaveProperty('accessProfileId');
  });

  it('reports the previous profile from the read under the lock', async () => {
    const expectCalledUnderLock = trackTeamSeatLockWindow();
    ownedAccessProfileRead.mockResolvedValue({ id: ACCESS_PROFILE_ID });

    const result = await run({ accessProfileId: ACCESS_PROFILE_ID });

    expect(result.previousAccessProfileId).toBe(OTHER_ACCESS_PROFILE_ID);
    expect(result.accessProfileId).toBe(ACCESS_PROFILE_ID);
    expect(db.orm.public.TeamMemberInvitation.select).toHaveBeenCalledWith('email', 'role', 'accessProfileId', 'expiresAt');
    expect(filtersOf(db.orm.public.TeamMemberInvitation)).toContainEqual({ id: 'invite-id', teamId: TEAM_ID });
    expectCalledUnderLock(db.orm.public.TeamMemberInvitation.first, 0);
  });
});

describe('acceptTeamInvitation', () => {
  const user = { id: USER_ID, email: 'invitee@example.com', name: 'Invitee', emailVerified: true } as any;

  beforeEach(() => {
    db.orm.public.User.firstOrThrow.mockResolvedValue({
      id: USER_ID,
      email: 'invitee@example.com',
      hasPasswordSet: true,
      authFactors: [],
      identities: [],
    });
    db.orm.public.TeamMemberInvitation.first.mockResolvedValue(
      makeInvitation({ team: { id: TEAM_ID, name: 'Test Team', loginConfig: null } }),
    );
  });

  it('delegates to addMemberFromInvitation inside the team seat lock', async () => {
    const result = await teamDb.acceptTeamInvitation({ user, teamId: TEAM_ID, token: 'token', currentSessionProvider: 'credentials' });

    expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
    expect(teamSeatsMock.addMemberFromInvitation).toHaveBeenCalledWith(db, {
      teamId: TEAM_ID,
      userId: USER_ID,
      invitation: expect.objectContaining({ id: 'invite-id', role: 'MEMBER' }),
      assertAcceptable: expect.any(Function),
    });
    expect(result).toEqual({ email: 'invitee@example.com', role: 'MEMBER' });
  });

  it('includes the SSO MFA setting when verifying the invitation', async () => {
    db.orm.public.TeamMemberInvitation.first.mockResolvedValue(
      makeInvitation({
        team: { id: TEAM_ID, name: 'Test Team', loginConfig: { ssoEnabled: true, ssoProvider: 'SAML', ssoRequireMfa: true } },
      }),
    );

    const { team } = await teamDb.verifyTeamInvitation({ user, teamId: TEAM_ID, token: 'token' });

    expect(team.loginConfig.ssoRequireMfa).toBe(true);
    const [, selectTeam] = db.orm.public.TeamMemberInvitation.include.mock.calls.at(-1)!;
    expect(recordQuery(selectTeam).include.loginConfig.select).toContain('ssoRequireMfa');
  });

  it('reports the role from the locked acceptance rather than the pre-lock snapshot', async () => {
    teamSeatsMock.addMemberFromInvitation.mockResolvedValueOnce({ role: 'ADMIN', status: 'ACTIVE' });

    const result = await teamDb.acceptTeamInvitation({ user, teamId: TEAM_ID, token: 'token', currentSessionProvider: 'credentials' });

    expect(result).toEqual({ email: 'invitee@example.com', role: 'ADMIN' });
  });

  describe('SSO check under the lock', () => {
    const SSO_FOR_MEMBERS = { ssoEnabled: true, ssoProvider: 'SAML', ssoBypassEnabled: true, ssoBypassEnabledRoles: ['ADMIN'] };

    async function getAssertAcceptable(currentSessionProvider: OauthProviderType | SsoProviderType | 'credentials') {
      await teamDb.acceptTeamInvitation({ user, teamId: TEAM_ID, token: 'token', currentSessionProvider });
      return teamSeatsMock.addMemberFromInvitation.mock.calls.at(-1)![1].assertAcceptable as (
        tx: unknown,
        current: { role: string },
      ) => Promise<void>;
    }

    it('refuses a password session when the invitation was re-roled to one that must use SSO', async () => {
      db.orm.public.LoginConfiguration.first.mockResolvedValue(SSO_FOR_MEMBERS);
      const assertAcceptable = await getAssertAcceptable('credentials');

      await expect(assertAcceptable(db, { role: 'MEMBER' })).rejects.toThrow(/requires single sign-on/);
      expect(filtersOf(db.orm.public.LoginConfiguration)).toContainEqual({ teamId: TEAM_ID });
    });

    it('still accepts a password session for a role that may bypass SSO', async () => {
      db.orm.public.LoginConfiguration.first.mockResolvedValue(SSO_FOR_MEMBERS);
      const assertAcceptable = await getAssertAcceptable('credentials');

      await expect(assertAcceptable(db, { role: 'ADMIN' })).resolves.toBeUndefined();
    });

    it('still accepts a session that signed in with the team SSO', async () => {
      db.orm.public.LoginConfiguration.first.mockResolvedValue(SSO_FOR_MEMBERS);
      const assertAcceptable = await getAssertAcceptable('saml');

      await expect(assertAcceptable(db, { role: 'MEMBER' })).resolves.toBeUndefined();
    });

    it('still accepts when the team has no SSO or no login configuration', async () => {
      const assertAcceptable = await getAssertAcceptable('credentials');

      db.orm.public.LoginConfiguration.first.mockResolvedValue({ ...SSO_FOR_MEMBERS, ssoEnabled: false });
      await expect(assertAcceptable(db, { role: 'MEMBER' })).resolves.toBeUndefined();

      db.orm.public.LoginConfiguration.first.mockResolvedValue(null);
      await expect(assertAcceptable(db, { role: 'MEMBER' })).resolves.toBeUndefined();
    });
  });

  it('propagates a seat rejection from addMemberFromInvitation', async () => {
    teamSeatsMock.addMemberFromInvitation.mockRejectedValueOnce(makeSeatLimitError('ACCEPT_INVITATION'));

    await expect(
      teamDb.acceptTeamInvitation({ user, teamId: TEAM_ID, token: 'token', currentSessionProvider: 'credentials' }),
    ).rejects.toBeInstanceOf(SeatLimitError);
  });
});

describe('revokeTeamInvitation', () => {
  it('deletes inside the team seat lock so a concurrent accept cannot lose the invitation mid-transaction', async () => {
    db.orm.public.TeamMemberInvitation.deleteAndCount.mockResolvedValue(1);

    await teamDb.revokeTeamInvitation({ id: 'invite-id', teamId: TEAM_ID, runningUserId: 'admin-id', expectedRole: 'MEMBER' });

    expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
    expect(db.orm.public.TeamMemberInvitation.deleteAndCount).toHaveBeenCalledTimes(1);
    expect(filtersOf(db.orm.public.TeamMemberInvitation)).toContainEqual({ id: 'invite-id', teamId: TEAM_ID, role: 'MEMBER' });
  });

  it('rejects a revoke whose role changed since the authorization check', async () => {
    db.orm.public.TeamMemberInvitation.deleteAndCount.mockResolvedValue(0);
    db.orm.public.TeamMemberInvitation.first.mockResolvedValue({ id: 'invite-id' });

    await expect(
      teamDb.revokeTeamInvitation({ id: 'invite-id', teamId: TEAM_ID, runningUserId: 'admin-id', expectedRole: 'MEMBER' }),
    ).rejects.toThrow('modified by another admin');
  });
});

describe('running user authorization is re-checked under the lock', () => {
  it.each([null, { role: 'MEMBER' }])('rejects a queued self-promotion after a membership change to %o', async (actor) => {
    const assertLocked = trackTeamSeatLockWindow();
    memberReads.actor.mockResolvedValueOnce(actor);
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember('MEMBER'));
    await expect(
      teamDb.updateTeamMemberRole({
        teamId: TEAM_ID,
        userId: USER_ID,
        runningUserId: USER_ID,
        data: { role: 'ADMIN' },
      }),
    ).rejects.toBeInstanceOf(NotAllowedError);
    assertLocked(memberReads.actor, 0);
    expect(filtersOf(db.orm.public.TeamMember)).toEqual(
      expect.arrayContaining([{ teamId: TEAM_ID, userId: USER_ID, status: 'ACTIVE' }, { team: { some: { status: 'ACTIVE' } } }]),
    );
    expect(db.orm.public.TeamMember.updateFirst).not.toHaveBeenCalled();
  });

  it('checks the requested role and profile again after an admin becomes BILLING', async () => {
    memberReads.actor.mockResolvedValue({ role: 'BILLING' });
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember('MEMBER'));
    const params = { teamId: TEAM_ID, userId: USER_ID, runningUserId: 'billing-id' };
    await expect(teamDb.updateTeamMemberStatusAndRole({ ...params, status: 'ACTIVE', role: 'ADMIN' })).rejects.toBeInstanceOf(
      NotAllowedError,
    );
    await expect(teamDb.updateTeamMemberRole({ ...params, data: { accessProfileId: null } })).rejects.toBeInstanceOf(NotAllowedError);
    await expect(teamDb.createTeamInvitation({ ...params, request: { email: 'user@example.com', role: 'ADMIN' } })).rejects.toBeInstanceOf(
      NotAllowedError,
    );
    await expect(teamDb.revokeTeamInvitation({ ...params, id: 'invite-id', expectedRole: 'ADMIN' })).rejects.toBeInstanceOf(
      NotAllowedError,
    );
    await expect(teamDb.deleteAccessProfile({ ...params, id: 'profile-id' })).rejects.toBeInstanceOf(NotAllowedError);
    expect(db.orm.public.TeamMember.updateFirst).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMemberInvitation.deleteAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.TeamAccessProfile.deleteFirst).not.toHaveBeenCalled();
  });

  it('updateTeamMemberRole refuses a BILLING caller when the locked read shows the target is now an ADMIN', async () => {
    memberReads.actor.mockResolvedValueOnce({ role: 'BILLING' });
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember('ADMIN', 'ACTIVE'));

    await expect(
      teamDb.updateTeamMemberRole({
        teamId: TEAM_ID,
        userId: USER_ID,
        runningUserId: 'billing-id',
        data: { role: 'MEMBER' as any },
      }),
    ).rejects.toBeInstanceOf(NotAllowedError);
    expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
    expect(db.orm.public.TeamMember.updateFirst).not.toHaveBeenCalled();
  });

  it('updateTeamMemberStatusAndRole refuses an admin changing their own role', async () => {
    memberReads.actor.mockResolvedValueOnce({ role: 'ADMIN' });
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember('ADMIN'));

    await expect(
      teamDb.updateTeamMemberStatusAndRole({
        teamId: TEAM_ID,
        userId: USER_ID,
        runningUserId: USER_ID,
        status: 'ACTIVE' as any,
        role: 'MEMBER' as any,
      }),
    ).rejects.toThrow('You cannot change your own role');
    expect(db.orm.public.TeamMember.updateFirst).not.toHaveBeenCalled();
  });

  it('updateTeamMemberStatusAndRole refuses a BILLING caller when the locked read shows the target is now an ADMIN', async () => {
    memberReads.actor.mockResolvedValueOnce({ role: 'BILLING' });
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember('ADMIN'));

    await expect(
      teamDb.updateTeamMemberStatusAndRole({
        teamId: TEAM_ID,
        userId: USER_ID,
        runningUserId: 'billing-id',
        status: 'INACTIVE' as any,
      }),
    ).rejects.toBeInstanceOf(NotAllowedError);
    expect(db.orm.public.TeamMember.updateFirst).not.toHaveBeenCalled();
  });

  it('lets a BILLING caller update a MEMBER', async () => {
    memberReads.actor.mockResolvedValueOnce({ role: 'BILLING' });
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember('MEMBER', 'ACTIVE'));
    db.orm.public.TeamMember.updateFirst.mockResolvedValueOnce(makeFullTeamMember('MEMBER', 'INACTIVE'));

    const result = await teamDb.updateTeamMemberStatusAndRole({
      teamId: TEAM_ID,
      userId: USER_ID,
      runningUserId: 'billing-id',
      status: 'INACTIVE' as any,
    });

    expect(result.teamMember.status).toBe('INACTIVE');
    expect(db.orm.public.TeamMember.updateFirst).toHaveBeenCalledTimes(1);
  });
});

describe('last-admin invariant', () => {
  it('rejects deactivating the last active admin', async () => {
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember('ADMIN', 'ACTIVE'));
    memberReads.state.mockResolvedValueOnce({ role: 'ADMIN', status: 'ACTIVE' });
    db.orm.public.TeamMember.aggregate.mockResolvedValueOnce({ total: 0 }); // no OTHER active admins remain

    await expect(
      teamDb.updateTeamMemberStatusAndRole({
        teamId: TEAM_ID,
        userId: USER_ID,
        runningUserId: 'admin-id',
        status: 'INACTIVE' as any,
      }),
    ).rejects.toThrow(/at least one active administrator/i);
    expect(db.orm.public.TeamMember.updateFirst).not.toHaveBeenCalled();
  });

  it('rejects demoting the last active admin to MEMBER', async () => {
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember('ADMIN', 'ACTIVE'));
    memberReads.state.mockResolvedValueOnce({ role: 'ADMIN', status: 'ACTIVE' });
    db.orm.public.TeamMember.aggregate.mockResolvedValueOnce({ total: 0 });

    await expect(
      teamDb.updateTeamMemberRole({
        teamId: TEAM_ID,
        userId: USER_ID,
        runningUserId: 'admin-id',
        data: { role: 'MEMBER' as any },
      }),
    ).rejects.toThrow(/at least one active administrator/i);
    expect(db.orm.public.TeamMember.updateFirst).not.toHaveBeenCalled();
  });

  it('allows deactivating an admin when another active admin remains', async () => {
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember('ADMIN', 'ACTIVE'));
    memberReads.state.mockResolvedValueOnce({ role: 'ADMIN', status: 'ACTIVE' });
    db.orm.public.TeamMember.aggregate.mockResolvedValueOnce({ total: 1 }); // one OTHER active admin remains
    db.orm.public.TeamMember.updateFirst.mockResolvedValueOnce(makeFullTeamMember('ADMIN', 'INACTIVE'));

    const result = await teamDb.updateTeamMemberStatusAndRole({
      teamId: TEAM_ID,
      userId: USER_ID,
      runningUserId: 'admin-id',
      status: 'INACTIVE' as any,
    });

    expect(result.teamMember.status).toBe('INACTIVE');
    expect(db.orm.public.TeamMember.updateFirst).toHaveBeenCalledTimes(1);
  });

  it('allows demoting an already-INACTIVE admin even when no other active admins exist', async () => {
    // Demoting a member who is not currently an active admin cannot reduce the active-admin count,
    // so the invariant must not block it (guards against a false positive).
    db.orm.public.TeamMember.firstOrThrow.mockResolvedValue(makePreReadMember('ADMIN', 'INACTIVE'));
    memberReads.state.mockResolvedValueOnce({ role: 'ADMIN', status: 'INACTIVE' });
    db.orm.public.TeamMember.aggregate.mockResolvedValueOnce({ total: 0 }); // would wrongly reject if current state were ignored
    db.orm.public.TeamMember.updateFirst.mockResolvedValueOnce(makeFullTeamMember('MEMBER', 'INACTIVE'));

    const result = await teamDb.updateTeamMemberRole({
      teamId: TEAM_ID,
      userId: USER_ID,
      runningUserId: 'admin-id',
      data: { role: 'MEMBER' as any },
    });

    expect(result.teamMember.role).toBe('MEMBER');
    expect(db.orm.public.TeamMember.updateFirst).toHaveBeenCalledTimes(1);
  });
});

describe('upsertTeamWithBillingAccount', () => {
  function givenExistingTeam(customerId: string | null, createdById: string | null = null) {
    db.orm.public.User.firstOrThrow.mockResolvedValue({ email: 'buyer@example.com' });
    db.orm.public.TeamMember.first.mockResolvedValue({
      userId: USER_ID,
      teamId: TEAM_ID,
      team: { createdById, billingAccount: customerId ? { customerId } : null },
    });
    db.orm.public.Team.updateFirst.mockResolvedValue({ id: TEAM_ID });
    db.orm.public.TeamBillingAccount.updateAndCount.mockResolvedValue(1);
  }

  it('refuses a stale self-serve checkout when the purchaser joined an independently provisioned team', async () => {
    givenExistingTeam('cus_1', 'original-admin');
    db.orm.public.StripeCustomerOwner.first.mockResolvedValue({ userId: null, teamId: TEAM_ID });
    await expect(teamDb.upsertTeamWithBillingAccount({ userId: USER_ID, billingAccountCustomerId: 'cus_1' })).rejects.toThrow();
    expect(db.orm.public.Team.updateFirst).not.toHaveBeenCalled();
  });

  it('recognizes a replay of the original purchaser’s self-serve team checkout', async () => {
    givenExistingTeam('cus_1', USER_ID);
    db.orm.public.StripeCustomerOwner.first.mockResolvedValue({ userId: null, teamId: TEAM_ID });
    await expect(teamDb.upsertTeamWithBillingAccount({ userId: USER_ID, billingAccountCustomerId: 'cus_1' })).resolves.toEqual({
      id: TEAM_ID,
      customerId: 'cus_1',
    });
    expect(db.orm.public.BillingAccount.deleteAndCount).not.toHaveBeenCalled();
    // The team may have been deactivated since the checkout, so its status is left as it is
    expect(db.orm.public.Team.updateFirst.mock.calls[0][0].status).toBeUndefined();
  });

  it('transfers the purchasing user’s personal billing account to their new team in one transaction', async () => {
    db.orm.public.User.firstOrThrow.mockResolvedValue({ email: 'buyer@example.com' });
    db.orm.public.TeamMember.first.mockResolvedValue(null);
    db.orm.public.StripeCustomerOwner.first.mockResolvedValue({ userId: USER_ID, teamId: null });
    db.orm.public.Team.create.mockResolvedValue({ id: TEAM_ID });
    db.orm.public.BillingAccount.deleteAndCount.mockResolvedValue(1);
    const subscription = { id: 'sub-row', subscriptionId: 'sub_1', priceId: 'price_1', status: 'ACTIVE', customerId: 'cus_buyer' };
    db.orm.public.Subscription.all.mockResolvedValue([subscription]);

    await expect(teamDb.upsertTeamWithBillingAccount({ userId: USER_ID, billingAccountCustomerId: 'cus_buyer' })).resolves.toEqual({
      id: TEAM_ID,
      customerId: 'cus_buyer',
    });

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(filtersOf(db.orm.public.BillingAccount)).toEqual([{ userId: USER_ID, customerId: 'cus_buyer' }]);
    expect(db.orm.public.BillingAccount.deleteAndCount).toHaveBeenCalledBefore(db.orm.public.Team.create);
    const [teamData] = db.orm.public.Team.create.mock.calls[0];
    expect(teamData.status).toBe('ACTIVE');
    expect(teamData.billingAccount({ create: (data: unknown) => data })).toEqual({ customerId: 'cus_buyer', manualBilling: undefined });
    expect(db.orm.public.Entitlement.deleteAndCount).toHaveBeenCalledTimes(1);
    expect(filtersOf(db.orm.public.Entitlement)).toEqual([{ userId: USER_ID }]);
    expect(db.orm.public.TeamSubscription.createAndCount).toHaveBeenCalledWith([{ ...subscription, teamId: TEAM_ID }]);
  });

  it.each([
    { userId: 'another-user', teamId: null },
    { userId: null, teamId: 'another-team' },
    { userId: USER_ID, teamId: TEAM_ID },
  ])('refuses to convert a customer with another or disputed owner %o', async (claim) => {
    givenExistingTeam('cus_buyer');
    db.orm.public.StripeCustomerOwner.first.mockResolvedValue(claim);
    await expect(teamDb.upsertTeamWithBillingAccount({ userId: USER_ID, billingAccountCustomerId: 'cus_buyer' })).rejects.toThrow();
    expect(db.orm.public.BillingAccount.deleteAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.Team.updateFirst).not.toHaveBeenCalled();
    expect(db.orm.public.Team.create).not.toHaveBeenCalled();
  });

  it('leaves the team untouched when a different customer completes a Team checkout', async () => {
    // e.g. the buyer opened checkout before accepting an invitation to this team
    givenExistingTeam('cus_team');

    const result = await teamDb.upsertTeamWithBillingAccount({ userId: USER_ID, billingAccountCustomerId: 'cus_buyer' });

    // Not even the status changes, and the caller learns the team is billed elsewhere
    expect(db.orm.public.Team.updateFirst).not.toHaveBeenCalled();
    expect(result).toEqual({ id: TEAM_ID, customerId: 'cus_team' });
  });

  it('leaves the team untouched when checkout was opened for a different team', async () => {
    givenExistingTeam('cus_team');

    const result = await teamDb.upsertTeamWithBillingAccount({
      userId: USER_ID,
      billingAccountCustomerId: 'cus_buyer',
      rebindCustomerForTeamId: 'some-other-team',
    });

    expect(db.orm.public.Team.updateFirst).not.toHaveBeenCalled();
    expect(result).toEqual({ id: TEAM_ID, customerId: 'cus_team' });
  });

  it('moves the billing account to the new customer when checkout was opened for this team', async () => {
    // A team whose Stripe customer was deleted checks out again against a fresh customer
    givenExistingTeam('cus_deleted');

    const result = await teamDb.upsertTeamWithBillingAccount({
      userId: USER_ID,
      billingAccountCustomerId: 'cus_fresh',
      rebindCustomerForTeamId: TEAM_ID,
    });

    expect(db.orm.public.TeamBillingAccount.updateAndCount).toHaveBeenCalledWith({ customerId: 'cus_fresh', manualBilling: undefined });
    expect(filtersOf(db.orm.public.TeamBillingAccount)).toEqual([{ teamId: TEAM_ID }]);
    expect(result).toEqual({ id: TEAM_ID, customerId: 'cus_fresh' });
  });

  it('updates a team that is already on this customer', async () => {
    givenExistingTeam('cus_team');

    const result = await teamDb.upsertTeamWithBillingAccount({
      userId: USER_ID,
      billingAccountCustomerId: 'cus_team',
      manualBilling: false,
    });

    expect(db.orm.public.TeamBillingAccount.updateAndCount).toHaveBeenCalledWith({ customerId: 'cus_team', manualBilling: false });
    expect(result).toEqual({ id: TEAM_ID, customerId: 'cus_team' });
  });

  it.each([
    ['its creator replays a checkout', USER_ID, undefined],
    ['a checkout was opened for it', null, TEAM_ID],
  ])('creates the billing account on an existing team that has none when %s', async (_label, createdById, rebindCustomerForTeamId) => {
    givenExistingTeam(null, createdById);

    const result = await teamDb.upsertTeamWithBillingAccount({
      userId: USER_ID,
      billingAccountCustomerId: 'cus_buyer',
      rebindCustomerForTeamId,
    });

    expect(db.orm.public.TeamBillingAccount.create).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      customerId: 'cus_buyer',
      manualBilling: undefined,
    });
    expect(result).toEqual({ id: TEAM_ID, customerId: 'cus_buyer' });
  });

  // A checkout the buyer opened before joining someone else's team was never meant for that team
  it("leaves an existing team without billing untouched for a member's unrelated checkout", async () => {
    givenExistingTeam(null);

    const result = await teamDb.upsertTeamWithBillingAccount({ userId: USER_ID, billingAccountCustomerId: 'cus_buyer' });

    expect(db.orm.public.Team.updateFirst).not.toHaveBeenCalled();
    expect(db.orm.public.BillingAccount.deleteAndCount).not.toHaveBeenCalled();
    expect(result).toEqual({ id: TEAM_ID, customerId: null });
  });
});

function makeAccessProfileRequest(overrides: Partial<TeamAccessProfileRequest> = {}): TeamAccessProfileRequest {
  return {
    name: 'Read only',
    description: null,
    isDefault: false,
    policy: { tools: ['query'], operations: [], surfaces: [] },
    ...overrides,
  };
}

describe('createAccessProfile', () => {
  function run(request: TeamAccessProfileRequest) {
    return teamDb.createAccessProfile({ teamId: TEAM_ID, runningUserId: 'admin-id', request });
  }

  it('clears the previous default before creating a new default profile', async () => {
    db.orm.public.TeamAccessProfile.updateAndCount.mockResolvedValue(1);
    db.orm.public.TeamAccessProfile.create.mockResolvedValue(makeAccessProfileRecord({ isDefault: true }));

    const result = await run(makeAccessProfileRequest({ isDefault: true }));

    expect(filtersOf(db.orm.public.TeamAccessProfile)).toEqual([{ teamId: TEAM_ID, isDefault: true }]);
    expect(toUpdateData(db.orm.public.TeamAccessProfile.updateAndCount)).toEqual({ isDefault: false, version: 'version + 1' });
    expect(db.orm.public.TeamAccessProfile.updateAndCount.mock.invocationCallOrder[0]).toBeLessThan(
      db.orm.public.TeamAccessProfile.create.mock.invocationCallOrder[0],
    );
    expect(db.orm.public.TeamAccessProfile.create).toHaveBeenCalledWith({
      name: 'Read only',
      description: null,
      isDefault: true,
      policy: { v: 1, tools: ['query'], operations: [], surfaces: [] },
      teamId: TEAM_ID,
      createdById: 'admin-id',
      updatedById: 'admin-id',
    });
    expect(result).toEqual(expect.objectContaining({ id: 'profile-1', isDefault: true, memberCount: 0, invitationCount: 0 }));
  });

  it('leaves the existing default alone when the new profile is not the default', async () => {
    db.orm.public.TeamAccessProfile.create.mockResolvedValue(makeAccessProfileRecord());

    await run(makeAccessProfileRequest({ isDefault: false }));

    expect(db.orm.public.TeamAccessProfile.updateAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.TeamAccessProfile.create).toHaveBeenCalledTimes(1);
  });

  it('reports a duplicate name as a user-facing error', async () => {
    db.orm.public.TeamAccessProfile.create.mockRejectedValue(makeSqlError('23505'));

    const promise = run(makeAccessProfileRequest());

    await expect(promise).rejects.toBeInstanceOf(UserFacingError);
    await expect(promise).rejects.toThrow('An access profile named "Read only" already exists.');
  });

  it('rethrows any other database error unchanged', async () => {
    const error = makeSqlError('23503');
    db.orm.public.TeamAccessProfile.create.mockRejectedValue(error);

    await expect(run(makeAccessProfileRequest())).rejects.toBe(error);
  });
});

describe('updateAccessProfile', () => {
  function run(request: TeamAccessProfileUpdateRequest) {
    return teamDb.updateAccessProfile({ teamId: TEAM_ID, id: 'profile-1', runningUserId: 'admin-id', request });
  }

  it('rejects a profile that belongs to another team before anything is written', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(null);

    await expect(run(makeAccessProfileRequest({ isDefault: true }))).rejects.toBeInstanceOf(NotFoundError);
    expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
    expect(filtersOf(db.orm.public.TeamAccessProfile)).toEqual([{ id: 'profile-1', teamId: TEAM_ID }]);
    expect(db.orm.public.TeamAccessProfile.updateAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.TeamAccessProfile.updateFirst).not.toHaveBeenCalled();
  });

  it('rejects an edit that started from an older version before anything is written', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(makeAccessProfileRecord({ version: 3 }));

    await expect(run({ ...makeAccessProfileRequest({ isDefault: true }), version: 2 })).rejects.toThrow('modified by another admin');

    expect(db.orm.public.TeamAccessProfile.updateAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.TeamAccessProfile.updateFirst).not.toHaveBeenCalled();
  });

  it('saves an edit that started from the current version', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(makeAccessProfileRecord({ version: 3 }));
    db.orm.public.TeamAccessProfile.updateFirst.mockResolvedValue(makeAccessProfileRecord({ version: 4 }));

    const result = await run({ ...makeAccessProfileRequest(), version: 3 });

    expect(result.accessProfile.version).toBe(4);
  });

  it('clears the previous default under the lock before saving the new default', async () => {
    const expectCalledUnderLock = trackTeamSeatLockWindow();
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(makeAccessProfileRecord());
    db.orm.public.TeamAccessProfile.updateAndCount.mockResolvedValue(1);
    db.orm.public.TeamAccessProfile.updateFirst.mockResolvedValue(makeAccessProfileRecord({ isDefault: true, version: 2 }));

    await run(makeAccessProfileRequest({ isDefault: true }));

    expect(filtersOf(db.orm.public.TeamAccessProfile)).toEqual(
      expect.arrayContaining([{ teamId: TEAM_ID, isDefault: true }, { id: { neq: 'profile-1' } }]),
    );
    expect(toUpdateData(db.orm.public.TeamAccessProfile.updateAndCount)).toEqual({ isDefault: false, version: 'version + 1' });
    expectCalledUnderLock(db.orm.public.TeamAccessProfile.updateAndCount);
    expect(db.orm.public.TeamAccessProfile.updateAndCount.mock.invocationCallOrder[0]).toBeLessThan(
      db.orm.public.TeamAccessProfile.updateFirst.mock.invocationCallOrder[0],
    );
  });

  it('leaves the existing default alone when the profile is not the default', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(makeAccessProfileRecord());
    db.orm.public.TeamAccessProfile.updateFirst.mockResolvedValue(makeAccessProfileRecord({ version: 2 }));

    await run(makeAccessProfileRequest({ isDefault: false }));

    expect(db.orm.public.TeamAccessProfile.updateAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.TeamAccessProfile.updateFirst).toHaveBeenCalledTimes(1);
  });

  it('increments the version and returns the profile from before and after the edit', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(makeAccessProfileRecord({ members: 3 }));
    db.orm.public.TeamAccessProfile.updateFirst.mockResolvedValue(makeAccessProfileRecord({ name: 'Renamed', version: 2, members: 3 }));

    const result = await run(makeAccessProfileRequest({ name: 'Renamed' }));

    expect(filtersOf(db.orm.public.TeamAccessProfile)).toContainEqual({ id: 'profile-1' });
    expect(toUpdateData(db.orm.public.TeamAccessProfile.updateFirst)).toEqual({
      name: 'Renamed',
      description: null,
      isDefault: false,
      policy: { v: 1, tools: ['query'], operations: [], surfaces: [] },
      version: 'version + 1',
      updatedById: 'admin-id',
    });
    expect(result.previousAccessProfile).toEqual(expect.objectContaining({ name: 'Read only', version: 1 }));
    expect(result.accessProfile).toEqual(expect.objectContaining({ name: 'Renamed', version: 2, memberCount: 3 }));
  });

  it('reports a rename to a name that is already taken as a user-facing error', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(makeAccessProfileRecord());
    db.orm.public.TeamAccessProfile.updateFirst.mockRejectedValue(makeSqlError('23505'));

    const promise = run(makeAccessProfileRequest({ name: 'Admins' }));

    await expect(promise).rejects.toBeInstanceOf(UserFacingError);
    await expect(promise).rejects.toThrow('An access profile named "Admins" already exists.');
  });
});

describe('deleteAccessProfile', () => {
  function run(reassignToAccessProfileId?: string | null) {
    return teamDb.deleteAccessProfile({
      teamId: TEAM_ID,
      id: 'profile-1',
      runningUserId: 'admin-id',
      reassignToAccessProfileId,
    });
  }

  function expectNothingWritten() {
    expect(db.orm.public.TeamMember.updateAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMemberInvitation.updateAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.TeamAccessProfile.deleteFirst).not.toHaveBeenCalled();
  }

  beforeEach(() => {
    db.orm.public.TeamMember.all.mockResolvedValue([]);
    db.orm.public.TeamMember.updateAndCount.mockResolvedValue(0);
    db.orm.public.TeamMemberInvitation.updateAndCount.mockResolvedValue(0);
    db.orm.public.TeamAccessProfile.deleteFirst.mockResolvedValue({ id: 'profile-1' });
  });

  it('rejects a profile that does not belong to the team', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(null);

    await expect(run(null)).rejects.toBeInstanceOf(NotFoundError);
    expect(filtersOf(db.orm.public.TeamAccessProfile)).toEqual([{ id: 'profile-1', teamId: TEAM_ID }]);
    expectNothingWritten();
  });

  it.each([
    ['members', { members: 2, invitations: 0 }],
    ['invitations', { members: 0, invitations: 1 }],
  ])('refuses to delete a profile still assigned to %s without a reassignment target', async (_assignee, counts) => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(makeAccessProfileRecord(counts));

    await expect(run()).rejects.toThrow(/still assigned/);
    expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
    expectNothingWritten();
  });

  it('refuses to move members to the profile that is being deleted', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(makeAccessProfileRecord({ members: 1 }));

    await expect(run('profile-1')).rejects.toThrow(/cannot be moved to the profile that is being deleted/);
    expectNothingWritten();
  });

  it('rejects a reassignment target from another team before anything is written', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValueOnce(makeAccessProfileRecord({ members: 1 }));
    ownedAccessProfileRead.mockResolvedValueOnce(null);

    await expect(run('other-team-profile')).rejects.toBeInstanceOf(NotFoundError);
    expect(filtersOf(db.orm.public.TeamAccessProfile).at(-1)).toEqual({ id: 'other-team-profile', teamId: TEAM_ID });
    expectNothingWritten();
  });

  it('moves members and invitations to the target profile, then deletes', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValueOnce(makeAccessProfileRecord({ members: 2, invitations: 1 }));
    ownedAccessProfileRead.mockResolvedValueOnce({ id: 'profile-2' });
    db.orm.public.TeamMember.all.mockResolvedValue([{ userId: 'user-a' }, { userId: 'user-b' }]);
    db.orm.public.TeamMember.updateAndCount.mockResolvedValue(2);
    db.orm.public.TeamMemberInvitation.updateAndCount.mockResolvedValue(1);

    const result = await run('profile-2');

    expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
    expect(db.orm.public.TeamMember.updateAndCount).toHaveBeenCalledWith({ accessProfileId: 'profile-2', updatedById: 'admin-id' });
    expect(filtersOf(db.orm.public.TeamMember)).toContainEqual({ teamId: TEAM_ID, accessProfileId: 'profile-1' });
    expect(db.orm.public.TeamMemberInvitation.updateAndCount).toHaveBeenCalledWith({
      accessProfileId: 'profile-2',
      updatedById: 'admin-id',
    });
    expect(filtersOf(db.orm.public.TeamMemberInvitation)).toEqual([{ teamId: TEAM_ID, accessProfileId: 'profile-1' }]);
    expect(db.orm.public.TeamAccessProfile.deleteFirst).toHaveBeenCalledTimes(1);
    expect(filtersOf(db.orm.public.TeamAccessProfile).at(-1)).toEqual({ id: 'profile-1' });
    // Assignments must be moved first, the foreign key refuses to delete a profile that is still referenced
    const deleteCallOrder = db.orm.public.TeamAccessProfile.deleteFirst.mock.invocationCallOrder[0];
    expect(db.orm.public.TeamMember.updateAndCount.mock.invocationCallOrder[0]).toBeLessThan(deleteCallOrder);
    expect(db.orm.public.TeamMemberInvitation.updateAndCount.mock.invocationCallOrder[0]).toBeLessThan(deleteCallOrder);
    expect(result).toEqual({
      deletedAccessProfile: expect.objectContaining({ id: 'profile-1', memberCount: 2, invitationCount: 1 }),
      reassignedUserIds: ['user-a', 'user-b'],
      reassignedInvitationCount: 1,
    });
  });

  it('moves members and invitations to full access when the target is null', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(makeAccessProfileRecord({ members: 1, invitations: 1 }));
    db.orm.public.TeamMember.all.mockResolvedValue([{ userId: 'user-a' }]);
    db.orm.public.TeamMemberInvitation.updateAndCount.mockResolvedValue(1);

    await run(null);

    expect(db.orm.public.TeamAccessProfile.first).toHaveBeenCalledTimes(1);
    expect(ownedAccessProfileRead).not.toHaveBeenCalled();
    expect(db.orm.public.TeamMember.updateAndCount).toHaveBeenCalledWith({ accessProfileId: null, updatedById: 'admin-id' });
    expect(db.orm.public.TeamMemberInvitation.updateAndCount).toHaveBeenCalledWith({ accessProfileId: null, updatedById: 'admin-id' });
    expect(db.orm.public.TeamAccessProfile.deleteFirst).toHaveBeenCalledTimes(1);
    expect(filtersOf(db.orm.public.TeamAccessProfile).at(-1)).toEqual({ id: 'profile-1' });
  });

  it('deletes an unassigned profile without a reassignment target', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(makeAccessProfileRecord());

    const result = await run();

    expect(db.orm.public.TeamMember.updateAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.TeamAccessProfile.deleteFirst).toHaveBeenCalledTimes(1);
    expect(filtersOf(db.orm.public.TeamAccessProfile).at(-1)).toEqual({ id: 'profile-1' });
    expect(result).toEqual(expect.objectContaining({ reassignedUserIds: [], reassignedInvitationCount: 0 }));
  });

  it('counts only the invitations the dashboard still lists when deciding whether the profile is in use', async () => {
    db.orm.public.TeamAccessProfile.first.mockResolvedValue(makeAccessProfileRecord());

    await run();

    const [buildSelection] = (db.orm.public.TeamAccessProfile as any).fragment.mock.calls[0];
    const [{ expiresAt }] = recordQuery(buildSelection).include.invitations.where as { expiresAt: { gte: Date } }[];
    const countedSince = expiresAt.gte;
    const listedSince = Date.now() - teamDb.TEAM_INVITE_EXPIRES_DAYS * 24 * 60 * 60 * 1000;
    expect(Math.abs(countedSince.getTime() - listedSince)).toBeLessThan(60_000);
  });
});

describe('getSamlCertificateExpiration', () => {
  const samlConfiguration = { id: 'saml-1', idpCertificateExpiresAt: new Date('2027-01-01T00:00:00.000Z') };

  it('returns the certificate when the team logs in with SAML', async () => {
    db.orm.public.LoginConfiguration.first.mockResolvedValueOnce({ ssoEnabled: true, ssoProvider: 'SAML', samlConfiguration });

    await expect(teamDb.getSamlCertificateExpiration(TEAM_ID)).resolves.toEqual({
      configId: 'saml-1',
      expiresAt: samlConfiguration.idpCertificateExpiresAt,
    });
  });

  it('ignores a leftover SAML configuration when the team logs in with OIDC', async () => {
    db.orm.public.LoginConfiguration.first.mockResolvedValueOnce({ ssoEnabled: true, ssoProvider: 'OIDC', samlConfiguration });

    await expect(teamDb.getSamlCertificateExpiration(TEAM_ID)).resolves.toBeNull();
  });
});

describe('domain verification claims', () => {
  const OTHER_TEAM_ID = 'other-team-id';
  const DOMAIN = 'example.com';
  const CODE = 'jetstream-verification=new';
  const DAY_MS = 24 * 60 * 60 * 1000;

  function makeClaim(overrides: Record<string, unknown> = {}) {
    const now = new Date();
    return {
      id: 'claim-id',
      domain: DOMAIN,
      teamId: OTHER_TEAM_ID,
      status: 'PENDING',
      verificationCode: 'jetstream-verification=old',
      verifiedAt: null,
      expiresAt: new Date(now.getTime() + DAY_MS),
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  }

  describe('saveDomainVerification', () => {
    it('creates a PENDING claim with an expiry when the domain is unclaimed', async () => {
      db.orm.public.DomainVerification.first.mockResolvedValue(null);
      db.orm.public.DomainVerification.create.mockImplementation(async (data: Record<string, unknown>) =>
        makeClaim({ ...data, id: 'new-id' }),
      );

      const result = await teamDb.saveDomainVerification(TEAM_ID, DOMAIN, CODE, 'admin-id');

      expect(result.teamId).toBe(TEAM_ID);
      expect(result.status).toBe('PENDING');
      const [data] = db.orm.public.DomainVerification.create.mock.calls[0];
      expect(data.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * DAY_MS);
    });

    it('re-issues the code and expiry for a claim the same team already holds, only while it is still PENDING', async () => {
      db.orm.public.DomainVerification.first
        .mockResolvedValueOnce(makeClaim({ teamId: TEAM_ID }))
        .mockResolvedValueOnce(makeClaim({ teamId: TEAM_ID, verificationCode: CODE }));
      db.orm.public.DomainVerification.updateAndCount.mockResolvedValue(1);

      const result = await teamDb.saveDomainVerification(TEAM_ID, DOMAIN, CODE, 'admin-id');

      expect(result.verificationCode).toBe(CODE);
      expect(result.status).toBe('PENDING');
      // without the status predicate a concurrent verify would be overwritten
      expect(filtersOf(db.orm.public.DomainVerification)).toContainEqual({ id: 'claim-id', teamId: TEAM_ID, status: 'PENDING' });
      expect(db.orm.public.DomainVerification.updateAndCount).toHaveBeenCalledWith({
        verificationCode: CODE,
        status: 'PENDING',
        verifiedAt: null,
        expiresAt: expect.any(Date),
      });
      expect(db.orm.public.DomainVerification.updateFirst).not.toHaveBeenCalled();
      expect(db.orm.public.DomainVerification.create).not.toHaveBeenCalled();
    });

    it('returns the VERIFIED row untouched when a concurrent verify lands between the read and the re-issue', async () => {
      const verifiedAt = new Date();
      db.orm.public.DomainVerification.first
        // read inside the transaction: still PENDING
        .mockResolvedValueOnce(makeClaim({ teamId: TEAM_ID }))
        // re-read after the conditional update matched nothing: the verify committed first
        .mockResolvedValueOnce(makeClaim({ teamId: TEAM_ID, status: 'VERIFIED', verifiedAt }));
      db.orm.public.DomainVerification.updateAndCount.mockResolvedValue(0);

      const result = await teamDb.saveDomainVerification(TEAM_ID, DOMAIN, CODE, 'admin-id');

      expect(result.status).toBe('VERIFIED');
      expect(result.verificationCode).not.toBe(CODE);
      expect(db.orm.public.DomainVerification.updateFirst).not.toHaveBeenCalled();
      expect(db.orm.public.DomainVerification.create).not.toHaveBeenCalled();
    });

    it('asks for a retry when the claim was deleted between the read and the re-issue', async () => {
      db.orm.public.DomainVerification.first.mockResolvedValueOnce(makeClaim({ teamId: TEAM_ID })).mockResolvedValueOnce(null);
      db.orm.public.DomainVerification.updateAndCount.mockResolvedValue(0);

      await expect(teamDb.saveDomainVerification(TEAM_ID, DOMAIN, CODE, 'admin-id')).rejects.toThrow(/changed while it was being saved/);
      expect(db.orm.public.DomainVerification.create).not.toHaveBeenCalled();
    });

    it('leaves a VERIFIED claim the same team holds untouched instead of demoting it', async () => {
      db.orm.public.DomainVerification.first.mockResolvedValue(makeClaim({ teamId: TEAM_ID, status: 'VERIFIED', verifiedAt: new Date() }));

      const result = await teamDb.saveDomainVerification(TEAM_ID, DOMAIN, CODE, 'admin-id');

      expect(result.status).toBe('VERIFIED');
      expect(db.orm.public.DomainVerification.updateFirst).not.toHaveBeenCalled();
      expect(db.orm.public.DomainVerification.updateAndCount).not.toHaveBeenCalled();
      expect(db.orm.public.DomainVerification.create).not.toHaveBeenCalled();
    });

    it('refuses a domain another team holds as PENDING inside its window, without saying who holds it', async () => {
      db.orm.public.DomainVerification.first.mockResolvedValue(makeClaim());

      await expect(teamDb.saveDomainVerification(TEAM_ID, DOMAIN, CODE, 'admin-id')).rejects.toThrow(/cannot be claimed right now/);
      expect(db.orm.public.DomainVerification.deleteAndCount).not.toHaveBeenCalled();
      expect(db.orm.public.DomainVerification.create).not.toHaveBeenCalled();
    });

    it('refuses a domain another team has VERIFIED, even long after it was verified', async () => {
      db.orm.public.DomainVerification.first.mockResolvedValue(
        makeClaim({ status: 'VERIFIED', verifiedAt: new Date(Date.now() - 400 * DAY_MS), expiresAt: new Date(Date.now() - 390 * DAY_MS) }),
      );

      await expect(teamDb.saveDomainVerification(TEAM_ID, DOMAIN, CODE, 'admin-id')).rejects.toThrow(/cannot be claimed right now/);
      expect(db.orm.public.DomainVerification.deleteAndCount).not.toHaveBeenCalled();
      expect(db.orm.public.DomainVerification.create).not.toHaveBeenCalled();
    });

    it("releases another team's expired PENDING claim and creates a new one in the same transaction", async () => {
      db.orm.public.DomainVerification.first.mockResolvedValue(makeClaim({ expiresAt: new Date(Date.now() - DAY_MS) }));
      db.orm.public.DomainVerification.deleteAndCount.mockResolvedValue(1);
      db.orm.public.DomainVerification.create.mockImplementation(async (data: Record<string, unknown>) =>
        makeClaim({ ...data, id: 'new-id' }),
      );

      const assertLocked = trackTeamSeatLockWindow();
      const result = await teamDb.saveDomainVerification(TEAM_ID, DOMAIN, CODE, 'admin-id');

      expect(teamSeatsMock.withTeamLock).toHaveBeenCalledExactlyOnceWith(TEAM_ID, expect.any(Function));
      assertLocked(memberReads.actor);
      assertLocked(db.orm.public.DomainVerification.deleteAndCount);
      assertLocked(db.orm.public.DomainVerification.create);
      expect(filtersOf(db.orm.public.DomainVerification)).toEqual(
        expect.arrayContaining([{ id: 'claim-id', status: 'PENDING' }, { expiresAt: { lte: expect.any(Date) } }]),
      );
      expect(result.teamId).toBe(TEAM_ID);
      expect(result.verificationCode).toBe(CODE);
    });

    it('gives the same generic error when the expired claim changed between the read and the release', async () => {
      db.orm.public.DomainVerification.first.mockResolvedValue(makeClaim({ expiresAt: new Date(Date.now() - DAY_MS) }));
      db.orm.public.DomainVerification.deleteAndCount.mockResolvedValue(0);

      await expect(teamDb.saveDomainVerification(TEAM_ID, DOMAIN, CODE, 'admin-id')).rejects.toThrow(/cannot be claimed right now/);
      expect(db.orm.public.DomainVerification.create).not.toHaveBeenCalled();
    });

    it('gives the same generic error when two teams race to create the first claim', async () => {
      db.orm.public.DomainVerification.first.mockResolvedValue(null);
      db.orm.public.DomainVerification.create.mockRejectedValue(makeSqlError('23505'));

      await expect(teamDb.saveDomainVerification(TEAM_ID, DOMAIN, CODE, 'admin-id')).rejects.toThrow(/cannot be claimed right now/);
    });
  });

  describe('verifyDomainVerification', () => {
    beforeEach(() => {
      db.orm.public.DomainVerification.all.mockResolvedValue([{ domain: DOMAIN }]);
      db.orm.public.LoginConfiguration.updateFirst.mockResolvedValue({ id: 'login-config-id' });
    });

    it('refuses to verify an expired PENDING claim', async () => {
      db.orm.public.DomainVerification.first.mockResolvedValue(makeClaim({ teamId: TEAM_ID, expiresAt: new Date(Date.now() - DAY_MS) }));

      await expect(teamDb.verifyDomainVerification(TEAM_ID, 'claim-id', 'admin-id', 'jetstream-verification=old')).rejects.toThrow(
        /expired/,
      );
      expect(db.orm.public.DomainVerification.updateFirst).not.toHaveBeenCalled();
      expect(db.orm.public.LoginConfiguration.updateFirst).not.toHaveBeenCalled();
    });

    it('verifies a PENDING claim inside its window and rebuilds the login configuration domains', async () => {
      db.orm.public.DomainVerification.first.mockResolvedValue(makeClaim({ teamId: TEAM_ID }));
      db.orm.public.DomainVerification.updateFirst.mockResolvedValue(
        makeClaim({ teamId: TEAM_ID, status: 'VERIFIED', verifiedAt: new Date() }),
      );

      const result = await teamDb.verifyDomainVerification(TEAM_ID, 'claim-id', 'admin-id', 'jetstream-verification=old');

      expect(result.status).toBe('VERIFIED');
      expect(db.orm.public.LoginConfiguration.updateFirst).toHaveBeenCalledWith({ domains: [DOMAIN] });
      expect(filtersOf(db.orm.public.LoginConfiguration)).toEqual([{ teamId: TEAM_ID }]);
    });

    it('refuses proof for a code that was re-issued while the domain was being checked', async () => {
      db.orm.public.DomainVerification.first.mockResolvedValue(
        makeClaim({ teamId: TEAM_ID, verificationCode: 'jetstream-verification=new' }),
      );

      await expect(teamDb.verifyDomainVerification(TEAM_ID, 'claim-id', 'admin-id', 'jetstream-verification=old')).rejects.toThrow(
        /new verification code/,
      );
      expect(db.orm.public.DomainVerification.updateFirst).not.toHaveBeenCalled();
      expect(db.orm.public.LoginConfiguration.updateFirst).not.toHaveBeenCalled();
    });
  });

  describe('doesUserHaveSpecifiedRoles', () => {
    it('scopes the member count query to teamId, userId, and roles', async () => {
      db.orm.public.TeamMember.aggregate.mockResolvedValueOnce({ total: 1 });

      await expect(teamDb.doesUserHaveSpecifiedRoles({ teamId: TEAM_ID, userId: 'user-1', roles: ['MEMBER'] })).resolves.toBe(true);
      expect(filtersOf(db.orm.public.TeamMember)).toEqual([{ teamId: TEAM_ID, userId: 'user-1' }, { role: { in: ['MEMBER'] } }]);
    });
  });
});
