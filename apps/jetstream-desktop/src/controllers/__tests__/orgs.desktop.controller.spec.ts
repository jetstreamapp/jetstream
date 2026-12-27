import { ApiRequestError, TransientRefreshError } from '@jetstream/salesforce-api';
import { ERROR_MESSAGES, HTTP } from '@jetstream/shared/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { routeDefinition } from '../orgs.desktop.controller';

const mocks = vi.hoisted(() => ({
  updateSalesforceOrg_UNSAFE: vi.fn(),
  moveSalesforceOrgToJetstreamOrg: vi.fn(),
  captureAccountScope: vi.fn(),
  isAccountScopeCurrent: vi.fn(),
  identity: vi.fn(),
  query: vi.fn(),
}));

vi.mock('electron-log', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../config/environment', () => ({ ENV: {} }));
vi.mock('../../services/persistence.service', () => ({
  updateSalesforceOrg_UNSAFE: mocks.updateSalesforceOrg_UNSAFE,
  moveSalesforceOrgToJetstreamOrg: mocks.moveSalesforceOrgToJetstreamOrg,
  captureAccountScope: mocks.captureAccountScope,
  isAccountScopeCurrent: mocks.isAccountScopeCurrent,
}));

function apiRequestError(status: number, message: string) {
  return new ApiRequestError(message, new Response(null, { status }));
}

describe('checkOrgHealth', () => {
  function checkOrgHealth(connectionError: string | null = null) {
    return routeDefinition.checkOrgHealth.controllerFn()({
      request: new Request('app://jetstream/api/orgs/health-check', { method: 'POST' }),
      params: {},
      org: { uniqueId: 'org-1', connectionError },
      jetstreamConn: { org: { identity: mocks.identity }, query: { query: mocks.query } },
    } as never);
  }

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.isAccountScopeCurrent.mockReturnValue(true);
  });

  it.each([
    [
      'the domain cannot be resolved while offline',
      apiRequestError(404, 'The Salesforce domain acme.my.salesforce.com could not be found'),
    ],
    ['the connection drops', apiRequestError(502, 'The connection to Salesforce failed (ECONNRESET).')],
    ['Salesforce is down for maintenance', apiRequestError(503, 'Salesforce returned an error page instead of a response')],
    ['the token could not be refreshed right now', new TransientRefreshError()],
    ['the request fails before a response', new TypeError('terminated')],
  ])('reports the failure without marking the org as expired when %s', async (_description, error) => {
    mocks.identity.mockRejectedValue(error);

    const response = await checkOrgHealth();

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: true, message: error.message });
    expect(mocks.updateSalesforceOrg_UNSAFE).not.toHaveBeenCalled();
  });

  it.each([
    ['the refresh token was rejected', apiRequestError(403, ERROR_MESSAGES.SFDC_EXPIRED_TOKEN)],
    ['the session is refused', apiRequestError(401, 'Session expired or invalid')],
    ['access is forbidden', apiRequestError(403, 'Bad_OAuth_Token')],
  ])('marks the org as expired when %s', async (_description, error) => {
    mocks.identity.mockRejectedValue(error);

    const response = await checkOrgHealth();

    expect(response.status).toBe(400);
    expect(mocks.updateSalesforceOrg_UNSAFE).toHaveBeenCalledWith('org-1', { connectionError: ERROR_MESSAGES.SFDC_EXPIRED_TOKEN });
  });

  it('clears an earlier connection error once the org responds', async () => {
    const response = await checkOrgHealth(ERROR_MESSAGES.SFDC_EXPIRED_TOKEN);

    expect(response.status).toBe(200);
    expect(mocks.updateSalesforceOrg_UNSAFE).toHaveBeenCalledWith('org-1', { connectionError: null });
  });

  it.each([
    ['succeeded', undefined, ERROR_MESSAGES.SFDC_EXPIRED_TOKEN],
    ['was rejected', apiRequestError(401, 'Session expired or invalid'), null],
  ])('does not record the result when it %s after the account changed', async (_description, error, storedConnectionError) => {
    const accountScope = { sessionId: 'session-1', jetstreamUserId: 'user-1' };
    mocks.captureAccountScope.mockReturnValue(accountScope);
    mocks.identity.mockImplementation(async () => {
      mocks.isAccountScopeCurrent.mockReturnValue(false);
      if (error) {
        throw error;
      }
    });

    const response = await checkOrgHealth(storedConnectionError);

    expect(response.status).toBe(400);
    expect(response.headers.has(HTTP.HEADERS.X_SFDC_ORG_CONNECTION_ERROR)).toBe(false);
    expect(mocks.isAccountScopeCurrent).toHaveBeenCalledWith(accountScope);
    expect(mocks.updateSalesforceOrg_UNSAFE).not.toHaveBeenCalled();
  });
});

describe('moveOrg', () => {
  it('returns the moved org without its stored token', async () => {
    mocks.moveSalesforceOrgToJetstreamOrg.mockReturnValue({
      salesforceOrgs: [{ uniqueId: 'org-1', label: 'Acme', accessToken: 'stored-token' }],
    });

    const response = await routeDefinition.moveOrg.controllerFn()({
      request: new Request('app://jetstream/api/orgs/org-1/move', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orgGroupId: null }),
      }),
      params: { uniqueId: 'org-1' },
    });

    expect(await response.json()).toEqual({ data: { uniqueId: 'org-1', label: 'Acme' } });
  });
});
