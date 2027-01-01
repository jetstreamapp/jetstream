/**
 * Regression coverage for SSO-aware login configuration guards:
 * - An empty allowedProviders list is only valid when SSO is active (SSO counts as a login provider).
 * - SSO cannot be disabled or have its configuration deleted when it is the only allowed login provider,
 *   otherwise the entire team would be locked out.
 * - Session revocation treats active SSO sessions ('saml'/'oidc') as valid even though those providers
 *   are never part of allowedProviders.
 */
import { clearLoginConfigurationCacheItem, lockTeamLoginConfiguration, notifySessionsRevoked } from '@jetstream/auth/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as teamDb from '../team.db';

const prismaMock = vi.hoisted(() => ({
  teamMember: { findUnique: vi.fn() },
  team: {
    findFirstOrThrow: vi.fn(),
  },
  loginConfiguration: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
  },
  authIdentity: {
    deleteMany: vi.fn(),
  },
  samlConfiguration: {
    delete: vi.fn(),
  },
  oidcConfiguration: {
    delete: vi.fn(),
  },
  domainVerification: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    delete: vi.fn(),
  },
  sessions: {
    findMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  webExtensionToken: {
    findMany: vi.fn(),
  },
  rememberedDevice: {
    deleteMany: vi.fn(),
  },
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: {},
  getExceptionLog: (error: unknown) => ({ error: error instanceof Error ? error.message : error }),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: prismaMock,
  DbCacheProvider: vi.fn().mockImplementation(function () {
    this.saveAsync = vi.fn().mockResolvedValue(null);
    this.getAsync = vi.fn().mockResolvedValue(null);
    this.removeAsync = vi.fn().mockResolvedValue(null);
    this.consumeOnceAsync = vi.fn().mockResolvedValue(true);
  }),
  rollbarServer: { error: vi.fn(), warn: vi.fn() },
}));

vi.mock('@jetstream/prisma', () => ({
  Prisma: { TransactionIsolationLevel: { ReadCommitted: 'ReadCommitted' }, PrismaClientKnownRequestError: class extends Error {} },
}));

vi.mock('@jetstream/auth/server', () => ({
  lockTeamLoginConfiguration: vi.fn(),
  clearLoginConfigurationCacheItem: vi.fn(),
  notifySessionsRevoked: vi.fn(),
  resolveSamlIdentifiers: vi.fn().mockReturnValue({
    callbackUrls: { oidc: '', oidcInitiateLogin: '', saml: '', samlInitiateLogin: '', samlMetadata: '', spEntityId: '' },
  }),
}));

const BASE_LOGIN_CONFIG_REQUEST = {
  requireMfa: false,
  ssoRequireMfa: false,
  allowedMfaMethods: ['otp', 'email'] as ('otp' | 'email')[],
  allowedProviders: [] as ('credentials' | 'google' | 'salesforce')[],
  allowIdentityLinking: true,
  autoAddToTeam: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.teamMember.findUnique.mockResolvedValue({ role: 'ADMIN' });
  prismaMock.$transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback(prismaMock));
});

