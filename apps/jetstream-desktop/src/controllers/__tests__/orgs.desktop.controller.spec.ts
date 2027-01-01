import { ApiRequestError, TransientRefreshError } from '@jetstream/salesforce-api';
import { ERROR_MESSAGES } from '@jetstream/shared/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { routeDefinition } from '../orgs.desktop.controller';

const mocks = vi.hoisted(() => ({
  updateSalesforceOrg_UNSAFE: vi.fn(),
  moveSalesforceOrgToJetstreamOrg: vi.fn(),
  identity: vi.fn(),
  query: vi.fn(),
}));

vi.mock('electron-log', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../config/environment', () => ({ ENV: {} }));
vi.mock('../../services/persistence.service', () => ({
  updateSalesforceOrg_UNSAFE: mocks.updateSalesforceOrg_UNSAFE,
  moveSalesforceOrgToJetstreamOrg: mocks.moveSalesforceOrgToJetstreamOrg,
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
  });

  it.each([
    [
      'the domain cannot be resolved while offline',
      apiRequestError(404, 'The Salesforce domain acme.my.salesforce.com could not be found'),
      404,
    ],
    ['the connection drops', apiRequestError(502, 'The connection to Salesforce failed (ECONNRESET).'), 502],
    ['Salesforce is down for maintenance', apiRequestError(503, 'Salesforce returned an error page instead of a response'), 503],
    ['the token could not be refreshed right now', new TransientRefreshError(), 502],
    ['the request fails before a response', new TypeError('terminated'), 400],
  ])('reports the failure without marking the org as expired when %s', async (_description, error, status) => {
    mocks.identity.mockRejectedValue(error);

    const response = await checkOrgHealth();

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: true, message: error.message });
    expect(mocks.updateSalesforceOrg_UNSAFE).not.toHaveBeenCalled();
  });

  it.each([
    ['the refresh token was rejected', apiRequestError(403, ERROR_MESSAGES.SFDC_EXPIRED_TOKEN), 401],
    ['the session is refused', apiRequestError(401, 'Session expired or invalid'), 401],
    ['access is forbidden', apiRequestError(403, 'Bad_OAuth_Token'), 401],
  ])('marks the org as expired when %s', async (_description, error, status) => {
    mocks.identity.mockRejectedValue(error);

    const response = await checkOrgHealth();

    expect(response.status).toBe(status);
    expect(mocks.updateSalesforceOrg_UNSAFE).toHaveBeenCalledWith('org-1', { connectionError: ERROR_MESSAGES.SFDC_EXPIRED_TOKEN });
  });

  it('clears an earlier connection error once the org responds', async () => {
    const response = await checkOrgHealth(ERROR_MESSAGES.SFDC_EXPIRED_TOKEN);

    expect(response.status).toBe(200);
    expect(mocks.updateSalesforceOrg_UNSAFE).toHaveBeenCalledWith('org-1', { connectionError: null });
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
