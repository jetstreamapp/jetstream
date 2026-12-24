import { ApiConnection } from '@jetstream/salesforce-api';
import * as oauthService from '@jetstream/salesforce-oauth';
import { ResponseBodyError } from 'oauth4webapi';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkFeatureFlag } from '../../db/feature-flags.db';
import * as salesforceOrgsDb from '../../db/salesforce-org.db';
import * as sfdcEncService from '../../services/salesforce-org-encryption.service';
import { initConnectionFromOAuthResponse, revokeReplacedAuthorization, routeDefinition } from '../oauth.controller';

const mocks = vi.hoisted(() => ({
  isEcaConfigured: true,
}));

const CALLBACK_URL = 'https://server.test/oauth/sfdc/callback';
const CONNECTED_APP = { oauthClient: 'CONNECTED_APP', clientId: 'connected-app-key', clientSecret: 'connected-app-secret' };
const ECA = { oauthClient: 'ECA', clientId: 'eca-key', clientSecret: 'eca-secret' };
const INSTANCE_URL = 'https://acme.my.salesforce.com';

vi.mock('@jetstream/api-config', () => ({
  ENV: {
    ENVIRONMENT: 'production',
    JETSTREAM_CLIENT_URL: 'https://client.test/app',
    SFDC_API_VERSION: '68.0',
    LOG_LEVEL: 'info',
  },
  getLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  errorTracker: { error: vi.fn(), warn: vi.fn(), critical: vi.fn(), info: vi.fn() },
  prisma: {},
  isSalesforceEcaEnabled: () => mocks.isEcaConfigured,
  getSalesforceOauthClientConfig: (oauthClient: string | null | undefined) => {
    if (oauthClient !== 'ECA') {
      return { ...CONNECTED_APP, callbackUrl: CALLBACK_URL };
    }
    if (!mocks.isEcaConfigured) {
      throw new Error('The Salesforce external client app is not configured');
    }
    return { ...ECA, callbackUrl: CALLBACK_URL };
  },
}));
vi.mock('@jetstream/audit-logs', () => ({ AuditLogAction: {}, AuditLogResource: {}, createTeamAuditLog: vi.fn() }));
vi.mock('@jetstream/auth/server', () => ({ getApiAddressFromReq: () => '127.0.0.1' }));
vi.mock('@jetstream/prisma', () => ({
  isPrismaError: () => false,
  Prisma: { PrismaClientKnownRequestError: class extends Error {} },
  toTypedPrismaError: () => ({ code: undefined }),
}));
vi.mock('@jetstream/salesforce-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/salesforce-api')>()),
  ApiConnection: vi.fn(),
}));
vi.mock('@jetstream/salesforce-oauth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/salesforce-oauth')>()),
  salesforceOauthInit: vi.fn(),
  salesforceOauthCallback: vi.fn(),
  salesforceOauthRevoke: vi.fn(),
}));
vi.mock('../../db/feature-flags.db', () => ({ checkFeatureFlag: vi.fn() }));
vi.mock('../../db/organization.db', () => ({ findById: vi.fn() }));
vi.mock('../../db/user.db', () => ({ findActiveTeamIdForUser: vi.fn() }));
vi.mock('../../db/salesforce-org.db', () => ({
  findByUniqueId_UNSAFE: vi.fn(),
  findByUserId: vi.fn(),
  createOrUpdateSalesforceOrg: vi.fn(),
  hasOrgConnectedWithOauthClient: vi.fn(),
}));
vi.mock('../../services/salesforce-org-encryption.service', () => ({
  DUMMY_INVALID_ENCRYPTED_TOKEN: 'invalid',
  decryptAccessToken: vi.fn(),
  encryptAccessToken: vi.fn(),
}));
vi.mock('../../utils/access-profile.utils', () => ({ assertOrgConnectAllowed: vi.fn() }));

const mockCheckFeatureFlag = vi.mocked(checkFeatureFlag);
const mockOauthInit = vi.mocked(oauthService.salesforceOauthInit);
const mockOauthCallback = vi.mocked(oauthService.salesforceOauthCallback);
const mockOauthRevoke = vi.mocked(oauthService.salesforceOauthRevoke);
const mockCreateOrUpdateOrg = vi.mocked(salesforceOrgsDb.createOrUpdateSalesforceOrg);
const mockHasEcaOrg = vi.mocked(salesforceOrgsDb.hasOrgConnectedWithOauthClient);
const mockDecryptAccessToken = vi.mocked(sfdcEncService.decryptAccessToken);
const mockApiConnection = vi.mocked(ApiConnection);

const user = { id: 'user-1' };