describe('updateLoginConfiguration — empty allowedProviders guard', () => {
  function run(allowedProviders: ('credentials' | 'google' | 'salesforce')[]) {
    return teamDb.updateLoginConfiguration({
      teamId: 'team-id',
      runningUserId: 'admin-id',
      loginConfiguration: { ...BASE_LOGIN_CONFIG_REQUEST, allowedProviders },
    });
  }

  it('rejects an empty provider list when the team has no login configuration (no SSO possible)', async () => {
    prismaMock.loginConfiguration.findUnique.mockResolvedValueOnce(null);

    await expect(run([])).rejects.toThrow('At least one login provider must be selected when SSO is not enabled.');
    expect(prismaMock.loginConfiguration.upsert).not.toHaveBeenCalled();
  });

  it('rejects an empty provider list when SSO is configured but not enabled', async () => {
    prismaMock.loginConfiguration.findUnique.mockResolvedValueOnce({
      requireMfa: false,
      allowIdentityLinking: true,
      autoAddToTeam: false,
      allowedMfaMethods: ['otp', 'email'],
      allowedProviders: ['credentials'],
      ssoRequireMfa: false,
      ssoEnabled: false,
      ssoProvider: 'SAML',
    });

    await expect(run([])).rejects.toThrow('At least one login provider must be selected when SSO is not enabled.');
    expect(prismaMock.loginConfiguration.upsert).not.toHaveBeenCalled();
  });

  it('rejects a missing provider configuration even if SSO is marked enabled', async () => {
    prismaMock.loginConfiguration.findUnique.mockResolvedValueOnce({ ssoEnabled: true, ssoProvider: 'OIDC', oidcConfiguration: null });
    await expect(run([])).rejects.toThrow('At least one login provider');
    expect(lockTeamLoginConfiguration).toHaveBeenCalledWith(prismaMock, 'team-id');
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(prismaMock.loginConfiguration.findUnique);
    expect(clearLoginConfigurationCacheItem).not.toHaveBeenCalled();
  });

  it('allows an empty provider list when SSO is enabled', async () => {
    prismaMock.loginConfiguration.findUnique.mockResolvedValueOnce({
      requireMfa: false,
      allowIdentityLinking: true,
      autoAddToTeam: false,
      allowedMfaMethods: ['otp', 'email'],
      allowedProviders: ['credentials'],
      ssoRequireMfa: false,
      ssoEnabled: true,
      ssoProvider: 'SAML',
      samlConfiguration: { id: 'saml-id' },
    });
    prismaMock.loginConfiguration.upsert.mockResolvedValueOnce({ id: 'login-config-id' });
    // Halt execution after the update so the test does not need to mock the full team re-fetch
    prismaMock.team.findFirstOrThrow.mockRejectedValueOnce(new Error('stop-after-update'));

    await expect(run([])).rejects.toThrow('stop-after-update');
    expect(prismaMock.loginConfiguration.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ allowedProviders: [] }) }),
    );
  });

  it('creates the login configuration when the team has none', async () => {
    prismaMock.loginConfiguration.findUnique.mockResolvedValueOnce(null);
    prismaMock.loginConfiguration.upsert.mockResolvedValueOnce({ id: 'login-config-id' });
    prismaMock.team.findFirstOrThrow.mockRejectedValueOnce(new Error('stop-after-upsert'));

    await expect(run(['credentials'])).rejects.toThrow('stop-after-upsert');
    expect(prismaMock.loginConfiguration.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { teamId: 'team-id' },
        create: expect.objectContaining({ teamId: 'team-id', allowedProviders: ['credentials'], createdById: 'admin-id' }),
      }),
    );
  });
});

describe('updateSsoSettings — only-login-provider guard', () => {
  function mockLoginConfig(allowedProviders: string[], ssoEnabled = true) {
    prismaMock.loginConfiguration.findUnique.mockResolvedValueOnce({
      id: 'login-config-id',
      ssoProvider: 'SAML',
      ssoEnabled,
      ssoJitProvisioningEnabled: false,
      ssoBypassEnabled: true,
      ssoBypassEnabledRoles: ['ADMIN'],
      ssoRequireMfa: false,
      allowedProviders,
      samlConfiguration: { id: 'saml-config-id' },
      oidcConfiguration: null,
    });
  }

  function run(ssoEnabled: boolean) {
    return teamDb.updateSsoSettings('team-id', 'admin-id', {
      ssoEnabled,
      ssoJitProvisioningEnabled: false,
      ssoBypassEnabled: true,
      ssoBypassEnabledRoles: ['ADMIN'],
    });
  }

  it('rejects disabling SSO when it is the only allowed login provider', async () => {
    mockLoginConfig([]);

    await expect(run(false)).rejects.toThrow(
      'Cannot disable SSO because it is the only allowed login provider. Enable another login provider first.',
    );
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(prismaMock.loginConfiguration.findUnique);
    expect(prismaMock.loginConfiguration.update).not.toHaveBeenCalled();
  });

  it('allows disabling SSO when another login provider is allowed', async () => {
    mockLoginConfig(['credentials']);
    prismaMock.loginConfiguration.update.mockResolvedValueOnce({});
    // Halt execution after the update so the test does not need to mock getSsoConfiguration
    prismaMock.loginConfiguration.findUnique.mockRejectedValueOnce(new Error('stop-after-update'));

    await expect(run(false)).rejects.toThrow('stop-after-update');
    expect(prismaMock.loginConfiguration.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ ssoEnabled: false }) }),
    );
  });
});

