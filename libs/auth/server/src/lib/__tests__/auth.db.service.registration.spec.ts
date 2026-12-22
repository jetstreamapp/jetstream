import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CURRENT_TOS_VERSION } from '../auth.constants';
import { handleSignInOrRegistration, PLACEHOLDER_USER } from '../auth.db.service';
import { EmailDomainNotAllowed, LoginWithExistingIdentity, SsoRequired } from '../auth.errors';

/**
 * Locks in the blocked-domain and SSO-domain rejections on credentials registration and, more
 * importantly, that both run BEFORE the "email already in use" branch.
 *
 * That branch deliberately returns a placeholder verification flow instead of an error so it cannot
 * be used to enumerate accounts. Rejecting either kind of domain after it would surface an error only
 * for addresses with no account, turning the pair of responses into exactly the oracle that branch
 * exists to avoid.
 */

const prismaMock = vi.hoisted(() => ({
  user: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
  passwordHistory: { create: vi.fn() },
  blockedEmailDomain: { findMany: vi.fn() },
  loginConfiguration: { findFirst: vi.fn() },
  teamMemberInvitation: { findFirst: vi.fn() },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: {},
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: prismaMock,
  DbCacheProvider: class {
    static cleanupExpired = vi.fn();
    consumeOnceAsync = vi.fn();
  },
}));

const BLOCKED_EMAIL = 'someone@burner.example.com';
const ALLOWED_EMAIL = 'someone@company.example.com';
const SSO_DOMAIN_EMAIL = 'someone@sso.example.com';
const TEAM_ID = 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb';
const OTHER_TEAM_ID = 'dddddddd-0000-4000-8000-dddddddddddd';

const EXISTING_USER = {
  id: 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa',
  name: 'Existing User',
  emailVerified: true,
  tosAcceptedVersion: '1',
  authFactors: [],
  teamMembership: null,
};

/** A team that verified sso.example.com and turned SSO on */
const SSO_DOMAIN_LOGIN_CONFIGURATION = {
  id: 'cccccccc-0000-4000-8000-cccccccccccc',
  allowedMfaMethods: ['otp'],
  allowedProviders: ['credentials', 'google'],
  allowIdentityLinking: true,
  domains: ['sso.example.com'],
  ssoProvider: 'SAML',
  ssoEnabled: true,
  ssoJitProvisioningEnabled: true,
  ssoBypassEnabled: true,
  ssoBypassEnabledRoles: ['ADMIN'],
  requireMfa: false,
  team: { id: TEAM_ID, name: 'Acme' },
};

function registerPayload(email: string): Parameters<typeof handleSignInOrRegistration>[0] {
  return {
    providerType: 'credentials',
    action: 'register',
    email,
    name: 'Test User',
    password: 'a-very-long-password',
    tosVersion: CURRENT_TOS_VERSION,
    teamInvite: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.blockedEmailDomain.findMany.mockResolvedValue([]);
  prismaMock.loginConfiguration.findFirst.mockResolvedValue(null);
  prismaMock.user.findFirst.mockResolvedValue(null);
  prismaMock.user.findMany.mockResolvedValue([]);
  prismaMock.$executeRaw.mockResolvedValue(0);
  prismaMock.$transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback(prismaMock));
});