type OrgAuthSession = { state: string; nonce: string; code_verifier: string; loginUrl: string; oauthClient?: string };
type TestSession = { user: typeof user; orgAuth?: OrgAuthSession };

function buildRequest({ query, orgAuth }: { query: Record<string, string>; orgAuth?: OrgAuthSession }) {
  const session: TestSession = { user, orgAuth };
  const req = { get: () => undefined, query, params: {}, body: {}, session };
  const res = { locals: {}, redirect: vi.fn() };
  return { req, res, session };
}

/** Query params of the `/oauth-link/` url the popup was sent to, which is all the client ever sees */
function getReturnParams(res: { redirect: ReturnType<typeof vi.fn> }) {
  const [url] = res.redirect.mock.calls[0];
  expect(url.startsWith('/oauth-link/?')).toBe(true);
  return Object.fromEntries(new URLSearchParams(url.split('?')[1]));
}

async function initAuth(query: Record<string, string>) {
  const { req, res, session } = buildRequest({ query: { loginUrl: 'https://login.salesforce.com', ...query } });
  const next = vi.fn();
  await routeDefinition.salesforceOauthInitAuth.controllerFn()(req as never, res as never, next);
  return { res, session, next };
}

async function callback({ query, oauthClient }: { query: Record<string, string>; oauthClient?: string }) {
  const { req, res, session } = buildRequest({
    query,
    orgAuth: { state: 'state', nonce: 'nonce', code_verifier: 'verifier', loginUrl: 'https://login.salesforce.com', oauthClient },
  });
  await routeDefinition.salesforceOauthCallback.controllerFn()(req as never, res as never, vi.fn());
  return { res, session };
}

function mockConnection() {
  mockApiConnection.mockImplementation(function (this: ApiConnection) {
    Object.assign(this, {
      sessionInfo: {
        accessToken: 'new-access-token',
        refreshToken: 'new-refresh-token',
        instanceUrl: INSTANCE_URL,
        organizationId: '00D000000000001',
        userId: '005000000000001',
      },
      org: {
        identity: vi.fn().mockResolvedValue({ user_id: '005000000000001', organization_id: '00D000000000001', username: 'user@acme.test' }),
      },
      query: { query: vi.fn().mockResolvedValue({ queryResults: { totalSize: 0, records: [] } }) },
    });
    return this;
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isEcaConfigured = true;
  mockCheckFeatureFlag.mockResolvedValue(true);
  mockHasEcaOrg.mockResolvedValue(false);
  mockOauthInit.mockResolvedValue({
    authorizationUrl: new URL('https://login.salesforce.com/services/oauth2/authorize'),
    code_verifier: 'verifier',
    nonce: 'nonce',
    state: 'state',
  });
  mockOauthCallback.mockResolvedValue({
    access_token: 'new-access-token',
    refresh_token: 'new-refresh-token',
    userInfo: { user_id: '005000000000001', organization_id: '00D000000000001', urls: { custom_domain: INSTANCE_URL } },
  } as never);
  mockConnection();
  vi.mocked(salesforceOrgsDb.findByUserId).mockResolvedValue([]);
  vi.mocked(sfdcEncService.encryptAccessToken).mockResolvedValue('v2:salt:new');
  mockDecryptAccessToken.mockResolvedValue(['old-access-token', 'old-refresh-token']);
  mockCreateOrUpdateOrg.mockResolvedValue({
    org: { uniqueId: 'org-1', oauthClient: null },
    created: true,
    replacedCredentials: null,
  } as never);
  mockOauthRevoke.mockResolvedValue(undefined);
});

describe('salesforceOauthInitAuth', () => {
  it('starts the authorization with the connected app by default', async () => {
    const { res, session } = await initAuth({});

    expect(mockOauthInit).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: CONNECTED_APP.clientId, clientSecret: CONNECTED_APP.clientSecret, redirectUri: CALLBACK_URL }),
    );
    expect(session.orgAuth?.oauthClient).toBe('CONNECTED_APP');
    expect(res.redirect).toHaveBeenCalledWith('https://login.salesforce.com/services/oauth2/authorize');
    expect(mockCheckFeatureFlag).not.toHaveBeenCalled();
  });

  it('starts the authorization with the external client app when it is requested', async () => {
    const { session } = await initAuth({ oauthClient: 'ECA' });

    expect(mockOauthInit).toHaveBeenCalledWith(expect.objectContaining({ clientId: ECA.clientId, clientSecret: ECA.clientSecret }));
    expect(session.orgAuth?.oauthClient).toBe('ECA');
    expect(mockCheckFeatureFlag).toHaveBeenCalledWith({ userId: user.id, key: 'salesforce-eca-connection' });
  });

  /**
   * Configured, turned on for the user, user already has an org on the external client app.
   * An existing org has to stay reconnectable when the flag is off or was rolled back.
   */
  it.each([
    [true, true, false, true],
    [true, false, true, true],
    [true, true, true, true],
    [true, false, false, false],
    [false, true, true, false],
    [false, true, false, false],
    [false, false, true, false],
  ])(
    'external client app: configured=%s, flag=%s, has an org on it=%s -> allowed=%s',
    async (isConfigured, isFlagOn, hasEcaOrg, isAllowed) => {
      mocks.isEcaConfigured = isConfigured;
      mockCheckFeatureFlag.mockResolvedValue(isFlagOn);
      mockHasEcaOrg.mockResolvedValue(hasEcaOrg);

      const { res, session } = await initAuth({ oauthClient: 'ECA' });

      if (isAllowed) {
        expect(mockOauthInit).toHaveBeenCalledWith(expect.objectContaining({ clientId: ECA.clientId }));
        expect(session.orgAuth?.oauthClient).toBe('ECA');
        return;
      }
      expect(mockOauthInit).not.toHaveBeenCalled();
      expect(session.orgAuth).toBeUndefined();
      expect(getReturnParams(res)).toMatchObject({
        type: 'salesforce',
        error: 'eca_unavailable',
        oauthClient: 'ECA',
        clientUrl: 'https://client.test',
      });
    },
  );

  it('looks for an existing org of the user only when the flag is off', async () => {
    await initAuth({ oauthClient: 'ECA' });
    expect(mockHasEcaOrg).not.toHaveBeenCalled();

    mockCheckFeatureFlag.mockResolvedValue(false);
    await initAuth({ oauthClient: 'ECA' });
    expect(mockHasEcaOrg).toHaveBeenCalledWith(user.id, 'ECA');
  });

  it('rejects an app that does not exist', async () => {
    const { res, next } = await initAuth({ oauthClient: 'SOMETHING_ELSE' });

    expect(mockOauthInit).not.toHaveBeenCalled();
    expect(res.redirect).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });
});

