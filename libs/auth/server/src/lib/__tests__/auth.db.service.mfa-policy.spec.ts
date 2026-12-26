import { prisma } from '@jetstream/api-config';
import { createDbMock, type DbMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkMfaActionAllowedOrThrow,
  createOrUpdateOtpAuthFactor,
  deleteAuthFactor,
  handleSignInOrRegistration,
  toggleEnableDisableAuthFactor,
} from '../auth.db.service';
import { InvalidAction } from '../auth.errors';
import { filtersOf } from './db-mock.utils';

/**
 * A team's allowedMfaMethods is enforced on the server for every path that can add or honour a
 * factor, not only the enable/disable toggle: enrolling an authenticator, and the password/OAuth
 * login path that turns enabled factors into the second-factor prompt.
 */

vi.mock('@jetstream/api-config', async () => ({
  ENV: { JETSTREAM_AUTH_2FA_EMAIL_DEFAULT_VALUE: false, JETSTREAM_AUTH_OTP_SECRET: Buffer.alloc(32, 1).toString('base64') },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
  DbCacheProvider: class {
    static cleanupExpired = vi.fn();
    consumeOnceAsync = vi.fn();
  },
}));

const prismaMock = prisma as unknown as DbMock;
const db = prismaMock.orm.public;

const TEAM_ID = 'team-1';
const USER_ID = 'user-1';
const EMAIL = 'member@example.com';
const LOGIN_CONFIG_ID = '11111111-1111-4111-8111-111111111111';

const providerUser = {
  id: 'google-identity',
  email: EMAIL,
  emailVerified: true,
  username: 'member',
  name: 'Member',
  givenName: null,
  familyName: null,
  picture: null,
};

function makeMember(authFactors: { type: string; enabled: boolean }[]) {
  return {
    id: USER_ID,
    name: 'Member',
    email: EMAIL,
    emailVerified: true,
    tosAcceptedVersion: null,
    authFactors,
    teamMembership: { teamId: TEAM_ID, role: 'MEMBER', status: 'ACTIVE' },
  };
}

function teamWithLoginConfig({ allowedMfaMethods, requireMfa = false }: { allowedMfaMethods: string[]; requireMfa?: boolean }) {
  return {
    loginConfig: {
      id: LOGIN_CONFIG_ID,
      allowedMfaMethods,
      allowedProviders: ['google', 'credentials'],
      requireMfa,
      allowIdentityLinking: true,
      autoAddToTeam: false,
      domains: [],
      ssoProvider: 'NONE',
      ssoEnabled: false,
      ssoJitProvisioningEnabled: false,
      ssoBypassEnabled: true,
      ssoBypassEnabledRoles: ['ADMIN'],
      ssoRequireMfa: false,
      samlConfiguration: null,
      oidcConfiguration: null,
      team: { id: TEAM_ID },
    },
  };
}

function signInWithGoogle() {
  return handleSignInOrRegistration({
    providerType: 'oauth',
    provider: 'google',
    providerUser,
    teamInvite: null,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.User.updateFirst.mockResolvedValue({});
  db.TeamMember.first.mockResolvedValue(null);
  db.RememberedDevice.first.mockResolvedValue(null);
  db.AuthFactors.all.mockResolvedValue([]);
  db.AuthFactors.updateFirst.mockResolvedValue({});
  db.AuthFactors.upsert.mockResolvedValue({});
  db.AuthFactors.deleteFirst.mockResolvedValue({});
  db.RememberedDevice.deleteAndCount.mockResolvedValue(0);
  prismaMock.query.mockResolvedValue([]);
  prismaMock.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback(prismaMock));
});

describe('createOrUpdateOtpAuthFactor - team allowed MFA methods', () => {
  it('refuses to enroll an authenticator when the team does not allow it', async () => {
    db.TeamMember.first.mockResolvedValue({ teamId: TEAM_ID });
    db.Team.first.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email'] }));

    await expect(
      createOrUpdateOtpAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: { teamId: TEAM_ID } as never }, 'secret'),
    ).rejects.toBeInstanceOf(InvalidAction);
    expect(prismaMock.query).toHaveBeenCalledTimes(1);
    expect(db.AuthFactors.upsert).not.toHaveBeenCalled();
  });

  it('enforces team policy from Postgres even when session teamMembership is stale null', async () => {
    db.TeamMember.first.mockResolvedValue({ teamId: TEAM_ID });
    db.Team.first.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email'] }));

    await expect(createOrUpdateOtpAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: null }, 'secret')).rejects.toBeInstanceOf(
      InvalidAction,
    );
    expect(db.TeamMember.select).toHaveBeenCalledWith('teamId');
    expect(filtersOf(db.TeamMember)).toEqual([{ userId: USER_ID, status: 'ACTIVE' }, { team: { some: { status: 'ACTIVE' } } }]);
    expect(db.AuthFactors.upsert).not.toHaveBeenCalled();
  });

  it('enrolls the authenticator when the team allows it', async () => {
    db.TeamMember.first.mockResolvedValue({ teamId: TEAM_ID });
    db.Team.first.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email', 'otp'] }));

    await createOrUpdateOtpAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: { teamId: TEAM_ID } as never }, 'secret');

    expect(prismaMock.transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.query.mock.invocationCallOrder[0]).toBeLessThan(db.TeamMember.first.mock.invocationCallOrder[0]);
    expect(db.AuthFactors.upsert).toHaveBeenCalledTimes(1);
  });

  it('enrolls the authenticator for a user without a team', async () => {
    await createOrUpdateOtpAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: null }, 'secret');

    expect(db.Team.first).not.toHaveBeenCalled();
    expect(prismaMock.transaction).toHaveBeenCalledTimes(1);
    expect(db.AuthFactors.upsert).toHaveBeenCalledTimes(1);
  });
});