describe('switching SSO providers', () => {
  it.each(['SAML', 'OIDC'])('writes the %s configuration and provider selection on the same locked client', async (provider) => {
    const create = vi.fn();
    const findUnique = vi.fn().mockResolvedValue({ id: 'login-config-id', samlConfiguration: null, oidcConfiguration: null });
    const update = vi.fn().mockRejectedValue(new Error('failed provider switch'));
    const tx = { ...prismaMock, loginConfiguration: { findUnique, update }, samlConfiguration: { create }, oidcConfiguration: { create } };
    prismaMock.$transaction.mockImplementationOnce(async (callback) => callback(tx));
    const save =
      provider === 'OIDC'
        ? teamDb.createOrUpdateOidcConfiguration('team-id', 'admin-id', { clientSecret: 'new-secret' } as never)
        : teamDb.createOrUpdateSamlConfiguration('team-id', 'admin-id', {} as never);
    await expect(save).rejects.toThrow('failed provider switch');
    expect(lockTeamLoginConfiguration).toHaveBeenCalledWith(tx, 'team-id');
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(findUnique);
    expect(create).toHaveBeenCalledBefore(update);
    expect(update).toHaveBeenCalledWith({ where: { id: 'login-config-id' }, data: { ssoProvider: provider, updatedById: 'admin-id' } });
    expect(clearLoginConfigurationCacheItem).not.toHaveBeenCalled();
  });

  it.each([
    { from: 'OIDC', to: 'SAML', ssoEnabled: true, isActiveSsoProviderChanged: true },
    { from: 'SAML', to: 'OIDC', ssoEnabled: true, isActiveSsoProviderChanged: true },
    { from: 'SAML', to: 'SAML', ssoEnabled: true, isActiveSsoProviderChanged: false },
    { from: 'OIDC', to: 'OIDC', ssoEnabled: true, isActiveSsoProviderChanged: false },
    { from: 'OIDC', to: 'SAML', ssoEnabled: false, isActiveSsoProviderChanged: false },
  ])(
    'reports isActiveSsoProviderChanged=$isActiveSsoProviderChanged from $from to $to with ssoEnabled=$ssoEnabled',
    async ({ from, to, ssoEnabled, isActiveSsoProviderChanged }) => {
      const write = vi.fn().mockResolvedValue({});
      const loginConfig = { id: 'login-config-id', ssoEnabled, ssoProvider: from, samlConfiguration: null, oidcConfiguration: null };
      const tx = {
        ...prismaMock,
        loginConfiguration: { findUnique: vi.fn().mockResolvedValue(loginConfig), update: write },
        samlConfiguration: { create: write },
        oidcConfiguration: { create: write },
      };
      prismaMock.$transaction.mockImplementationOnce(async (callback) => callback(tx));
      // The saved configuration that is read back for the response
      prismaMock.loginConfiguration.findUnique.mockResolvedValueOnce({
        id: 'cccccccc-0000-4000-8000-cccccccccccc',
        ssoProvider: to,
        ssoEnabled,
        ssoJitProvisioningEnabled: false,
        ssoBypassEnabled: true,
        ssoBypassEnabledRoles: ['ADMIN'],
      });
      const save =
        to === 'OIDC'
          ? teamDb.createOrUpdateOidcConfiguration('team-id', 'admin-id', { clientSecret: 'new-secret' } as never)
          : teamDb.createOrUpdateSamlConfiguration('team-id', 'admin-id', {} as never);

      await expect(save).resolves.toMatchObject({ isActiveSsoProviderChanged });
    },
  );

  it('rejects a stale OIDC edit if the client changed during discovery', async () => {
    prismaMock.loginConfiguration.findUnique.mockResolvedValueOnce({
      id: 'login-config-id',
      oidcConfiguration: { issuer: 'https://idp.example.com', clientId: 'new-client' },
    });
    await expect(
      teamDb.createOrUpdateOidcConfiguration('team-id', 'admin-id', {
        issuer: 'https://idp.example.com',
        clientId: 'old-client',
        clientSecret: null,
      } as never),
    ).rejects.toThrow('Client Secret is required');
    expect(prismaMock.loginConfiguration.update).not.toHaveBeenCalled();
  });
});

