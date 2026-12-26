import { createDbMock, DbMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AcceptedInvitation, addMemberFromInvitation, findDefaultAccessProfileId } from '../membership';
import { assertSeatAvailable, lockTeamRow } from '../seat-enforcement';

vi.mock('../seat-enforcement', () => ({
  assertSeatAvailable: vi.fn(),
  lockTeamRow: vi.fn(),
}));

const TEAM_ID = 'team-1';
const USER_ID = 'user-1';

let tx: DbMock;

/** Evaluates every filter a model was queried with, turning the callback form into a plain object */
function filtersOf(model: DbMock['orm']['public'][string]) {
  const fields: any = new Proxy({}, { get: (_target, field: string) => ({ gte: (value: unknown) => ({ [field]: { gte: value } }) }) });
  return model.where.mock.calls.map(([filter]) => (typeof filter === 'function' ? filter(fields) : filter));
}

function run(invitation: AcceptedInvitation = { id: 'invite-1', role: 'MEMBER' }) {
  return addMemberFromInvitation(tx as any, { teamId: TEAM_ID, userId: USER_ID, invitation });
}

describe('addMemberFromInvitation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tx = createDbMock();
    tx.orm.public['TeamMemberInvitation'].firstOrThrow.mockResolvedValue({ role: 'MEMBER', accessProfileId: null });
    tx.orm.public['TeamMemberInvitation'].deleteFirst.mockResolvedValue({ id: 'invite-1' });
    tx.orm.public['TeamMember'].create.mockImplementation(async (data) => ({
      role: data.role,
      status: data.status,
      accessProfileId: data.accessProfileId,
    }));
  });

  it('takes the team lock, then re-reads the unexpired invitation before converting its reservation', async () => {
    await run();

    expect(lockTeamRow).toHaveBeenCalledWith(tx, TEAM_ID);
    expect(tx.orm.public['TeamMemberInvitation'].select).toHaveBeenCalledWith('role', 'accessProfileId');
    expect(filtersOf(tx.orm.public['TeamMemberInvitation']).slice(0, 2)).toEqual([
      { id: 'invite-1', teamId: TEAM_ID },
      { expiresAt: { gte: expect.any(Date) } },
    ]);
    expect(assertSeatAvailable).toHaveBeenCalledWith(tx, { teamId: TEAM_ID, kind: 'ACCEPT_INVITATION', role: 'MEMBER' });
    expect(tx.orm.public['TeamMemberInvitation'].deleteFirst).toHaveBeenCalledTimes(1);
    expect(filtersOf(tx.orm.public['TeamMemberInvitation']).at(-1)).toEqual({ id: 'invite-1' });
  });

  it('grants the role and access profile from the locked re-read, not the caller snapshot', async () => {
    tx.orm.public['TeamMemberInvitation'].firstOrThrow.mockResolvedValue({ role: 'ADMIN', accessProfileId: null });

    const result = await run({ id: 'invite-1', role: 'MEMBER' });

    expect(assertSeatAvailable).toHaveBeenCalledWith(tx, { teamId: TEAM_ID, kind: 'ACCEPT_INVITATION', role: 'ADMIN' });
    expect(tx.orm.public['TeamMember'].create).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: TEAM_ID, userId: USER_ID, role: 'ADMIN', status: 'ACTIVE' }),
    );
    expect(result).toEqual({ role: 'ADMIN', status: 'ACTIVE', accessProfileId: null });
  });

  it("copies the invitation's access profile onto the new membership and returns it", async () => {
    tx.orm.public['TeamMemberInvitation'].firstOrThrow.mockResolvedValue({ role: 'MEMBER', accessProfileId: 'profile-1' });

    const result = await run();

    expect(tx.orm.public['TeamMember'].select).toHaveBeenCalledWith('role', 'status', 'accessProfileId');
    expect(tx.orm.public['TeamMember'].create).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: TEAM_ID, userId: USER_ID, accessProfileId: 'profile-1' }),
    );
    expect(result).toEqual({ role: 'MEMBER', status: 'ACTIVE', accessProfileId: 'profile-1' });
  });

  it('creates a full access membership when the invitation has no access profile', async () => {
    await run();

    expect(tx.orm.public['TeamMember'].create).toHaveBeenCalledWith(expect.objectContaining({ accessProfileId: null }));
  });

  it('never checks seats for a BILLING invitation', async () => {
    tx.orm.public['TeamMemberInvitation'].firstOrThrow.mockResolvedValue({ role: 'BILLING', accessProfileId: null });

    await run();

    expect(assertSeatAvailable).not.toHaveBeenCalled();
    expect(tx.orm.public['TeamMember'].create).toHaveBeenCalledTimes(1);
  });

  it('checks eligibility against the re-read role, under the lock, before taking a seat', async () => {
    tx.orm.public['TeamMemberInvitation'].firstOrThrow.mockResolvedValue({ role: 'ADMIN', accessProfileId: null });
    const assertAcceptable = vi.fn();

    await addMemberFromInvitation(tx as any, {
      teamId: TEAM_ID,
      userId: USER_ID,
      invitation: { id: 'invite-1', role: 'MEMBER' },
      assertAcceptable,
    });

    expect(assertAcceptable).toHaveBeenCalledWith(tx, { role: 'ADMIN' });
    expect(vi.mocked(lockTeamRow).mock.invocationCallOrder[0]).toBeLessThan(assertAcceptable.mock.invocationCallOrder[0]);
    expect(assertAcceptable.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(assertSeatAvailable).mock.invocationCallOrder[0]);
  });

  it('writes nothing when the eligibility check refuses the re-read role', async () => {
    await expect(
      addMemberFromInvitation(tx as any, {
        teamId: TEAM_ID,
        userId: USER_ID,
        invitation: { id: 'invite-1', role: 'MEMBER' },
        assertAcceptable: () => {
          throw new Error('SSO required');
        },
      }),
    ).rejects.toThrow('SSO required');

    expect(assertSeatAvailable).not.toHaveBeenCalled();
    expect(tx.orm.public['TeamMemberInvitation'].deleteFirst).not.toHaveBeenCalled();
    expect(tx.orm.public['TeamMember'].create).not.toHaveBeenCalled();
  });

  it('writes nothing when the seat check rejects', async () => {
    vi.mocked(assertSeatAvailable).mockRejectedValueOnce(new Error('no seats'));

    await expect(run()).rejects.toThrow('no seats');

    expect(tx.orm.public['TeamMemberInvitation'].deleteFirst).not.toHaveBeenCalled();
    expect(tx.orm.public['TeamMember'].create).not.toHaveBeenCalled();
  });
});

describe('findDefaultAccessProfileId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tx = createDbMock();
  });

  it("returns the id of the team's oldest default profile", async () => {
    tx.orm.public['TeamAccessProfile'].first.mockResolvedValue({ id: 'profile-default' });

    await expect(findDefaultAccessProfileId(tx as any, TEAM_ID)).resolves.toBe('profile-default');

    expect(tx.orm.public['TeamAccessProfile'].select).toHaveBeenCalledWith('id');
    expect(filtersOf(tx.orm.public['TeamAccessProfile'])).toEqual([{ teamId: TEAM_ID, isDefault: true }]);
    const [orderBy] = tx.orm.public['TeamAccessProfile'].orderBy.mock.calls[0];
    expect(orderBy({ createdAt: { asc: () => 'createdAt asc' } })).toBe('createdAt asc');
  });

  it('returns null (full access) when the team has no default profile', async () => {
    tx.orm.public['TeamAccessProfile'].first.mockResolvedValue(null);

    await expect(findDefaultAccessProfileId(tx as any, TEAM_ID)).resolves.toBeNull();
  });
});
