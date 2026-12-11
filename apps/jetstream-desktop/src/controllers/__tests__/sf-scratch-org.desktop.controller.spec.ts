import { SCRATCH_ORG_NOT_REACHABLE_MESSAGE } from '@jetstream/api-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { routeDefinition } from '../sf-scratch-org.desktop.controller';

const mocks = vi.hoisted(() => ({
  isAccountScopeCurrent: vi.fn(),
  captureAccountScope: vi.fn(),
  createOrUpdateSalesforceOrg: vi.fn(),
  encryptTokenPortable: vi.fn(),
  isDpopEnabledForNewConnections: vi.fn(() => false),
  serializeNewOrgDpop: vi.fn(() => 'encrypted-dpop'),
  resetOrgDpopNonce: vi.fn(),
  exchange: vi.fn(),
  identity: vi.fn(),
  query: vi.fn(),
  ScratchOrgAuthCodeExchangeError: class ScratchOrgAuthCodeExchangeError extends Error {
    isUnreachable = false;
  },
}));

vi.mock('electron-log', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../config/environment', () => ({
  ENV: { DESKTOP_SFDC_CLIENT_ID: 'client-id', DESKTOP_SFDC_CALLBACK_URL: 'jetstream://callback', SFDC_API_VERSION: '66.0' },
}));
vi.mock('@jetstream/salesforce-oauth', () => ({
  salesforceOauthExchangeScratchOrgAuthCode: mocks.exchange,
  ScratchOrgAuthCodeExchangeError: mocks.ScratchOrgAuthCodeExchangeError,
}));
vi.mock('@jetstream/salesforce-api', () => ({
  ApiConnection: class {
    sessionInfo = {
      organizationId: '00D000000000001AAA',
      userId: '005000000000001AAA',
      accessToken: 'scratch-access',
      refreshToken: 'scratch-refresh',
      instanceUrl: 'https://scratch.my.salesforce.com',
    };
    org = { identity: mocks.identity };
    query = { query: mocks.query };
  },
  createScratchOrgInfo: vi.fn(),
  getApiRequestFactoryFn: vi.fn(),
  getScratchOrgAuthRequest: vi.fn(() => ({ blocker: null, authCode: 'auth-code', loginUrl: 'https://scratch.my.salesforce.com' })),
  getScratchOrgInfoForAuth: vi.fn(async () => ({})),
}));
vi.mock('../../services/persistence.service', () => ({
  captureAccountScope: mocks.captureAccountScope,
  isAccountScopeCurrent: mocks.isAccountScopeCurrent,
  createOrUpdateSalesforceOrg: mocks.createOrUpdateSalesforceOrg,
  encryptTokenPortable: mocks.encryptTokenPortable,
  getOrgGroups: vi.fn(() => [{ id: 'dev-hub-group' }]),
  toRendererOrg: ({ accessToken: _accessToken, dpop, ...org }: Record<string, unknown>) => ({
    ...org,
    tokenBinding: dpop ? 'dpop' : 'bearer',
  }),
}));
vi.mock('../../services/dpop.service', () => ({
  isDpopEnabledForNewConnections: mocks.isDpopEnabledForNewConnections,
  createNewOrgDpop: vi.fn(async () => newOrgDpop),
  serializeNewOrgDpop: mocks.serializeNewOrgDpop,
  resetOrgDpopNonce: mocks.resetOrgDpopNonce,
}));
vi.mock('../../utils/route.utils', () => ({
  createRoute: (_validators: unknown, controllerFn: (data: unknown) => Promise<Response>) => controllerFn,
  handleJsonResponse: (data: unknown) => Response.json({ data }),
  handleErrorResponse: (error: Error) => Response.json({ error: true, message: error.message }, { status: 400 }),
}));

const newOrgDpop = {
  key: {},
  thumbprint: 'thumbprint',
  keyPair: {},
  signer: { createProof: vi.fn(), getNonce: vi.fn(), setNonce: vi.fn() },
};

const scratchOrgTokens = {
  userId: '005000000000001AAA',
  organizationId: '00D000000000001AAA',
  access_token: 'scratch-access',
  refresh_token: 'scratch-refresh',
  instanceUrl: 'https://scratch.my.salesforce.com',
  isDpopBound: false,
};