describe('deleteSamlConfiguration / deleteOidcConfiguration', () => {
  const SAML_CONFIG = { id: 'saml-config-id', idpEntityId: 'entity-id', idpCertificateExpiresAt: null };
  const OIDC_CONFIG = { id: 'oidc-config-id', issuer: 'https://example.com', clientId: 'client-id' };

  function mockLoginConfig({
    ssoProvider,
    ssoEnabled = true,
    allowedProviders = ['credentials'],
    samlConfiguration = SAML_CONFIG,
    oidcConfiguration = OIDC_CONFIG,
  }: {
    ssoProvider: 'NONE' | 'SAML' | 'OIDC';
    ssoEnabled?: boolean;
    allowedProviders?: string[];
    samlConfiguration?: typeof SAML_CONFIG | null;
    oidcConfiguration?: typeof OIDC_CONFIG | null;
  }) {
    prismaMock.loginConfiguration.findUnique.mockResolvedValueOnce({
      id: 'login-config-id',
      ssoEnabled,
      ssoProvider,
      allowedProviders,
      samlConfiguration,
      oidcConfiguration,
    });
  }

  it('rejects deleting the active SAML configuration when SSO is the only allowed login provider', async () => {
    mockLoginConfig({ ssoProvider: 'SAML', allowedProviders: [] });

    await expect(teamDb.deleteSamlConfiguration('team-id', 'admin-id')).rejects.toThrow(
      'Cannot delete the SSO configuration because SSO is the only allowed login provider.',
    );
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(prismaMock.loginConfiguration.findUnique);
    expect(prismaMock.authIdentity.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.samlConfiguration.delete).not.toHaveBeenCalled();
  });

  it('rejects deleting the active OIDC configuration when SSO is the only allowed login provider', async () => {
    mockLoginConfig({ ssoProvider: 'OIDC', allowedProviders: [] });

    await expect(teamDb.deleteOidcConfiguration('team-id', 'admin-id')).rejects.toThrow(
      'Cannot delete the SSO configuration because SSO is the only allowed login provider.',
    );
    expect(prismaMock.authIdentity.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.oidcConfiguration.delete).not.toHaveBeenCalled();
  });

  it('deletes the active SAML configuration, its identities, and resets the SSO provider inside a transaction', async () => {
    mockLoginConfig({ ssoProvider: 'SAML' });
    prismaMock.authIdentity.deleteMany.mockResolvedValueOnce({ count: 3 });
    prismaMock.samlConfiguration.delete.mockResolvedValueOnce({});
    prismaMock.loginConfiguration.update.mockResolvedValueOnce({});

    const result = await teamDb.deleteSamlConfiguration('team-id', 'admin-id');

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(prismaMock.loginConfiguration.findUnique);
    expect(result).toEqual({ deletedConfig: SAML_CONFIG, affectedIdentitiesCount: 3, isActiveSsoProviderChanged: true });
    expect(prismaMock.authIdentity.deleteMany).toHaveBeenCalledWith({ where: { samlConfigurationId: 'saml-config-id' } });
    expect(prismaMock.samlConfiguration.delete).toHaveBeenCalledWith({ where: { id: 'saml-config-id' } });
    expect(prismaMock.loginConfiguration.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ ssoProvider: 'NONE', ssoEnabled: false }) }),
    );
  });

  it('deletes the active OIDC configuration and scopes identity cleanup to that configuration', async () => {
    mockLoginConfig({ ssoProvider: 'OIDC' });
    prismaMock.authIdentity.deleteMany.mockResolvedValueOnce({ count: 2 });
    prismaMock.oidcConfiguration.delete.mockResolvedValueOnce({});
    prismaMock.loginConfiguration.update.mockResolvedValueOnce({});

    const result = await teamDb.deleteOidcConfiguration('team-id', 'admin-id');

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(prismaMock.loginConfiguration.findUnique);
    expect(result).toEqual({ deletedConfig: OIDC_CONFIG, affectedIdentitiesCount: 2, isActiveSsoProviderChanged: true });
    expect(prismaMock.authIdentity.deleteMany).toHaveBeenCalledWith({ where: { oidcConfigurationId: 'oidc-config-id' } });
    expect(prismaMock.oidcConfiguration.delete).toHaveBeenCalledWith({ where: { id: 'oidc-config-id' } });
    expect(prismaMock.loginConfiguration.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ ssoProvider: 'NONE', ssoEnabled: false }) }),
    );
  });

  it('deletes an inactive SAML configuration without changing the active OIDC provider', async () => {
    // allowedProviders is empty, but SAML is not the active provider so the lockout guard does not apply
    mockLoginConfig({ ssoProvider: 'OIDC', allowedProviders: [] });
    prismaMock.authIdentity.deleteMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.samlConfiguration.delete.mockResolvedValueOnce({});

    const result = await teamDb.deleteSamlConfiguration('team-id', 'admin-id');

    expect(result.affectedIdentitiesCount).toBe(0);
    expect(result.isActiveSsoProviderChanged).toBe(false);
    expect(prismaMock.authIdentity.deleteMany).toHaveBeenCalledWith({ where: { samlConfigurationId: 'saml-config-id' } });
    expect(prismaMock.samlConfiguration.delete).toHaveBeenCalledWith({ where: { id: 'saml-config-id' } });
    expect(prismaMock.loginConfiguration.update).not.toHaveBeenCalled();
  });

  it('deletes an inactive OIDC configuration without changing the active SAML provider', async () => {
    mockLoginConfig({ ssoProvider: 'SAML' });
    prismaMock.authIdentity.deleteMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.oidcConfiguration.delete.mockResolvedValueOnce({});

    await teamDb.deleteOidcConfiguration('team-id', 'admin-id');

    expect(prismaMock.oidcConfiguration.delete).toHaveBeenCalledWith({ where: { id: 'oidc-config-id' } });
    expect(prismaMock.loginConfiguration.update).not.toHaveBeenCalled();
  });

  it('throws when there is no SAML configuration to delete and leaves the login configuration untouched', async () => {
    mockLoginConfig({ ssoProvider: 'NONE', ssoEnabled: false, samlConfiguration: null });

    await expect(teamDb.deleteSamlConfiguration('team-id', 'admin-id')).rejects.toThrow('SAML configuration not found');
    expect(prismaMock.authIdentity.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.samlConfiguration.delete).not.toHaveBeenCalled();
    expect(prismaMock.loginConfiguration.update).not.toHaveBeenCalled();
  });

  it('throws when there is no OIDC configuration to delete and leaves the login configuration untouched', async () => {
    mockLoginConfig({ ssoProvider: 'NONE', ssoEnabled: false, oidcConfiguration: null });

    await expect(teamDb.deleteOidcConfiguration('team-id', 'admin-id')).rejects.toThrow('OIDC configuration not found');
    expect(prismaMock.authIdentity.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.oidcConfiguration.delete).not.toHaveBeenCalled();
    expect(prismaMock.loginConfiguration.update).not.toHaveBeenCalled();
  });
});

