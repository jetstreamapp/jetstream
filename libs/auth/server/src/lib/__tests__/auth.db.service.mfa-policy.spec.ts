import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkMfaActionAllowedOrThrow,
  createOrUpdateOtpAuthFactor,
  deleteAuthFactor,
  handleSignInOrRegistration,
  toggleEnableDisableAuthFactor,
} from '../auth.db.service';
import { InvalidAction } from '../auth.errors';

/**
 * A team's allowedMfaMethods is enforced on the server for every path that can add or honour a
 * factor, not only the enable/disable toggle: enrolling an authenticator, and the password/OAuth
 * login path that turns enabled factors into the second-factor prompt.
 */

const prismaMock = vi.hoisted(() => ({
  user: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findFirstOrThrow: vi.fn(),
    update: vi.fn(),
  },
  team: {
    findFirst: vi.fn(),
  },
  teamMember: {
    findFirst: vi.fn(),
  },
  authFactors: {
    findMany: vi.fn(),
    update: vi.fn(),
    upsert: vi.fn(),
    delete: vi.fn(),
  },
  authIdentity: {
    create: vi.fn(),
  },
  rememberedDevice: {
    findFirst: vi.fn(),
    // enrolling an authenticator forgets the remembered devices in the same transaction
    deleteMany: vi.fn(),
  },
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: { JETSTREAM_AUTH_2FA_EMAIL_DEFAULT_VALUE: false, JETSTREAM_AUTH_OTP_SECRET: Buffer.alloc(32, 1).toString('base64') },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: prismaMock,
  DbCacheProvider: class {
    static cleanupExpired = vi.fn();
    consumeOnceAsync = vi.fn();
  },
}));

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
  prismaMock.user.update.mockResolvedValue({});
  prismaMock.teamMember.findFirst.mockResolvedValue(null);
  prismaMock.rememberedDevice.findFirst.mockResolvedValue(null);
  prismaMock.authFactors.findMany.mockResolvedValue([]);
  prismaMock.authFactors.update.mockResolvedValue({});
  prismaMock.authFactors.upsert.mockResolvedValue({});
  prismaMock.authFactors.delete.mockResolvedValue({});
  prismaMock.rememberedDevice.deleteMany.mockResolvedValue({ count: 0 });
  prismaMock.$queryRaw.mockResolvedValue([]);
  prismaMock.$transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback(prismaMock));
});

describe('createOrUpdateOtpAuthFactor - team allowed MFA methods', () => {
  it('refuses to enroll an authenticator when the team does not allow it', async () => {
    prismaMock.teamMember.findFirst.mockResolvedValue({ teamId: TEAM_ID });
    prismaMock.team.findFirst.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email'] }));

    await expect(
      createOrUpdateOtpAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: { teamId: TEAM_ID } as never }, 'secret'),
    ).rejects.toBeInstanceOf(InvalidAction);
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prismaMock.authFactors.upsert).not.toHaveBeenCalled();
  });

  it('enforces team policy from Postgres even when session teamMembership is stale null', async () => {
    prismaMock.teamMember.findFirst.mockResolvedValue({ teamId: TEAM_ID });
    prismaMock.team.findFirst.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email'] }));

    await expect(createOrUpdateOtpAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: null }, 'secret')).rejects.toBeInstanceOf(
      InvalidAction,
    );
    expect(prismaMock.teamMember.findFirst).toHaveBeenCalledWith({
      select: { teamId: true },
      where: { userId: USER_ID, status: 'ACTIVE', team: { status: 'ACTIVE' } },
    });
    expect(prismaMock.authFactors.upsert).not.toHaveBeenCalled();
  });

  it('enrolls the authenticator when the team allows it', async () => {
    prismaMock.teamMember.findFirst.mockResolvedValue({ teamId: TEAM_ID });
    prismaMock.team.findFirst.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email', 'otp'] }));

    await createOrUpdateOtpAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: { teamId: TEAM_ID } as never }, 'secret');

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.teamMember.findFirst.mock.invocationCallOrder[0]);
    expect(prismaMock.authFactors.upsert).toHaveBeenCalledTimes(1);
  });

  it('enrolls the authenticator for a user without a team', async () => {
    await createOrUpdateOtpAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: null }, 'secret');

    expect(prismaMock.team.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.authFactors.upsert).toHaveBeenCalledTimes(1);
  });
});

