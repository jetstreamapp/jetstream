/**
 * Regression coverage for SSO-aware login configuration guards:
 * - An empty allowedProviders list is only valid when SSO is active (SSO counts as a login provider).
 * - SSO cannot be disabled or have its configuration deleted when it is the only allowed login provider,
 *   otherwise the entire team would be locked out.
 * - Session revocation treats active SSO sessions ('saml'/'oidc') as valid even though those providers
 *   are never part of allowedProviders.
 */
import { prisma } from '@jetstream/api-config';
import { clearLoginConfigurationCacheItem, lockTeamLoginConfiguration, notifySessionsRevoked } from '@jetstream/auth/server';
import { createDbMock, DbMock, ModelMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as teamDb from '../team.db';

vi.mock('@jetstream/api-config', async () => ({
  prisma: (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
  ENV: {},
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

vi.mock('@jetstream/auth/server', () => ({
  lockTeamLoginConfiguration: vi.fn(),
  clearLoginConfigurationCacheItem: vi.fn(),
  notifySessionsRevoked: vi.fn(),
  resolveSamlIdentifiers: vi
    .fn()
    .mockReturnValue({ callbackUrls: { oidc: '', oidcInitiateLogin: '', saml: '', samlMetadata: '', spEntityId: '' } }),
}));

const BASE_LOGIN_CONFIG_REQUEST = {
  requireMfa: false,
  ssoRequireMfa: false,
  allowedMfaMethods: ['otp', 'email'] as ('otp' | 'email')[],
  allowedProviders: [] as ('credentials' | 'google' | 'salesforce')[],
  allowIdentityLinking: true,
  autoAddToTeam: false,
};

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
      get: (_target, method: string) => (first: any, second: any) => {
        if (method === 'select') {
          query.select.push(first, second);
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

/** A client on which the running user is an admin of the team */
function prepareDbMock(client: DbMock) {
  const { Team, TeamMember, TeamMemberInvitation, TeamAccessProfile } = client.orm.public;
  // createDbMock has no `fragment`
  [Team, TeamMember, TeamMemberInvitation, TeamAccessProfile].forEach((model) => Object.assign(model, { fragment: vi.fn() }));
  TeamMember.first.mockResolvedValue({ role: 'ADMIN' });
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(db, prepareDbMock(createDbMock()));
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
    db.orm.public.LoginConfiguration.first.mockResolvedValueOnce(null);

    await expect(run([])).rejects.toThrow('At least one login provider must be selected when SSO is not enabled.');
    expect(db.orm.public.LoginConfiguration.createAll).not.toHaveBeenCalled();
  });

  it('rejects an empty provider list when SSO is configured but not enabled', async () => {
    db.orm.public.LoginConfiguration.first.mockResolvedValueOnce({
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
    expect(db.orm.public.LoginConfiguration.createAll).not.toHaveBeenCalled();
  });

  it('rejects a missing provider configuration even if SSO is marked enabled', async () => {
    db.orm.public.LoginConfiguration.first.mockResolvedValueOnce({ ssoEnabled: true, ssoProvider: 'OIDC', oidcConfiguration: null });
    await expect(run([])).rejects.toThrow('At least one login provider');
    expect(lockTeamLoginConfiguration).toHaveBeenCalledWith(db, 'team-id');
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(db.orm.public.LoginConfiguration.first);
    expect(clearLoginConfigurationCacheItem).not.toHaveBeenCalled();
  });

  it('allows an empty provider list when SSO is enabled', async () => {
    db.orm.public.LoginConfiguration.first.mockResolvedValueOnce({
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
    // The team already has a login configuration, so the insert is skipped
    db.orm.public.LoginConfiguration.createAll.mockResolvedValueOnce([]);
    db.orm.public.LoginConfiguration.updateFirst.mockResolvedValueOnce({ id: 'login-config-id' });
    // Halt execution after the update so the test does not need to mock the full team re-fetch
    db.orm.public.Team.firstOrThrow.mockRejectedValueOnce(new Error('stop-after-update'));

    await expect(run([])).rejects.toThrow('stop-after-update');
    expect(db.orm.public.LoginConfiguration.updateFirst).toHaveBeenCalledWith(expect.objectContaining({ allowedProviders: [] }));
  });

  it('creates the login configuration when the team has none', async () => {
    db.orm.public.LoginConfiguration.first.mockResolvedValueOnce(null);
    db.orm.public.LoginConfiguration.createAll.mockResolvedValueOnce([{ id: 'login-config-id' }]);
    db.orm.public.Team.firstOrThrow.mockRejectedValueOnce(new Error('stop-after-upsert'));

    await expect(run(['credentials'])).rejects.toThrow('stop-after-upsert');
    expect(db.orm.public.LoginConfiguration.createAll).toHaveBeenCalledWith(
      [expect.objectContaining({ teamId: 'team-id', allowedProviders: ['credentials'], createdById: 'admin-id' })],
      { onConflict: 'skip', conflictOn: ['teamId'] },
    );
    expect(db.orm.public.LoginConfiguration.updateFirst).not.toHaveBeenCalled();
  });
});

describe('updateSsoSettings — only-login-provider guard', () => {
  function mockLoginConfig(allowedProviders: string[], ssoEnabled = true) {
    db.orm.public.LoginConfiguration.first.mockResolvedValueOnce({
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
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(db.orm.public.LoginConfiguration.first);
    expect(db.orm.public.LoginConfiguration.updateFirst).not.toHaveBeenCalled();
  });

  it('allows disabling SSO when another login provider is allowed', async () => {
    mockLoginConfig(['credentials']);
    db.orm.public.LoginConfiguration.updateFirst.mockResolvedValueOnce({ id: 'login-config-id' });
    // Halt execution after the update so the test does not need to mock getSsoConfiguration
    db.orm.public.LoginConfiguration.first.mockRejectedValueOnce(new Error('stop-after-update'));

    await expect(run(false)).rejects.toThrow('stop-after-update');
    expect(db.orm.public.LoginConfiguration.updateFirst).toHaveBeenCalledWith(expect.objectContaining({ ssoEnabled: false }));
  });
});

describe('switching SSO providers', () => {
  it.each(['SAML', 'OIDC'])('writes the %s configuration and provider selection on the same locked client', async (provider) => {
    const tx = prepareDbMock(createDbMock());
    const { LoginConfiguration, SamlConfiguration, OidcConfiguration } = tx.orm.public;
    const configurationCreate = provider === 'OIDC' ? OidcConfiguration.create : SamlConfiguration.create;
    LoginConfiguration.first.mockResolvedValue({ id: 'login-config-id', samlConfiguration: null, oidcConfiguration: null });
    LoginConfiguration.updateFirst.mockRejectedValue(new Error('failed provider switch'));
    db.transaction.mockImplementationOnce(async (callback) => callback(tx));
    const save =
      provider === 'OIDC'
        ? teamDb.createOrUpdateOidcConfiguration('team-id', 'admin-id', { clientSecret: 'new-secret' } as never)
        : teamDb.createOrUpdateSamlConfiguration('team-id', 'admin-id', {} as never);
    await expect(save).rejects.toThrow('failed provider switch');
    expect(lockTeamLoginConfiguration).toHaveBeenCalledWith(tx, 'team-id');
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(LoginConfiguration.first);
    expect(configurationCreate).toHaveBeenCalledBefore(LoginConfiguration.updateFirst);
    expect(LoginConfiguration.updateFirst).toHaveBeenCalledWith({ ssoProvider: provider, updatedById: 'admin-id' });
    expect(filtersOf(LoginConfiguration).at(-1)).toEqual({ id: 'login-config-id' });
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
      const loginConfig = { id: 'login-config-id', ssoEnabled, ssoProvider: from, samlConfiguration: null, oidcConfiguration: null };
      const tx = prepareDbMock(createDbMock());
      tx.orm.public.LoginConfiguration.first.mockResolvedValue(loginConfig);
      tx.orm.public.LoginConfiguration.updateFirst.mockResolvedValue({ id: 'login-config-id' });
      db.transaction.mockImplementationOnce(async (callback) => callback(tx));
      // The saved configuration that is read back for the response
      db.orm.public.LoginConfiguration.first.mockResolvedValueOnce({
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
    db.orm.public.LoginConfiguration.first.mockResolvedValueOnce({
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
    expect(db.orm.public.LoginConfiguration.updateFirst).not.toHaveBeenCalled();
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
    db.orm.public.LoginConfiguration.first.mockResolvedValueOnce({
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
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(db.orm.public.LoginConfiguration.first);
    expect(db.orm.public.AuthIdentity.deleteAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.SamlConfiguration.deleteFirst).not.toHaveBeenCalled();
  });

  it('rejects deleting the active OIDC configuration when SSO is the only allowed login provider', async () => {
    mockLoginConfig({ ssoProvider: 'OIDC', allowedProviders: [] });

    await expect(teamDb.deleteOidcConfiguration('team-id', 'admin-id')).rejects.toThrow(
      'Cannot delete the SSO configuration because SSO is the only allowed login provider.',
    );
    expect(db.orm.public.AuthIdentity.deleteAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.OidcConfiguration.deleteFirst).not.toHaveBeenCalled();
  });

  it('deletes the active SAML configuration, its identities, and resets the SSO provider inside a transaction', async () => {
    mockLoginConfig({ ssoProvider: 'SAML' });
    db.orm.public.AuthIdentity.deleteAndCount.mockResolvedValueOnce(3);
    db.orm.public.SamlConfiguration.deleteFirst.mockResolvedValueOnce({ id: 'saml-config-id' });
    db.orm.public.LoginConfiguration.updateFirst.mockResolvedValueOnce({ id: 'login-config-id' });

    const result = await teamDb.deleteSamlConfiguration('team-id', 'admin-id');

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(db.orm.public.LoginConfiguration.first);
    expect(result).toEqual({ deletedConfig: SAML_CONFIG, affectedIdentitiesCount: 3, isActiveSsoProviderChanged: true });
    expect(filtersOf(db.orm.public.AuthIdentity)).toContainEqual({ samlConfigurationId: 'saml-config-id' });
    expect(filtersOf(db.orm.public.SamlConfiguration)).toContainEqual({ id: 'saml-config-id' });
    expect(db.orm.public.SamlConfiguration.deleteFirst).toHaveBeenCalledTimes(1);
    expect(db.orm.public.LoginConfiguration.updateFirst).toHaveBeenCalledWith(
      expect.objectContaining({ ssoProvider: 'NONE', ssoEnabled: false }),
    );
  });

  it('deletes the active OIDC configuration and scopes identity cleanup to that configuration', async () => {
    mockLoginConfig({ ssoProvider: 'OIDC' });
    db.orm.public.AuthIdentity.deleteAndCount.mockResolvedValueOnce(2);
    db.orm.public.OidcConfiguration.deleteFirst.mockResolvedValueOnce({ id: 'oidc-config-id' });
    db.orm.public.LoginConfiguration.updateFirst.mockResolvedValueOnce({ id: 'login-config-id' });

    const result = await teamDb.deleteOidcConfiguration('team-id', 'admin-id');

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(lockTeamLoginConfiguration).toHaveBeenCalledBefore(db.orm.public.LoginConfiguration.first);
    expect(result).toEqual({ deletedConfig: OIDC_CONFIG, affectedIdentitiesCount: 2, isActiveSsoProviderChanged: true });
    expect(filtersOf(db.orm.public.AuthIdentity)).toContainEqual({ oidcConfigurationId: 'oidc-config-id' });
    expect(filtersOf(db.orm.public.OidcConfiguration)).toContainEqual({ id: 'oidc-config-id' });
    expect(db.orm.public.OidcConfiguration.deleteFirst).toHaveBeenCalledTimes(1);
    expect(db.orm.public.LoginConfiguration.updateFirst).toHaveBeenCalledWith(
      expect.objectContaining({ ssoProvider: 'NONE', ssoEnabled: false }),
    );
  });

  it('deletes an inactive SAML configuration without changing the active OIDC provider', async () => {
    // allowedProviders is empty, but SAML is not the active provider so the lockout guard does not apply
    mockLoginConfig({ ssoProvider: 'OIDC', allowedProviders: [] });
    db.orm.public.AuthIdentity.deleteAndCount.mockResolvedValueOnce(0);
    db.orm.public.SamlConfiguration.deleteFirst.mockResolvedValueOnce({ id: 'saml-config-id' });

    const result = await teamDb.deleteSamlConfiguration('team-id', 'admin-id');

    expect(result.affectedIdentitiesCount).toBe(0);
    expect(result.isActiveSsoProviderChanged).toBe(false);
    expect(filtersOf(db.orm.public.AuthIdentity)).toContainEqual({ samlConfigurationId: 'saml-config-id' });
    expect(filtersOf(db.orm.public.SamlConfiguration)).toContainEqual({ id: 'saml-config-id' });
    expect(db.orm.public.SamlConfiguration.deleteFirst).toHaveBeenCalledTimes(1);
    expect(db.orm.public.LoginConfiguration.updateFirst).not.toHaveBeenCalled();
  });

  it('deletes an inactive OIDC configuration without changing the active SAML provider', async () => {
    mockLoginConfig({ ssoProvider: 'SAML' });
    db.orm.public.AuthIdentity.deleteAndCount.mockResolvedValueOnce(0);
    db.orm.public.OidcConfiguration.deleteFirst.mockResolvedValueOnce({ id: 'oidc-config-id' });

    await teamDb.deleteOidcConfiguration('team-id', 'admin-id');

    expect(filtersOf(db.orm.public.OidcConfiguration)).toContainEqual({ id: 'oidc-config-id' });
    expect(db.orm.public.OidcConfiguration.deleteFirst).toHaveBeenCalledTimes(1);
    expect(db.orm.public.LoginConfiguration.updateFirst).not.toHaveBeenCalled();
  });

  it('throws when there is no SAML configuration to delete and leaves the login configuration untouched', async () => {
    mockLoginConfig({ ssoProvider: 'NONE', ssoEnabled: false, samlConfiguration: null });

    await expect(teamDb.deleteSamlConfiguration('team-id', 'admin-id')).rejects.toThrow('SAML configuration not found');
    expect(db.orm.public.AuthIdentity.deleteAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.SamlConfiguration.deleteFirst).not.toHaveBeenCalled();
    expect(db.orm.public.LoginConfiguration.updateFirst).not.toHaveBeenCalled();
  });

  it('throws when there is no OIDC configuration to delete and leaves the login configuration untouched', async () => {
    mockLoginConfig({ ssoProvider: 'NONE', ssoEnabled: false, oidcConfiguration: null });

    await expect(teamDb.deleteOidcConfiguration('team-id', 'admin-id')).rejects.toThrow('OIDC configuration not found');
    expect(db.orm.public.AuthIdentity.deleteAndCount).not.toHaveBeenCalled();
    expect(db.orm.public.OidcConfiguration.deleteFirst).not.toHaveBeenCalled();
    expect(db.orm.public.LoginConfiguration.updateFirst).not.toHaveBeenCalled();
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
    db.orm.public.Team.firstOrThrow.mockResolvedValueOnce({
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
    db.orm.public.sessions.all.mockResolvedValueOnce(sessions);
    db.orm.public.sessions.deleteAndCount.mockResolvedValueOnce(0);
    db.orm.public.WebExtensionToken.all.mockResolvedValueOnce(tokens.map((token) => ({ ...token, tokenHash: token.id + '-hash' })));
    db.orm.public.RememberedDevice.deleteAndCount.mockResolvedValueOnce(0);
  }

  function revokedSessionIds() {
    expect(db.orm.public.sessions.deleteAndCount).toHaveBeenCalledTimes(1);
    // The first filter reads the sessions, the last one deletes them
    const filter = filtersOf(db.orm.public.sessions).at(-1) as { sid: { in: string[] } };
    return filter.sid.in;
  }

  /** The device tokens the conditional delete was asked to remove, as passed to the database */
  function candidateTokens(...ids: string[]) {
    return JSON.stringify(ids.map((id) => ({ id, hash: `${id}-hash` })));
  }

  it('keeps sessions for the active SSO provider when allowedProviders is empty', async () => {
    mockTeam({ allowedProviders: [], ssoEnabled: true, ssoProvider: 'SAML' });
    mockSessions();

    const revokedCount = await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' });

    // Only the saml session survives - oidc is not the configured provider and credentials is not allowed
    expect(revokedCount).toBe(2);
    expect(revokedSessionIds()).toEqual(expect.arrayContaining(['oidc-session', 'credentials-session']));
  });

  it.each([
    {
      input: { userIds: ['sso-user'], skipUserIds: ['admin-id'] },
      filters: [{ userId: { in: ['sso-user'] } }, { userId: { notIn: ['admin-id'] } }],
    },
    // Without either list every member is checked
    { input: {}, filters: [] },
  ])('checks the members selected by $input', async ({ input, filters }) => {
    mockTeam({ allowedProviders: [], ssoEnabled: true, ssoProvider: 'SAML' });
    mockSessions();

    await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id', ...input });

    const [, selectMembers] = db.orm.public.Team.include.mock.calls.find(([relation]) => relation === 'members')!;
    expect(recordQuery(selectMembers).where).toEqual(filters);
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
    db.query.mockResolvedValueOnce([{ userId: 'user-1', deviceId: 'device' }]);

    const revokedCount = await teamDb.revokeSessionThatViolateLoginConfiguration({
      teamId: 'team-id',
      userIds: ['user-1'],
      exceptSessionId: 'current',
    });

    expect(revokedCount).toBe(2);
    expect(revokedSessionIds()).toEqual(['other']);
    expect(notifySessionsRevoked).toHaveBeenCalledTimes(2);
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'session', sessionId: 'other' });
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'device', userId: 'user-1', deviceId: 'device' });
  });

  it('revokes SSO sessions when SSO is not enabled', async () => {
    mockTeam({ allowedProviders: ['credentials'], ssoEnabled: false, ssoProvider: 'SAML' });
    mockSessions();

    const revokedCount = await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' });

    expect(revokedCount).toBe(2);
    expect(revokedSessionIds()).toEqual(expect.arrayContaining(['saml-session', 'oidc-session']));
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
    expect(revokedSessionIds()).toEqual(['oidc-session']);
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

    db.query.mockResolvedValueOnce([
      { userId: 'member-1', deviceId: 'dev-1' },
      { userId: 'admin-1', deviceId: 'dev-4' },
    ]);
    const revokedCount = await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' });

    expect(revokedCount).toBe(3);
    expect(revokedSessionIds()).toEqual(['member-creds-sid']);
    expect(db.raw.sql).toHaveBeenCalledWith(expect.anything(), candidateTokens('tok-member-creds', 'tok-admin-null'));
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'device', userId: 'member-1', deviceId: 'dev-1' });
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'device', userId: 'admin-1', deviceId: 'dev-4' });
  });

  it('does not count or disconnect a device whose token was replaced before deletion', async () => {
    mockTeam({ allowedProviders: ['credentials'], ssoEnabled: false, ssoProvider: 'NONE' });
    mockSessions([{ id: 'old', userId: 'credentials-user', deviceId: 'device', provider: 'google' }], []);
    db.query.mockResolvedValueOnce([]);
    expect(await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' })).toBe(0);
    expect(db.raw.sql).toHaveBeenCalledWith(expect.anything(), candidateTokens('old'));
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
    expect(revokedSessionIds()).toEqual(['old']);
    expect(db.query).not.toHaveBeenCalled();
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

    db.query.mockResolvedValueOnce([{ userId: 'no-mfa-user', deviceId: 'dev-1' }]);
    const revokedCount = await teamDb.revokeSessionThatViolateLoginConfiguration({ teamId: 'team-id' });

    expect(revokedCount).toBe(1);
    expect(db.raw.sql).toHaveBeenCalledWith(expect.anything(), candidateTokens('tok-no-mfa-creds'));
    expect(db.orm.public.RememberedDevice.deleteAndCount).toHaveBeenCalledTimes(1);
    expect(filtersOf(db.orm.public.RememberedDevice)).toEqual([{ userId: { in: ['no-mfa-user'] } }]);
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
    db.orm.public.DomainVerification.first.mockResolvedValue({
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
    db.orm.public.DomainVerification.all.mockResolvedValue(remainingDomains.map((domain) => ({ domain })));
    db.orm.public.LoginConfiguration.first.mockResolvedValue({ ...SSO_REQUIRED_FOR_MEMBERS, ...loginConfig });
    db.orm.public.DomainVerification.deleteFirst.mockResolvedValue({ id: 'domain-id' });
    db.orm.public.LoginConfiguration.updateFirst.mockResolvedValue({ id: 'login-config-id' });
    return teamDb.deleteDomainVerification('team-id', 'domain-id', 'admin-id');
  }

  it.each([
    { scenario: 'some roles have to use SSO', loginConfig: {} },
    { scenario: 'SSO is the only login method', loginConfig: { allowedProviders: [], ssoBypassEnabledRoles: ALL_ROLES } },
  ])('refuses to delete it when $scenario', async ({ loginConfig }) => {
    await expect(deleteDomain({ loginConfig })).rejects.toThrow('Cannot delete the last verified domain');
    expect(db.orm.public.LoginConfiguration.updateFirst).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: 'another verified domain remains', options: { remainingDomains: ['example.org'] } },
    { scenario: 'the domain was never verified', options: { status: 'PENDING' } },
    { scenario: 'SSO is turned off', options: { loginConfig: { ssoEnabled: false } } },
    { scenario: 'every role can sign in another way', options: { loginConfig: { ssoBypassEnabledRoles: ALL_ROLES } } },
  ])('deletes the domain when $scenario', async ({ options }) => {
    await expect(deleteDomain(options)).resolves.toMatchObject({ domain: 'example.com' });
    expect(db.orm.public.LoginConfiguration.updateFirst).toHaveBeenCalledWith({ domains: options.remainingDomains ?? [] });
    expect(filtersOf(db.orm.public.LoginConfiguration).at(-1)).toEqual({ teamId: 'team-id' });
  });
});