describe('revokeSessionThatViolateLoginConfiguration — SSO, external token, and MFA handling', () => {
  function mockTeam({
    allowedProviders,
    ssoEnabled,
    ssoProvider,
    ssoBypassEnabled = false,
    ssoBypassEnabledRoles = [],
    requireMfa = false,
    ssoRequireMfa = false,
    allowedMfaMethods = ['otp', 'email'],
    members,
  }: {
    allowedProviders: string[];
    ssoEnabled: boolean;
    ssoProvider: 'NONE' | 'SAML' | 'OIDC';
    ssoBypassEnabled?: boolean;
    ssoBypassEnabledRoles?: string[];
    requireMfa?: boolean;
    ssoRequireMfa?: boolean;
    allowedMfaMethods?: string[];
    members?: Array<{
      userId: string;
      role: string;
      user: { authFactors: Array<{ type: string; enabled: boolean }>; identities: Array<{ provider: string }> };
    }>;
  }) {
    prismaMock.team.findFirstOrThrow.mockResolvedValueOnce({
      loginConfig: {
        allowedMfaMethods,
        allowedProviders,
        requireMfa,
        ssoRequireMfa,
        ssoEnabled,
        ssoProvider,
        ssoBypassEnabled,
        ssoBypassEnabledRoles,
      },
      members: members ?? [
        { userId: 'sso-user', role: 'MEMBER', user: { authFactors: [], identities: [] } },
        { userId: 'credentials-user', role: 'MEMBER', user: { authFactors: [], identities: [] } },
      ],
    });
  }

  function mockSessions(
    tokens: Array<{ id: string; userId: string; deviceId: string; provider: string | null; emailMfaVerified?: boolean }> = [],
    sessions: Array<{ sid: string; userId: string; sess: { provider: string; emailMfaVerified?: boolean } }> = [
      { sid: 'saml-session', userId: 'sso-user', sess: { provider: 'saml' } },
      { sid: 'oidc-session', userId: 'sso-user', sess: { provider: 'oidc' } },
      { sid: 'credentials-session', userId: 'credentials-user', sess: { provider: 'credentials' } },
    ],
  ) {
    prismaMock.sessions.findMany.mockResolvedValueOnce(sessions);
    prismaMock.sessions.deleteMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.webExtensionToken.findMany.mockResolvedValueOnce(tokens.map((token) => ({ ...token, tokenHash: token.id + '-hash' })));
    prismaMock.rememberedDevice.deleteMany.mockResolvedValueOnce({ count: 0 });
  }

  it('keeps sessions for the active SSO provider when allowedProviders is empty', async () => {
    mockTeam({ allowedProviders: [], ssoEnabled: true, ssoProvider: 'SAML' });
    mockSessions();

    const revokedCount = await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' });

    // Only the saml session survives - oidc is not the configured provider and credentials is not allowed
    expect(revokedCount).toBe(2);
    expect(prismaMock.sessions.deleteMany).toHaveBeenCalledWith({
      where: { sid: { in: expect.arrayContaining(['oidc-session', 'credentials-session']) } },
    });
  });

  it.each([
    { input: { userIds: ['sso-user'], skipUserIds: ['admin-id'] }, where: { in: ['sso-user'], notIn: ['admin-id'] } },
    // An undefined `in` is ignored by Prisma, so every member is checked
    { input: {}, where: { in: undefined, notIn: [] } },
  ])('checks the members selected by $input', async ({ input, where }) => {
    mockTeam({ allowedProviders: [], ssoEnabled: true, ssoProvider: 'SAML' });
    mockSessions();

    await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id', ...input });

    const [{ select }] = prismaMock.team.findFirstOrThrow.mock.calls[0];
    expect(select.members.where).toEqual({ userId: where });
  });

  it('keeps only the excepted session and still checks the other sessions and device tokens of the same user', async () => {
    mockTeam({
      allowedProviders: ['google'],
      ssoEnabled: false,
      ssoProvider: 'NONE',
      members: [{ userId: 'user-1', role: 'MEMBER', user: { authFactors: [], identities: [] } }],
    });
    mockSessions(
      [{ id: 'token', userId: 'user-1', deviceId: 'device', provider: 'credentials' }],
      [
        { sid: 'current', userId: 'user-1', sess: { provider: 'credentials' } },
        { sid: 'other', userId: 'user-1', sess: { provider: 'credentials' } },
        { sid: 'other-allowed', userId: 'user-1', sess: { provider: 'google' } },
      ],
    );
    prismaMock.$queryRaw.mockResolvedValueOnce([{ userId: 'user-1', deviceId: 'device' }]);

    const revokedCount = await teamDb.revokeSessionThatViolateLoginConfiguration({
      teamId: 'team-id',
      userIds: ['user-1'],
      exceptSessionId: 'current',
    });

    expect(revokedCount).toBe(2);
    expect(prismaMock.sessions.deleteMany).toHaveBeenCalledWith({ where: { sid: { in: ['other'] } } });
    expect(notifySessionsRevoked).toHaveBeenCalledTimes(2);
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'session', sessionId: 'other' });
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'device', userId: 'user-1', deviceId: 'device' });
  });

  it('revokes SSO sessions when SSO is not enabled', async () => {
    mockTeam({ allowedProviders: ['credentials'], ssoEnabled: false, ssoProvider: 'SAML' });
    mockSessions();

    const revokedCount = await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' });

    expect(revokedCount).toBe(2);
    expect(prismaMock.sessions.deleteMany).toHaveBeenCalledWith({
      where: { sid: { in: expect.arrayContaining(['saml-session', 'oidc-session']) } },
    });
  });

  it('keeps both SSO and allowed provider sessions for bypass-eligible roles', async () => {
    mockTeam({
      allowedProviders: ['credentials'],
      ssoEnabled: true,
      ssoProvider: 'SAML',
      ssoBypassEnabled: true,
      ssoBypassEnabledRoles: ['ADMIN'],
      members: [
        { userId: 'sso-user', role: 'MEMBER', user: { authFactors: [], identities: [] } },
        { userId: 'credentials-user', role: 'ADMIN', user: { authFactors: [], identities: [] } },
      ],
    });
    mockSessions();

    const revokedCount = await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' });

    expect(revokedCount).toBe(1);
    expect(prismaMock.sessions.deleteMany).toHaveBeenCalledWith({
      where: { sid: { in: ['oidc-session'] } },
    });
  });

  it('revokes non-SSO browser sessions and external tokens for non-bypass roles even when credentials is allowed', async () => {
    mockTeam({
      allowedProviders: ['credentials'],
      ssoEnabled: true,
      ssoProvider: 'SAML',
      ssoBypassEnabled: true,
      ssoBypassEnabledRoles: ['ADMIN'],
      members: [
        { userId: 'member-1', role: 'MEMBER', user: { authFactors: [], identities: [] } },
        { userId: 'admin-1', role: 'ADMIN', user: { authFactors: [], identities: [] } },
      ],
    });
    mockSessions(
      [
        { id: 'tok-member-creds', userId: 'member-1', deviceId: 'dev-1', provider: 'credentials' },
        { id: 'tok-member-saml', userId: 'member-1', deviceId: 'dev-2', provider: 'saml' },
        { id: 'tok-admin-creds', userId: 'admin-1', deviceId: 'dev-3', provider: 'credentials' },
        { id: 'tok-admin-null', userId: 'admin-1', deviceId: 'dev-4', provider: null },
      ],
      [
        { sid: 'member-creds-sid', userId: 'member-1', sess: { provider: 'credentials' } },
        { sid: 'admin-creds-sid', userId: 'admin-1', sess: { provider: 'credentials' } },
      ],
    );

    prismaMock.$queryRaw.mockResolvedValueOnce([
      { userId: 'member-1', deviceId: 'dev-1' },
      { userId: 'admin-1', deviceId: 'dev-4' },
    ]);
    const revokedCount = await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' });

    expect(revokedCount).toBe(3);
    expect(prismaMock.sessions.deleteMany).toHaveBeenCalledWith({
      where: { sid: { in: ['member-creds-sid'] } },
    });
    expect(prismaMock.$queryRaw).toHaveBeenCalledWith(
      expect.anything(),
      ['tok-member-creds', 'tok-admin-null'],
      ['tok-member-creds-hash', 'tok-admin-null-hash'],
    );
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'device', userId: 'member-1', deviceId: 'dev-1' });
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'device', userId: 'admin-1', deviceId: 'dev-4' });
  });

  it('does not count or disconnect a device whose token was replaced before deletion', async () => {
    mockTeam({ allowedProviders: ['credentials'], ssoEnabled: false, ssoProvider: 'NONE' });
    mockSessions([{ id: 'old', userId: 'credentials-user', deviceId: 'device', provider: 'google' }], []);
    prismaMock.$queryRaw.mockResolvedValueOnce([]);
    expect(await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' })).toBe(0);
    expect(prismaMock.$queryRaw).toHaveBeenCalledWith(expect.anything(), ['old'], ['old-hash']);
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });

  it('keeps verified mandatory email MFA sessions and tokens without a saved factor', async () => {
    mockTeam({ allowedProviders: [], ssoEnabled: true, ssoProvider: 'SAML', ssoRequireMfa: true });
    mockSessions(
      [{ id: 'token', userId: 'sso-user', deviceId: 'device', provider: 'SAML', emailMfaVerified: true }],
      [
        { sid: 'verified', userId: 'sso-user', sess: { provider: 'saml', emailMfaVerified: true } },
        { sid: 'old', userId: 'sso-user', sess: { provider: 'saml' } },
      ],
    );
    expect(await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' })).toBe(1);
    expect(prismaMock.sessions.deleteMany).toHaveBeenCalledWith({ where: { sid: { in: ['old'] } } });
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it('signs SSO logins out when SSO starts requiring MFA, unless they confirmed an emailed code', async () => {
    const enrolledUser = { authFactors: [{ type: '2fa-otp', enabled: true }], identities: [] };
    mockTeam({
      allowedProviders: ['credentials'],
      ssoEnabled: true,
      ssoProvider: 'SAML',
      ssoBypassEnabled: true,
      ssoBypassEnabledRoles: ['ADMIN'],
      requireMfa: true,
      ssoRequireMfa: true,
      members: [{ userId: 'enrolled-user', role: 'ADMIN', user: enrolledUser }],
    });
    mockSessions(
      [
        { id: 'sso-token', userId: 'enrolled-user', deviceId: 'device-1', provider: 'saml' },
        { id: 'verified-token', userId: 'enrolled-user', deviceId: 'device-2', provider: 'saml', emailMfaVerified: true },
        { id: 'password-token', userId: 'enrolled-user', deviceId: 'device-3', provider: 'credentials' },
      ],
      [
        { sid: 'sso-session', userId: 'enrolled-user', sess: { provider: 'saml' } },
        { sid: 'verified-session', userId: 'enrolled-user', sess: { provider: 'saml', emailMfaVerified: true } },
        // A password login is always asked for the enrolled factor
        { sid: 'password-session', userId: 'enrolled-user', sess: { provider: 'credentials' } },
      ],
    );

    prismaMock.$queryRaw.mockResolvedValueOnce([{ userId: 'enrolled-user', deviceId: 'device-1' }]);

    await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id', isSsoMfaNewlyRequired: true });

    expect(prismaMock.sessions.deleteMany).toHaveBeenCalledWith({ where: { sid: { in: ['sso-session'] } } });
    expect(prismaMock.$queryRaw).toHaveBeenCalledWith(expect.anything(), ['sso-token'], ['sso-token-hash']);
  });

  it('keeps SSO logins of members with a factor when the MFA requirement was already on', async () => {
    mockTeam({
      allowedProviders: [],
      ssoEnabled: true,
      ssoProvider: 'SAML',
      ssoRequireMfa: true,
      members: [{ userId: 'enrolled-user', role: 'MEMBER', user: { authFactors: [{ type: '2fa-otp', enabled: true }], identities: [] } }],
    });
    mockSessions([], [{ sid: 'sso-session', userId: 'enrolled-user', sess: { provider: 'saml' } }]);

    expect(await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' })).toBe(0);
  });

  it('revokes external tokens and clears rememberedDevice rows when requireMfa is unsatisfied', async () => {
    mockTeam({
      allowedProviders: ['credentials'],
      ssoEnabled: true,
      ssoProvider: 'SAML',
      ssoBypassEnabled: true,
      ssoBypassEnabledRoles: ['ADMIN', 'MEMBER'],
      requireMfa: true,
      ssoRequireMfa: false,
      allowedMfaMethods: ['otp'],
      members: [
        { userId: 'no-mfa-user', role: 'MEMBER', user: { authFactors: [{ type: '2fa-email', enabled: true }], identities: [] } },
        { userId: 'otp-user', role: 'MEMBER', user: { authFactors: [{ type: '2fa-otp', enabled: true }], identities: [] } },
      ],
    });
    mockSessions(
      [
        { id: 'tok-no-mfa-creds', userId: 'no-mfa-user', deviceId: 'dev-1', provider: 'credentials' },
        { id: 'tok-no-mfa-saml', userId: 'no-mfa-user', deviceId: 'dev-2', provider: 'saml' },
        { id: 'tok-otp-creds', userId: 'otp-user', deviceId: 'dev-3', provider: 'credentials' },
      ],
      [],
    );

    prismaMock.$queryRaw.mockResolvedValueOnce([{ userId: 'no-mfa-user', deviceId: 'dev-1' }]);
    const revokedCount = await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' });

    expect(revokedCount).toBe(1);
    expect(prismaMock.$queryRaw).toHaveBeenCalledWith(expect.anything(), ['tok-no-mfa-creds'], ['tok-no-mfa-creds-hash']);
    expect(prismaMock.rememberedDevice.deleteMany).toHaveBeenCalledWith({
      where: { userId: { in: ['no-mfa-user'] } },
    });
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'device', userId: 'no-mfa-user', deviceId: 'dev-1' });
  });
});

describe('deleteDomainVerification — last verified domain guard', () => {
  const ALL_ROLES = ['ADMIN', 'BILLING', 'MEMBER'];
  const SSO_REQUIRED_FOR_MEMBERS = {
    ssoEnabled: true,
    ssoProvider: 'SAML',
    ssoBypassEnabled: true,
    ssoBypassEnabledRoles: ['ADMIN'],
    allowedProviders: ['credentials'],
  };

  function deleteDomain({
    status = 'VERIFIED',
    remainingDomains = [],
    loginConfig = {},
  }: {
    status?: string;
    remainingDomains?: string[];
    loginConfig?: Partial<typeof SSO_REQUIRED_FOR_MEMBERS>;
  }) {
    prismaMock.domainVerification.findUnique.mockResolvedValue({
      id: 'cccccccc-0000-4000-8000-cccccccccccc',
      teamId: 'dddddddd-0000-4000-8000-dddddddddddd',
      domain: 'example.com',
      status,
      verificationCode: 'jetstream-verification=code',
      verifiedAt: null,
      expiresAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    prismaMock.domainVerification.findMany.mockResolvedValue(remainingDomains.map((domain) => ({ domain })));
    prismaMock.loginConfiguration.findUnique.mockResolvedValue({ ...SSO_REQUIRED_FOR_MEMBERS, ...loginConfig });
    return teamDb.deleteDomainVerification('team-id', 'domain-id', 'admin-id');
  }

  it.each([
    { scenario: 'some roles have to use SSO', loginConfig: {} },
    { scenario: 'SSO is the only login method', loginConfig: { allowedProviders: [], ssoBypassEnabledRoles: ALL_ROLES } },
  ])('refuses to delete it when $scenario', async ({ loginConfig }) => {
    await expect(deleteDomain({ loginConfig })).rejects.toThrow('Cannot delete the last verified domain');
    expect(prismaMock.loginConfiguration.update).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: 'another verified domain remains', options: { remainingDomains: ['example.org'] } },
    { scenario: 'the domain was never verified', options: { status: 'PENDING' } },
    { scenario: 'SSO is turned off', options: { loginConfig: { ssoEnabled: false } } },
    { scenario: 'every role can sign in another way', options: { loginConfig: { ssoBypassEnabledRoles: ALL_ROLES } } },
  ])('deletes the domain when $scenario', async ({ options }) => {
    await expect(deleteDomain(options)).resolves.toMatchObject({ domain: 'example.com' });
    expect(prismaMock.loginConfiguration.update).toHaveBeenCalledWith({
      where: { teamId: 'team-id' },
      data: { domains: options.remainingDomains ?? [] },
    });
  });
});