describe('MFA factor mutations serialize under user row lock and transaction client', () => {
  it('toggleEnableDisableAuthFactor locks user row, checks policy on tx, and upserts non-otp factor on tx', async () => {
    const txMock = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      teamMember: { findFirst: vi.fn().mockResolvedValue({ teamId: TEAM_ID }) },
      team: { findFirst: vi.fn().mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email', 'otp'], requireMfa: true })) },
      authFactors: { findMany: vi.fn().mockResolvedValue([]), upsert: vi.fn().mockResolvedValue({}), update: vi.fn() },
      rememberedDevice: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    };
    prismaMock.$transaction.mockImplementationOnce(async (cb: (tx: unknown) => unknown) => cb(txMock));

    await toggleEnableDisableAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: null }, '2fa-email', 'enable');

    expect(txMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(txMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(txMock.teamMember.findFirst.mock.invocationCallOrder[0]);
    expect(txMock.authFactors.upsert).toHaveBeenCalledTimes(1);
    // Top-level prisma client must NOT be used for the upsert inside the transaction
    expect(prismaMock.authFactors.upsert).not.toHaveBeenCalled();
  });

  it('deleteAuthFactor locks user row and checks remaining required factors on tx before deleting', async () => {
    const txMock = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      teamMember: { findFirst: vi.fn().mockResolvedValue({ teamId: TEAM_ID }) },
      team: { findFirst: vi.fn().mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email', 'otp'], requireMfa: true })) },
      authFactors: { findMany: vi.fn().mockResolvedValue([]), delete: vi.fn().mockResolvedValue({}) },
      rememberedDevice: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    };
    prismaMock.$transaction.mockImplementationOnce(async (cb: (tx: unknown) => unknown) => cb(txMock));

    await expect(deleteAuthFactor({ id: USER_ID, email: EMAIL, teamMembership: null }, '2fa-otp')).rejects.toBeInstanceOf(InvalidAction);

    expect(txMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(txMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(txMock.authFactors.findMany.mock.invocationCallOrder[0]);
    expect(txMock.authFactors.delete).not.toHaveBeenCalled();
  });

  it.each(['disable', 'delete'] as const)('prevents %s of the last allowed factor when only SSO requires MFA', async (action) => {
    prismaMock.teamMember.findFirst.mockResolvedValue({ teamId: TEAM_ID });
    const team = teamWithLoginConfig({ allowedMfaMethods: ['otp'] });
    Object.assign(team.loginConfig, { ssoEnabled: true, ssoProvider: 'SAML', ssoRequireMfa: true });
    prismaMock.team.findFirst.mockResolvedValue(team);
    prismaMock.authFactors.findMany.mockResolvedValue([]);
    await expect(
      checkMfaActionAllowedOrThrow({ id: USER_ID, email: EMAIL, teamMembership: null }, '2fa-otp', action),
    ).rejects.toBeInstanceOf(InvalidAction);
  });

  it('checkMfaActionAllowedOrThrow queries active team membership from Postgres rather than session', async () => {
    prismaMock.teamMember.findFirst.mockResolvedValue({ teamId: TEAM_ID });
    prismaMock.team.findFirst.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['otp'], requireMfa: true }));
    prismaMock.authFactors.findMany.mockResolvedValue([]);

    await expect(
      checkMfaActionAllowedOrThrow({ id: USER_ID, email: EMAIL, teamMembership: null }, '2fa-otp', 'disable'),
    ).rejects.toBeInstanceOf(InvalidAction);
  });
});

describe('handleSignInOrRegistration - factors offered at login honour allowed MFA methods', () => {
  it('drops an enabled factor the team no longer allows', async () => {
    prismaMock.user.findFirst.mockResolvedValue(
      makeMember([
        { type: '2fa-email', enabled: true },
        { type: '2fa-otp', enabled: true },
      ]),
    );
    prismaMock.team.findFirst.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['otp'], requireMfa: true }));

    const result = await signInWithGoogle();

    expect(result.verificationRequired.twoFactor.map(({ type }) => type)).toEqual(['2fa-otp']);
    expect(result.mfaEnrollmentRequired).toBe(false);
  });

  it('keeps every enabled factor when the team allows them all', async () => {
    prismaMock.user.findFirst.mockResolvedValue(
      makeMember([
        { type: '2fa-email', enabled: true },
        { type: '2fa-otp', enabled: true },
      ]),
    );
    prismaMock.team.findFirst.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['email', 'otp'] }));

    const result = await signInWithGoogle();

    expect(result.verificationRequired.twoFactor.map(({ type }) => type)).toEqual(['2fa-otp', '2fa-email']);
  });

  it.each([
    ['has email enabled', [{ type: '2fa-email', enabled: true }]],
    ['has no factors', []],
    ['has a disabled authenticator', [{ type: '2fa-otp', enabled: false }]],
  ])('asks for an emailed code ahead of the required authenticator enrollment when the user %s', async (_state, authFactors) => {
    prismaMock.user.findFirst.mockResolvedValue(makeMember(authFactors));
    prismaMock.team.findFirst.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['otp'], requireMfa: true }));

    const result = await signInWithGoogle();

    expect(result.verificationRequired).toEqual({ email: false, twoFactor: [{ enabled: true, type: '2fa-email' }] });
    expect(result.mfaEnrollmentRequired).toEqual({ factor: '2fa-otp' });
  });

  it('does not ask for a code or enrollment when the team does not require MFA', async () => {
    prismaMock.user.findFirst.mockResolvedValue(makeMember([]));
    prismaMock.team.findFirst.mockResolvedValue(teamWithLoginConfig({ allowedMfaMethods: ['otp'] }));

    const result = await signInWithGoogle();

    expect(result.verificationRequired.twoFactor).toEqual([]);
    expect(result.mfaEnrollmentRequired).toBe(false);
  });
});