const scopeAtStart = { sessionId: 'session-a', jetstreamUserId: 'user-a' };

/** The route handler as the desktop request pipeline calls it, for a Dev Hub in the signed-in account's store */
function connectScratchOrg() {
  const handler = routeDefinition.connectScratchOrg.controllerFn() as unknown as (data: unknown) => Promise<Response>;
  return handler({
    params: { scratchOrgInfoId: '2SR000000000001AAA' },
    jetstreamConn: {},
    org: { jetstreamOrganizationId: 'dev-hub-group' },
  });
}

describe('connectScratchOrg', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.captureAccountScope.mockReturnValue(scopeAtStart);
    mocks.isAccountScopeCurrent.mockReturnValue(true);
    mocks.encryptTokenPortable.mockImplementation((value: string) => `encrypted:${value}`);
    mocks.createOrUpdateSalesforceOrg.mockImplementation((org) => org);
    mocks.exchange.mockResolvedValue(scratchOrgTokens);
    mocks.identity.mockResolvedValue({
      user_id: '005000000000001AAA',
      organization_id: '00D000000000001AAA',
      username: 'scratch@example.com',
    });
    mocks.query.mockResolvedValue({ queryResults: { totalSize: 1, records: [{ Name: 'Scratch' }] } });
  });

  it('saves the scratch org next to its Dev Hub and never returns the tokens', async () => {
    const response = await connectScratchOrg();

    expect(response.status).toBe(200);
    expect(mocks.createOrUpdateSalesforceOrg).toHaveBeenCalledWith(
      expect.objectContaining({ uniqueId: '00D000000000001AAA-005000000000001AAA', jetstreamOrganizationId: 'dev-hub-group' }),
      { dpop: null },
    );
    expect((await response.json()).data).not.toHaveProperty('accessToken');
    expect(mocks.exchange).toHaveBeenCalledWith(expect.objectContaining({ dpop: undefined }));
  });

  it('redeems the code with a proof from a new key and saves the key when the tokens come back bound', async () => {
    mocks.isDpopEnabledForNewConnections.mockReturnValue(true);
    mocks.exchange.mockResolvedValue({ ...scratchOrgTokens, isDpopBound: true });

    const response = await connectScratchOrg();

    expect(mocks.exchange).toHaveBeenLastCalledWith(expect.objectContaining({ dpop: newOrgDpop.signer }));
    expect(mocks.createOrUpdateSalesforceOrg).toHaveBeenCalledWith(expect.anything(), { dpop: 'encrypted-dpop' });
    expect((await response.json()).data).not.toHaveProperty('dpop');
  });

  it('does not save the key when Salesforce issued bearer tokens anyway', async () => {
    mocks.isDpopEnabledForNewConnections.mockReturnValue(true);

    await connectScratchOrg();

    expect(mocks.createOrUpdateSalesforceOrg).toHaveBeenCalledWith(expect.anything(), { dpop: null });
  });

  it('checks the account that was signed in when the request started', async () => {
    await connectScratchOrg();

    expect(mocks.isAccountScopeCurrent).toHaveBeenCalledWith(scopeAtStart);
  });

  it('does not save the scratch org when the account changes while Salesforce is being called', async () => {
    mocks.identity.mockImplementation(async () => {
      mocks.isAccountScopeCurrent.mockReturnValue(false);
      return { user_id: '005000000000001AAA', organization_id: '00D000000000001AAA', username: 'scratch@example.com' };
    });

    const response = await connectScratchOrg();

    expect(response.status).toBe(400);
    expect((await response.json()).message).toContain('account changed while this org was being connected');
    expect(mocks.encryptTokenPortable).not.toHaveBeenCalled();
    expect(mocks.createOrUpdateSalesforceOrg).not.toHaveBeenCalled();
  });

  it('still reports an unreachable scratch org so the client keeps retrying', async () => {
    const unreachable = new mocks.ScratchOrgAuthCodeExchangeError('ENOTFOUND');
    unreachable.isUnreachable = true;
    mocks.exchange.mockRejectedValue(unreachable);

    const response = await connectScratchOrg();

    expect((await response.json()).message).toContain(SCRATCH_ORG_NOT_REACHABLE_MESSAGE);
    expect(mocks.createOrUpdateSalesforceOrg).not.toHaveBeenCalled();
  });
});
