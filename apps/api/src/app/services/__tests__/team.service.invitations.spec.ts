import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserFacingError } from '../../utils/error-handler';
import { createInvitation, resendInvitation, TEAM_INVITE_EMAIL_COOLDOWN_MINUTES, updateTeamMemberStatusAndRole } from '../team.service';

/**
 * - Invitation emails: one per (team, recipient) per cooldown, on create and on resend, however the invitation row
 *   itself was created, revoked or re-created.
 * - Deactivation: `allSessionsRevoked` reports what actually happened to the member's sessions.
 */

const mocks = vi.hoisted(() => {
  // Stands in for the cache_entry table: a key can be consumed once until it is removed (or, in production, expires)
  const consumedCooldownKeys = new Set<string>();
  return {
    consumedCooldownKeys,
    cooldownNamespaces: [] as Array<{ namespace: string; ttlMs: number }>,
    teamDb: {
      TEAM_INVITE_EXPIRES_DAYS: 14,
      createTeamInvitation: vi.fn(),
      updateTeamInvitation: vi.fn(),
      findTeamInvitationById: vi.fn(),
      getTeamInvitations: vi.fn(),
      updateTeamMemberStatusAndRole: vi.fn(),
      findByUserId: vi.fn(),
    },
    sendTeamInviteEmail: vi.fn(),
    revokeAllUserSessions: vi.fn(),
    updateUserSessionTeamMembership: vi.fn(),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
});

vi.mock('@jetstream/api-config', () => ({
  logger: mocks.logger,
  DbCacheProvider: class {
    constructor(namespace: string, ttlMs: number) {
      mocks.cooldownNamespaces.push({ namespace, ttlMs });
    }
    async consumeOnceAsync(key: string) {
      if (mocks.consumedCooldownKeys.has(key)) {
        return false;
      }
      mocks.consumedCooldownKeys.add(key);
      return true;
    }
    async removeAsync(key: string) {
      mocks.consumedCooldownKeys.delete(key);
      return null;
    }
  },
}));
vi.mock('@jetstream/audit-logs', () => ({}));
vi.mock('@jetstream/auth/server', () => ({
  revokeAllUserSessions: mocks.revokeAllUserSessions,
  updateUserSessionTeamMembership: mocks.updateUserSessionTeamMembership,
}));
vi.mock('@jetstream/email', () => ({ sendTeamInviteEmail: mocks.sendTeamInviteEmail }));
vi.mock('../../db/team.db', () => mocks.teamDb);

const TEAM_ID = '3f0c2f6e-8a4b-4d1e-9c57-2b6d8e1a4f90';
const INVITATION_ID = 'c1a5b2d3-4e6f-4a7b-8c9d-0e1f2a3b4c5d';
const EMAIL = 'invitee@example.com';

function makeInvitation(overrides: Record<string, unknown> = {}) {
  return {
    id: INVITATION_ID,
    email: EMAIL,
    role: 'MEMBER',
    accessProfileId: null,
    previousAccessProfileId: null,
    expiresAt: new Date(Date.now() + 86_400_000),
    token: 'invite-token',
    team: { name: 'Acme' },
    ...overrides,
  };
}

function create(email = EMAIL, teamId = TEAM_ID) {
  return createInvitation({ runningUserId: 'admin-1', teamId, request: { email, role: 'MEMBER' } });
}

function resend(teamId = TEAM_ID) {
  return resendInvitation({
    runningUserId: 'admin-1',
    teamId,
    invitationId: INVITATION_ID,
    recipientEmail: EMAIL,
    expectedRole: 'MEMBER',
    request: {},
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.consumedCooldownKeys.clear();
  mocks.teamDb.createTeamInvitation.mockImplementation(async ({ request }: { request: { email: string } }) =>
    makeInvitation({ email: request.email }),
  );
  mocks.teamDb.updateTeamInvitation.mockResolvedValue(makeInvitation());
  mocks.teamDb.findTeamInvitationById.mockResolvedValue({ id: INVITATION_ID, email: EMAIL, role: 'MEMBER' });
  mocks.teamDb.getTeamInvitations.mockResolvedValue([]);
  mocks.sendTeamInviteEmail.mockResolvedValue(undefined);
});

describe('invitation email cooldown per recipient', () => {
  it('keeps the cooldown in a shared store for the configured number of minutes', async () => {
    await create();

    expect(mocks.cooldownNamespaces).toEqual([
      { namespace: 'team:invite-email-cooldown', ttlMs: TEAM_INVITE_EMAIL_COOLDOWN_MINUTES * 60_000 },
    ]);
  });

  it('refuses to resend to the same address inside the cooldown, without touching the invitation', async () => {
    await create();

    const error = await resend().catch((ex) => ex);

    expect(error).toBeInstanceOf(UserFacingError);
    expect(error.message).toBe(
      `An invitation was sent to ${EMAIL} less than 2 minutes ago. Wait a few minutes before sending another one.`,
    );
    expect(mocks.teamDb.updateTeamInvitation).not.toHaveBeenCalled();
    expect(mocks.sendTeamInviteEmail).toHaveBeenCalledTimes(1);
  });

  it('refuses to re-create a revoked invitation for the same address inside the cooldown', async () => {
    await create();

    await expect(create()).rejects.toThrow(/less than 2 minutes ago/);

    expect(mocks.teamDb.createTeamInvitation).toHaveBeenCalledTimes(1);
    expect(mocks.sendTeamInviteEmail).toHaveBeenCalledTimes(1);
  });

  it('treats the address and the team id case-insensitively', async () => {
    await create();

    await expect(create('Invitee@Example.COM', TEAM_ID.toUpperCase())).rejects.toThrow(/less than 2 minutes ago/);
    await expect(resend(TEAM_ID.toUpperCase())).rejects.toThrow(/less than 2 minutes ago/);

    expect(mocks.sendTeamInviteEmail).toHaveBeenCalledTimes(1);
  });

  it('sends only one email when two resends arrive together', async () => {
    const results = await Promise.allSettled([resend(), resend()]);

    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(mocks.sendTeamInviteEmail).toHaveBeenCalledTimes(1);
  });

  it('does not hold up other recipients or other teams', async () => {
    await create();
    await create('someone-else@example.com');
    await create(EMAIL, '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a');

    expect(mocks.sendTeamInviteEmail).toHaveBeenCalledTimes(3);
  });

  it('gives the cooldown back when the invitation could not be saved, so a fixed request can be retried at once', async () => {
    mocks.teamDb.createTeamInvitation.mockRejectedValueOnce(new UserFacingError('No seats available'));

    await expect(create()).rejects.toThrow('No seats available');
    expect(mocks.sendTeamInviteEmail).not.toHaveBeenCalled();

    await expect(create()).resolves.toBeDefined();
    expect(mocks.sendTeamInviteEmail).toHaveBeenCalledTimes(1);
  });

  it('gives the cooldown back when the email could not be sent', async () => {
    mocks.sendTeamInviteEmail.mockRejectedValueOnce(new Error('mail provider down'));

    await expect(resend()).rejects.toThrow('mail provider down');
    await expect(resend()).resolves.toBeDefined();

    expect(mocks.sendTeamInviteEmail).toHaveBeenCalledTimes(2);
  });
});

describe('updateTeamMemberStatusAndRole - session revocation result', () => {
  const USER_ID = '7a6b5c4d-3e2f-4a1b-8c9d-0e1f2a3b4c5d';
  const request = { teamId: TEAM_ID, userId: USER_ID, runningUserId: 'admin-1', runningUserRole: 'ADMIN' } as const;

  beforeEach(() => {
    mocks.teamDb.findByUserId.mockResolvedValue({ id: TEAM_ID, members: [] });
    mocks.teamDb.updateTeamMemberStatusAndRole.mockImplementation(async ({ status }: { status: string }) => ({
      teamMember: { userId: USER_ID, role: 'MEMBER', status },
      previousMember: { role: 'MEMBER', status: 'ACTIVE', email: 'member@example.com' },
    }));
    mocks.updateUserSessionTeamMembership.mockResolvedValue(undefined);
  });

  it('reports the sessions revoked only when the revocation succeeded', async () => {
    mocks.revokeAllUserSessions.mockResolvedValue(undefined);

    const result = await updateTeamMemberStatusAndRole({ ...request, status: 'INACTIVE' });

    expect(mocks.revokeAllUserSessions).toHaveBeenCalledWith(USER_ID);
    expect(result.allSessionsRevoked).toBe(true);
  });

  it('reports the sessions NOT revoked when the revocation failed, and still returns the committed change', async () => {
    mocks.revokeAllUserSessions.mockRejectedValue(new Error('connection lost'));

    const result = await updateTeamMemberStatusAndRole({ ...request, status: 'INACTIVE' });

    expect(result.allSessionsRevoked).toBe(false);
    expect(result.team).toEqual({ id: TEAM_ID, members: [] });
    expect(mocks.logger.error).toHaveBeenCalled();
  });

  it('revokes nothing on a reactivation', async () => {
    const result = await updateTeamMemberStatusAndRole({ ...request, status: 'ACTIVE' });

    expect(mocks.revokeAllUserSessions).not.toHaveBeenCalled();
    expect(result.allSessionsRevoked).toBe(false);
  });
});