describe('handleSignInOrRegistration - credentials register', () => {
  it('rejects a blocked domain before looking up existing accounts, so the response cannot reveal whether one exists', async () => {
    prismaMock.blockedEmailDomain.findMany.mockResolvedValue([{ domain: 'burner.example.com', blocked: true }]);

    await expect(handleSignInOrRegistration(registerPayload(BLOCKED_EMAIL))).rejects.toBeInstanceOf(EmailDomainNotAllowed);
    expect(prismaMock.user.findMany).not.toHaveBeenCalled();
  });

  it('allows a domain that is not blocked through to the existing-account check', async () => {
    prismaMock.user.findMany.mockResolvedValue([{ ...EXISTING_USER, email: ALLOWED_EMAIL }]);

    const result = await handleSignInOrRegistration(registerPayload(ALLOWED_EMAIL));

    expect(prismaMock.blockedEmailDomain.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.loginConfiguration.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ domains: { has: 'company.example.com' } }) }),
    );
    // The enumeration-safe branch: a placeholder user routed to email verification, not an error
    expect(result.isNewUser).toBe(false);
    expect(result.user.id).toBe(PLACEHOLDER_USER.id);
    expect(result.verificationRequired.email).toBe(true);
  });

  describe('email domain with SSO turned on', () => {
    beforeEach(() => {
      prismaMock.loginConfiguration.findFirst.mockResolvedValue(SSO_DOMAIN_LOGIN_CONFIGURATION);
    });

    it('rejects an address with no account, directing them to SSO', async () => {
      await expect(handleSignInOrRegistration(registerPayload(SSO_DOMAIN_EMAIL))).rejects.toBeInstanceOf(SsoRequired);
      expect(prismaMock.user.findMany).not.toHaveBeenCalled();
    });

    it('rejects an address that already has an account the same way, before looking it up', async () => {
      prismaMock.user.findMany.mockResolvedValue([{ ...EXISTING_USER, email: SSO_DOMAIN_EMAIL }]);

      await expect(handleSignInOrRegistration(registerPayload(SSO_DOMAIN_EMAIL))).rejects.toBeInstanceOf(SsoRequired);
      expect(prismaMock.user.findMany).not.toHaveBeenCalled();
    });

    it("leaves a pending invite to be judged by the inviting team's login configuration", async () => {
      // Invited as an ADMIN, a role this team lets bypass SSO
      prismaMock.teamMemberInvitation.findFirst.mockResolvedValue({
        id: 'invite-id',
        email: SSO_DOMAIN_EMAIL,
        role: 'ADMIN',
        createdById: 'inviter-id',
        team: { id: TEAM_ID, name: 'Acme', loginConfig: SSO_DOMAIN_LOGIN_CONFIGURATION },
      });
      prismaMock.user.findMany.mockResolvedValue([{ ...EXISTING_USER, email: SSO_DOMAIN_EMAIL }]);

      const result = await handleSignInOrRegistration({
        ...registerPayload(SSO_DOMAIN_EMAIL),
        teamInvite: { token: 'invite-token', teamId: TEAM_ID },
      });

      expect(result.user.id).toBe(PLACEHOLDER_USER.id);
    });

    it('rejects an address that already has an account the same way when the invite role cannot bypass SSO', async () => {
      // Invited as a MEMBER, a role this team does not let bypass SSO. A new address is refused, so an
      // existing one must be too rather than getting the placeholder, or the pair would reveal the account.
      prismaMock.teamMemberInvitation.findFirst.mockResolvedValue({
        id: 'invite-id',
        email: SSO_DOMAIN_EMAIL,
        role: 'MEMBER',
        createdById: 'inviter-id',
        team: { id: TEAM_ID, name: 'Acme', loginConfig: SSO_DOMAIN_LOGIN_CONFIGURATION },
      });
      prismaMock.user.findMany.mockResolvedValue([{ ...EXISTING_USER, email: SSO_DOMAIN_EMAIL }]);

      await expect(
        handleSignInOrRegistration({ ...registerPayload(SSO_DOMAIN_EMAIL), teamInvite: { token: 'invite-token', teamId: TEAM_ID } }),
      ).rejects.toBeInstanceOf(SsoRequired);
      expect(prismaMock.user.findMany).not.toHaveBeenCalled();
    });

    it('rejects a pending invite from a different team, which cannot hand out password accounts on this domain', async () => {
      prismaMock.teamMemberInvitation.findFirst.mockResolvedValue({
        id: 'invite-id',
        email: SSO_DOMAIN_EMAIL,
        role: 'MEMBER',
        createdById: 'inviter-id',
        team: {
          id: OTHER_TEAM_ID,
          name: 'Consultants',
          loginConfig: { ...SSO_DOMAIN_LOGIN_CONFIGURATION, domains: [], ssoProvider: 'NONE', ssoEnabled: false },
        },
      });

      await expect(
        handleSignInOrRegistration({ ...registerPayload(SSO_DOMAIN_EMAIL), teamInvite: { token: 'invite-token', teamId: OTHER_TEAM_ID } }),
      ).rejects.toBeInstanceOf(SsoRequired);
      expect(prismaMock.user.findMany).not.toHaveBeenCalled();
    });
  });
});

