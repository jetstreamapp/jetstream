import { prisma } from '@jetstream/api-config';
import type { DbMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CURRENT_TOS_VERSION } from '../auth.constants';
import { handleSignInOrRegistration, PLACEHOLDER_USER } from '../auth.db.service';
import { EmailDomainNotAllowed, LoginWithExistingIdentity, SsoRequired } from '../auth.errors';
import { rawStatements } from './db-mock.utils';

/**
 * Locks in the blocked-domain and SSO-domain rejections on credentials registration and, more
 * importantly, that both run BEFORE the "email already in use" branch.
 *
 * That branch deliberately returns a placeholder verification flow instead of an error so it cannot
 * be used to enumerate accounts. Rejecting either kind of domain after it would surface an error only
 * for addresses with no account, turning the pair of responses into exactly the oracle that branch
 * exists to avoid.
 */

vi.mock('@jetstream/api-config', async () => ({
  ENV: {},
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
  DbCacheProvider: class {
    static cleanupExpired = vi.fn();
    consumeOnceAsync = vi.fn();
  },
}));

const prismaMock = prisma as unknown as DbMock;
const db = prismaMock.orm.public;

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
  db.BlockedEmailDomain.all.mockResolvedValue([]);
  db.LoginConfiguration.first.mockResolvedValue(null);
  db.User.first.mockResolvedValue(null);
  db.User.all.mockResolvedValue([]);
  prismaMock.query.mockResolvedValue([]);
  prismaMock.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback(prismaMock));
});