describe('salesforceOauthCallback', () => {
  it.each([
    ['ECA', ECA, 'ECA'],
    ['CONNECTED_APP', CONNECTED_APP, 'CONNECTED_APP'],
    // Authorization started by a server version that did not store the app yet
    [undefined, CONNECTED_APP, 'CONNECTED_APP'],
  ])('exchanges the code and stores the org with the app in the session (%s)', async (oauthClient, expectedApp, storedOauthClient) => {
    const { res, session } = await callback({ query: { code: 'code', state: 'state' }, oauthClient });

    expect(mockOauthCallback.mock.calls[0][0]).toMatchObject({
      clientId: expectedApp.clientId,
      clientSecret: expectedApp.clientSecret,
      redirectUri: CALLBACK_URL,
    });
    expect(mockCreateOrUpdateOrg.mock.calls[0][1]).toMatchObject({ accessToken: 'v2:salt:new', oauthClient: storedOauthClient });
    expect(session.orgAuth).toBeUndefined();
    expect(getReturnParams(res)).toMatchObject({ type: 'salesforce', oauthClient: storedOauthClient });
    expect(getReturnParams(res).error).toBeUndefined();
  });

  it('returns the stored org, including its app, to the client', async () => {
    mockCreateOrUpdateOrg.mockResolvedValue({
      org: { uniqueId: 'org-1', oauthClient: 'ECA' },
      created: true,
      replacedCredentials: null,
    } as never);

    const { res } = await callback({ query: { code: 'code', state: 'state' }, oauthClient: 'ECA' });

    expect(JSON.parse(getReturnParams(res).data)).toEqual({ uniqueId: 'org-1', oauthClient: 'ECA' });
  });

  it('reports an app that is not installed with a stable error code and the app that was attempted', async () => {
    const { res } = await callback({
      query: { error: 'invalid_client', error_description: 'app must be installed into org' },
      oauthClient: 'ECA',
    });

    const returnParams = getReturnParams(res);
    expect(returnParams).toMatchObject({ type: 'salesforce', error: 'app_not_installed', oauthClient: 'ECA' });
    expect(returnParams.message).toContain('external client app package is not installed');
    expect(mockOauthCallback).not.toHaveBeenCalled();
  });

  it('reports an app that is not installed when Salesforce only says so at the token exchange', async () => {
    mockOauthCallback.mockRejectedValue(
      new ResponseBodyError('server responded with an error in the response body', {
        cause: { error: 'invalid_client', error_description: 'app must be installed into org' },
        response: new Response(null, { status: 400 }),
      }),
    );

    const { res } = await callback({ query: { code: 'code', state: 'state' }, oauthClient: 'CONNECTED_APP' });

    expect(getReturnParams(res)).toMatchObject({ error: 'app_not_installed', oauthClient: 'CONNECTED_APP' });
  });

  it('passes any other Salesforce error through unchanged', async () => {
    const { res } = await callback({
      query: { error: 'access_denied', error_description: 'end-user denied authorization' },
      oauthClient: 'ECA',
    });

    expect(getReturnParams(res)).toMatchObject({
      error: 'access_denied',
      message: 'end-user denied authorization',
      oauthClient: 'ECA',
    });
  });
});