describe('handleSignInOrRegistration - address claimed by a concurrent sign-up', () => {
  const oauthPayload: Parameters<typeof handleSignInOrRegistration>[0] = {
    providerType: 'oauth',
    provider: 'google',
    providerUser: { id: 'google-sub-1', email: ALLOWED_EMAIL, emailVerified: true, username: ALLOWED_EMAIL, name: 'Test User' },
    teamInvite: null,
  };

  function expectAddressClaimedBeforeInsert() {
    const [lockStatement, ...lockValues] = prismaMock.$executeRaw.mock.calls[0];
    expect(lockStatement.join('')).toContain('pg_advisory_xact_lock');
    expect(lockValues).toEqual([`email:${ALLOWED_EMAIL}`]);
    const lookupUnderLockOrder = prismaMock.user.findFirst.mock.invocationCallOrder.at(-1) as number;
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(lookupUnderLockOrder);
    expect(lookupUnderLockOrder).toBeLessThan(prismaMock.user.create.mock.invocationCallOrder[0]);
  }

  beforeEach(() => {
    prismaMock.user.create.mockResolvedValue({ ...EXISTING_USER, email: ALLOWED_EMAIL });
    prismaMock.user.update.mockResolvedValue({});
  });

  it('gives a password sign-up the same response as any other registered address', async () => {
    prismaMock.user.findMany.mockResolvedValueOnce([{ ...EXISTING_USER, email: ALLOWED_EMAIL }]);
    const alreadyRegisteredResponse = await handleSignInOrRegistration(registerPayload(ALLOWED_EMAIL));

    // The first lookup finds nothing, the one made under the address lock does
    prismaMock.user.findFirst.mockResolvedValue({ id: EXISTING_USER.id });
    const concurrentResponse = await handleSignInOrRegistration(registerPayload(ALLOWED_EMAIL));

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(concurrentResponse).toEqual(alreadyRegisteredResponse);
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it('asks an OAuth sign-up to use the existing account', async () => {
    // Looked up by provider identity first, then by address under the lock
    prismaMock.user.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: EXISTING_USER.id });

    await expect(handleSignInOrRegistration(oauthPayload)).rejects.toBeInstanceOf(LoginWithExistingIdentity);
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it.each([
    { method: 'password', payload: registerPayload(ALLOWED_EMAIL) },
    { method: 'OAuth', payload: oauthPayload },
  ])('claims the address before creating the account of a $method sign-up', async ({ payload }) => {
    const result = await handleSignInOrRegistration(payload);

    expect(result.isNewUser).toBe(true);
    expect(prismaMock.user.create).toHaveBeenCalledTimes(1);
    expectAddressClaimedBeforeInsert();
  });
});

describe('handleSignInOrRegistration - OAuth sign-up on SSO domain', () => {
  function oauthSignUpPayload(
    email: string,
    teamInvite: { token: string; teamId: string } | null = null,
  ): Parameters<typeof handleSignInOrRegistration>[0] {
    return {
      providerType: 'oauth',
      provider: 'google',
      providerUser: {
        id: 'google-sub-1',
        email,
        emailVerified: true,
        username: email,
        name: 'Test User',
      },
      teamInvite,
    };
  }

  beforeEach(() => {
    prismaMock.loginConfiguration.findFirst.mockResolvedValue(SSO_DOMAIN_LOGIN_CONFIGURATION);
  });

  it('rejects a new OAuth user signing up on a domain that requires SSO', async () => {
    await expect(handleSignInOrRegistration(oauthSignUpPayload(SSO_DOMAIN_EMAIL))).rejects.toBeInstanceOf(SsoRequired);
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it('rejects a new OAuth user with a pending invite from a different team on an SSO domain', async () => {
    prismaMock.teamMemberInvitation.findFirst.mockResolvedValue({
      id: 'invite-id',
      email: SSO_DOMAIN_EMAIL,
      role: 'MEMBER',
      createdById: 'inviter-id',
      team: {
        id: OTHER_TEAM_ID,
        name: 'Consultants',
        loginConfig: { ...SSO_DOMAIN_LOGIN_CONFIGURATION, domains: [], ssoProvider: 'NONE', ssoEnabled: false },
      },
    });

    await expect(
      handleSignInOrRegistration(oauthSignUpPayload(SSO_DOMAIN_EMAIL, { token: 'invite-token', teamId: OTHER_TEAM_ID })),
    ).rejects.toBeInstanceOf(SsoRequired);
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it('allows a new OAuth user with a same-team invite whose role may bypass SSO', async () => {
    prismaMock.teamMemberInvitation.findFirst.mockResolvedValue({
      id: 'invite-id',
      email: SSO_DOMAIN_EMAIL,
      role: 'ADMIN',
      createdById: 'inviter-id',
      team: { id: TEAM_ID, name: 'Acme', loginConfig: SSO_DOMAIN_LOGIN_CONFIGURATION },
    });
    prismaMock.user.create.mockResolvedValue({ ...EXISTING_USER, email: SSO_DOMAIN_EMAIL });
    prismaMock.user.update.mockResolvedValue({});

    const result = await handleSignInOrRegistration(oauthSignUpPayload(SSO_DOMAIN_EMAIL, { token: 'invite-token', teamId: TEAM_ID }));

    expect(result.isNewUser).toBe(true);
    expect(prismaMock.user.create).toHaveBeenCalledTimes(1);
  });
});