describe('handleSignInOrRegistration - credentials register', () => {
  it('rejects a blocked domain before looking up existing accounts, so the response cannot reveal whether one exists', async () => {
    db.BlockedEmailDomain.all.mockResolvedValue([{ domain: 'burner.example.com', blocked: true }]);

    await expect(handleSignInOrRegistration(registerPayload(BLOCKED_EMAIL))).rejects.toBeInstanceOf(EmailDomainNotAllowed);
    expect(db.User.all).not.toHaveBeenCalled();
  });

  it('allows a domain that is not blocked through to the existing-account check', async () => {
    db.User.all.mockResolvedValue([{ ...EXISTING_USER, email: ALLOWED_EMAIL }]);

    const result = await handleSignInOrRegistration(registerPayload(ALLOWED_EMAIL));

    expect(db.BlockedEmailDomain.all).toHaveBeenCalledTimes(1);
    const domainFilter = db.LoginConfiguration.where.mock.calls.at(-1)?.[0] as (config: unknown, helpers: unknown) => unknown;
    const rawFilter = vi.fn((_strings: TemplateStringsArray, ..._values: unknown[]) => ({ returns: vi.fn() }));
    domainFilter({ domains: 'domains-column' }, { fns: { raw: rawFilter } });
    expect(rawFilter.mock.calls[0].slice(1)).toEqual(['domains-column', 'company.example.com']);
    // The enumeration-safe branch: a placeholder user routed to email verification, not an error
    expect(result.isNewUser).toBe(false);
    expect(result.user.id).toBe(PLACEHOLDER_USER.id);
    expect(result.verificationRequired.email).toBe(true);
  });

  describe('email domain with SSO turned on', () => {
    beforeEach(() => {
      db.LoginConfiguration.first.mockResolvedValue(SSO_DOMAIN_LOGIN_CONFIGURATION);
    });

    it('rejects an address with no account, directing them to SSO', async () => {
      await expect(handleSignInOrRegistration(registerPayload(SSO_DOMAIN_EMAIL))).rejects.toBeInstanceOf(SsoRequired);
      expect(db.User.all).not.toHaveBeenCalled();
    });

    it('rejects an address that already has an account the same way, before looking it up', async () => {
      db.User.all.mockResolvedValue([{ ...EXISTING_USER, email: SSO_DOMAIN_EMAIL }]);

      await expect(handleSignInOrRegistration(registerPayload(SSO_DOMAIN_EMAIL))).rejects.toBeInstanceOf(SsoRequired);
      expect(db.User.all).not.toHaveBeenCalled();
    });

    it("leaves a pending invite to be judged by the inviting team's login configuration", async () => {
      // Invited as an ADMIN, a role this team lets bypass SSO
      db.TeamMemberInvitation.first.mockResolvedValue({
        id: 'invite-id',
        email: SSO_DOMAIN_EMAIL,
        role: 'ADMIN',
        createdById: 'inviter-id',
        team: { id: TEAM_ID, name: 'Acme', loginConfig: SSO_DOMAIN_LOGIN_CONFIGURATION },
      });
      db.User.all.mockResolvedValue([{ ...EXISTING_USER, email: SSO_DOMAIN_EMAIL }]);

      const result = await handleSignInOrRegistration({
        ...registerPayload(SSO_DOMAIN_EMAIL),
        teamInvite: { token: 'invite-token', teamId: TEAM_ID },
      });

      expect(result.user.id).toBe(PLACEHOLDER_USER.id);
    });

    it('rejects an address that already has an account the same way when the invite role cannot bypass SSO', async () => {
      // Invited as a MEMBER, a role this team does not let bypass SSO. A new address is refused, so an
      // existing one must be too rather than getting the placeholder, or the pair would reveal the account.
      db.TeamMemberInvitation.first.mockResolvedValue({
        id: 'invite-id',
        email: SSO_DOMAIN_EMAIL,
        role: 'MEMBER',
        createdById: 'inviter-id',
        team: { id: TEAM_ID, name: 'Acme', loginConfig: SSO_DOMAIN_LOGIN_CONFIGURATION },
      });
      db.User.all.mockResolvedValue([{ ...EXISTING_USER, email: SSO_DOMAIN_EMAIL }]);

      await expect(
        handleSignInOrRegistration({ ...registerPayload(SSO_DOMAIN_EMAIL), teamInvite: { token: 'invite-token', teamId: TEAM_ID } }),
      ).rejects.toBeInstanceOf(SsoRequired);
      expect(db.User.all).not.toHaveBeenCalled();
    });

    it('rejects a pending invite from a different team, which cannot hand out password accounts on this domain', async () => {
      db.TeamMemberInvitation.first.mockResolvedValue({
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
      expect(db.User.all).not.toHaveBeenCalled();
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
    const [lockStatement] = rawStatements(prismaMock);
    expect(lockStatement.sql).toContain('pg_advisory_xact_lock');
    expect(lockStatement.values).toEqual([`email:${ALLOWED_EMAIL}`]);
    const lookupUnderLockOrder = db.User.first.mock.invocationCallOrder.at(-1) as number;
    expect(lockStatement.order).toBeLessThan(lookupUnderLockOrder);
    expect(lookupUnderLockOrder).toBeLessThan(db.User.create.mock.invocationCallOrder[0]);
  }

  beforeEach(() => {
    db.User.create.mockResolvedValue({ ...EXISTING_USER, email: ALLOWED_EMAIL });
    db.User.updateFirst.mockResolvedValue({});
  });

  it('gives a password sign-up the same response as any other registered address', async () => {
    db.User.all.mockResolvedValueOnce([{ ...EXISTING_USER, email: ALLOWED_EMAIL }]);
    const alreadyRegisteredResponse = await handleSignInOrRegistration(registerPayload(ALLOWED_EMAIL));

    // The first lookup finds nothing, the one made under the address lock does
    db.User.first.mockResolvedValue({ id: EXISTING_USER.id });
    const concurrentResponse = await handleSignInOrRegistration(registerPayload(ALLOWED_EMAIL));

    expect(prismaMock.transaction).toHaveBeenCalledTimes(1);
    expect(concurrentResponse).toEqual(alreadyRegisteredResponse);
    expect(db.User.create).not.toHaveBeenCalled();
  });

  it('asks an OAuth sign-up to use the existing account', async () => {
    // Looked up by provider identity first, then by address under the lock
    db.User.first.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: EXISTING_USER.id });

    await expect(handleSignInOrRegistration(oauthPayload)).rejects.toBeInstanceOf(LoginWithExistingIdentity);
    expect(db.User.create).not.toHaveBeenCalled();
  });

  it.each([
    { method: 'password', payload: registerPayload(ALLOWED_EMAIL) },
    { method: 'OAuth', payload: oauthPayload },
  ])('claims the address before creating the account of a $method sign-up', async ({ payload }) => {
    const result = await handleSignInOrRegistration(payload);

    expect(result.isNewUser).toBe(true);
    expect(db.User.create).toHaveBeenCalledTimes(1);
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
    db.LoginConfiguration.first.mockResolvedValue(SSO_DOMAIN_LOGIN_CONFIGURATION);
  });

  it('rejects a new OAuth user signing up on a domain that requires SSO', async () => {
    await expect(handleSignInOrRegistration(oauthSignUpPayload(SSO_DOMAIN_EMAIL))).rejects.toBeInstanceOf(SsoRequired);
    expect(db.User.create).not.toHaveBeenCalled();
  });

  it('rejects a new OAuth user with a pending invite from a different team on an SSO domain', async () => {
    db.TeamMemberInvitation.first.mockResolvedValue({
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
    expect(db.User.create).not.toHaveBeenCalled();
  });

  it('allows a new OAuth user with a same-team invite whose role may bypass SSO', async () => {
    db.TeamMemberInvitation.first.mockResolvedValue({
      id: 'invite-id',
      email: SSO_DOMAIN_EMAIL,
      role: 'ADMIN',
      createdById: 'inviter-id',
      team: { id: TEAM_ID, name: 'Acme', loginConfig: SSO_DOMAIN_LOGIN_CONFIGURATION },
    });
    db.User.create.mockResolvedValue({ ...EXISTING_USER, email: SSO_DOMAIN_EMAIL });
    db.User.updateFirst.mockResolvedValue({});

    const result = await handleSignInOrRegistration(oauthSignUpPayload(SSO_DOMAIN_EMAIL, { token: 'invite-token', teamId: TEAM_ID }));

    expect(result.isNewUser).toBe(true);
    expect(db.User.create).toHaveBeenCalledTimes(1);
  });
});