describe('switching the Salesforce OAuth app of an org', () => {
  const connection = { sessionInfo: { accessToken: 'a', refreshToken: 'r', instanceUrl: INSTANCE_URL }, org: {}, query: {} };

  async function reconnect({ from, to }: { from: 'ECA' | 'CONNECTED_APP'; to: 'ECA' | 'CONNECTED_APP' }) {
    mockCreateOrUpdateOrg.mockResolvedValue({
      org: { uniqueId: 'org-1' },
      created: false,
      replacedCredentials: { encryptedAccessToken: 'v2:salt:old', oauthClient: from, instanceUrl: INSTANCE_URL },
    } as never);
    Object.assign(connection.org, { identity: vi.fn().mockResolvedValue({ username: 'user@acme.test' }) });
    Object.assign(connection.query, { query: vi.fn().mockResolvedValue({ queryResults: { totalSize: 0, records: [] } }) });
    return await initConnectionFromOAuthResponse({ jetstreamConn: connection as never, userId: user.id, oauthClient: to });
  }

  it.each([
    ['CONNECTED_APP', 'ECA', CONNECTED_APP],
    ['ECA', 'CONNECTED_APP', ECA],
  ] as const)('revokes the %s refresh token as that app after reconnecting with %s', async (from, to, oldApp) => {
    await reconnect({ from, to });

    expect(mockDecryptAccessToken).toHaveBeenCalledWith({ encryptedAccessToken: 'v2:salt:old', userId: user.id });
    expect(mockOauthRevoke).toHaveBeenCalledTimes(1);
    expect(mockOauthRevoke).toHaveBeenCalledWith(
      { clientId: oldApp.clientId, clientSecret: oldApp.clientSecret, loginUrl: INSTANCE_URL },
      'old-refresh-token',
    );
  });

  it('revokes only after the new tokens are stored', async () => {
    await reconnect({ from: 'CONNECTED_APP', to: 'ECA' });

    expect(mockCreateOrUpdateOrg.mock.invocationCallOrder[0]).toBeLessThan(mockOauthRevoke.mock.invocationCallOrder[0]);
  });

  it.each([
    ['ECA', 'ECA'],
    ['CONNECTED_APP', 'CONNECTED_APP'],
  ] as const)('revokes nothing when %s is reconnected with %s', async (from, to) => {
    await reconnect({ from, to });

    expect(mockOauthRevoke).not.toHaveBeenCalled();
    expect(mockDecryptAccessToken).not.toHaveBeenCalled();
  });

  it('revokes nothing for an org that is connected for the first time', async () => {
    await revokeReplacedAuthorization({ replacedCredentials: null, oauthClient: 'ECA', userId: user.id });

    expect(mockOauthRevoke).not.toHaveBeenCalled();
  });

  it.each([
    ['could not be decrypted', ['invalid', 'invalid']],
    ['held no refresh token', ['old-access-token', '']],
  ])('revokes nothing when the replaced tokens %s', async (_, tokens) => {
    mockDecryptAccessToken.mockResolvedValue(tokens as [string, string]);

    await reconnect({ from: 'CONNECTED_APP', to: 'ECA' });

    expect(mockOauthRevoke).not.toHaveBeenCalled();
  });

  it.each([
    ['Salesforce refuses the revocation', () => mockOauthRevoke.mockRejectedValue(new Error('unsupported_token_type'))],
    ['the replaced tokens cannot be read', () => mockDecryptAccessToken.mockRejectedValue(new Error('decrypt failed'))],
    ['the app being switched from is no longer configured', () => (mocks.isEcaConfigured = false)],
  ])('still completes the reconnect when %s', async (_, arrange) => {
    arrange();

    const result = await reconnect({ from: 'ECA', to: 'CONNECTED_APP' });

    expect(result).toEqual({ salesforceOrg: { uniqueId: 'org-1' }, created: false });
  });
});