describe('MFA factor mutations serialize under user row lock and transaction client', () => {
  it('toggleEnableDisableAuthFactor locks user row, checks policy on tx, and upserts non-otp factor on tx', async () => {
    const txMock = createDbMock();
    const tx = txMock.orm.public;
    txMock.query.mockResolvedValue([]);
    tx.TeamMember.first.mockResolvedValue({ teamId: TEAM_ID });
    tx.Team.first.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email', 'otp'], requireMfa: true }));
    tx.AuthFactors.all.mockResolvedValue([]);
    prismaMock.transaction.mockImplementationOnce(async (callback: (tx: unknown) => unknown) => callback(txMock));

    await toggleEnableDisableAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: null }, '2fa-email', 'enable');

    expect(txMock.query).toHaveBeenCalledTimes(1);
    expect(txMock.query.mock.invocationCallOrder[0]).toBeLessThan(tx.TeamMember.first.mock.invocationCallOrder[0]);
    expect(tx.AuthFactors.upsert).toHaveBeenCalledTimes(1);
    // Top-level prisma client must NOT be used for the upsert inside the transaction
    expect(db.AuthFactors.upsert).not.toHaveBeenCalled();
  });

  it('deleteAuthFactor locks user row and checks remaining required factors on tx before deleting', async () => {
    const txMock = createDbMock();
    const tx = txMock.orm.public;
    txMock.query.mockResolvedValue([]);
    tx.TeamMember.first.mockResolvedValue({ teamId: TEAM_ID });
    tx.Team.first.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email', 'otp'], requireMfa: true }));
    tx.AuthFactors.all.mockResolvedValue([]);
    prismaMock.transaction.mockImplementationOnce(async (callback: (tx: unknown) => unknown) => callback(txMock));

    await expect(deleteAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: null }, '2fa-otp')).rejects.toBeInstanceOf(InvalidAction);

    expect(txMock.query).toHaveBeenCalledTimes(1);
    expect(txMock.query.mock.invocationCallOrder[0]).toBeLessThan(tx.AuthFactors.all.mock.invocationCallOrder[0]);
    expect(tx.AuthFactors.deleteFirst).not.toHaveBeenCalled();
  });

  it.each(['disable', 'delete'] as const)('prevents %s of the last allowed factor when only SSO requires MFA', async (action) => {
    db.TeamMember.first.mockResolvedValue({ teamId: TEAM_ID });
    const team = teamWithLoginConfig({ allowedMfaMethods: ['otp'] });
    Object.assign(team.loginConfig, { ssoEnabled: true, ssoProvider: 'SAML', ssoRequireMfa: true });
    db.Team.first.mockResolvedValue(team);
    db.AuthFactors.all.mockResolvedValue([]);
    await expect(
      checkMfaActionAllowedOrThrow({ id: USER_ID, email: EMAIL, teamMembership: null }, '2fa-otp', action),
    ).rejects.toBeInstanceOf(InvalidAction);
  });

  it('checkMfaActionAllowedOrThrow queries active team membership from Postgres rather than session', async () => {
    db.TeamMember.first.mockResolvedValue({ teamId: TEAM_ID });
    db.Team.first.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['otp'], requireMfa: true }));
    db.AuthFactors.all.mockResolvedValue([]);

    await expect(
      checkMfaActionAllowedOrThrow({ id: USER_ID, email: EMAIL, teamMembership: null }, '2fa-otp', 'disable'),
    ).rejects.toBeInstanceOf(InvalidAction);
  });
});

describe('handleSignInOrRegistration - factors offered at login honour allowed MFA methods', () => {
  it('drops an enabled factor the team no longer allows', async () => {
    db.User.first.mockResolvedValue(
      makeMember([
        { type: '2fa-email', enabled: true },
        { type: '2fa-otp', enabled: true },
      ]),
    );
    db.Team.first.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['otp'], requireMfa: true }));

    const result = await signInWithGoogle();

    expect(result.verificationRequired.twoFactor.map(({ type }) => type)).toEqual(['2fa-otp']);
    expect(result.mfaEnrollmentRequired).toBe(false);
  });

  it('keeps every enabled factor when the team allows them all', async () => {
    db.User.first.mockResolvedValue(
      makeMember([
        { type: '2fa-email', enabled: true },
        { type: '2fa-otp', enabled: true },
      ]),
    );
    db.Team.first.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email', 'otp'] }));

    const result = await signInWithGoogle();

    expect(result.verificationRequired.twoFactor.map(({ type }) => type)).toEqual(['2fa-otp', '2fa-email']);
  });

  it.each([
    ['has email enabled', [{ type: '2fa-email', enabled: true }]],
    ['has no factors', []],
    ['has a disabled authenticator', [{ type: '2fa-otp', enabled: false }]],
  ])('asks for an emailed code ahead of the required authenticator enrollment when the user %s', async (_state, authFactors) => {
    db.User.first.mockResolvedValue(makeMember(authFactors));
    db.Team.first.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['otp'], requireMfa: true }));

    const result = await signInWithGoogle();

    expect(result.verificationRequired).toEqual({ email: false, twoFactor: [{ enabled: true, type: '2fa-email' }] });
    expect(result.mfaEnrollmentRequired).toEqual({ factor: '2fa-otp' });
  });

  it('does not ask for a code or enrollment when the team does not require MFA', async () => {
    db.User.first.mockResolvedValue(makeMember([]));
    db.Team.first.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['otp'] }));

    const result = await signInWithGoogle();

    expect(result.verificationRequired.twoFactor).toEqual([]);
    expect(result.mfaEnrollmentRequired).toBe(false);
  });
});
