import { ApiRequestError } from '@jetstream/salesforce-api';
import { ERROR_MESSAGES, HTTP } from '@jetstream/shared/constants';
import { describe, expect, it, vi } from 'vitest';
import { getOrgSessionId, updateAccessTokens, updateSalesforceOrg_UNSAFE } from '../../services/persistence.service';
import { getOrgFromHeaderOrQuery, handleErrorResponse } from '../route.utils';

vi.mock('electron-log', () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../config/environment', () => ({ ENV: { SFDC_API_VERSION: '64.0', DESKTOP_SFDC_CLIENT_ID: 'client-id' } }));
vi.mock('../../services/persistence.service', () => ({
  getOrgSessionId: vi.fn(() => 'session-a'),
  decryptTokenPortable: () => 'access-token refresh-token',
  getSalesforceOrgById: (uniqueId: string) =>
    uniqueId === 'org-1'
      ? {
          uniqueId,
          accessToken: 'encrypted-token',
          instanceUrl: 'https://acme.my.salesforce.com',
          userId: '005000000000001',
          organizationId: '00D000000000001',
          apiVersion: '60.0',
        }
      : undefined,
  updateAccessTokens: vi.fn(),
  updateSalesforceOrg_UNSAFE: vi.fn(),
}));

function buildRequest({ headers = {}, query = {} }: { headers?: Record<string, string>; query?: Record<string, string> }) {
  return new Request(`https://desktop.test/api/query?${new URLSearchParams(query)}`, { headers });
}

function getConnection(request: Request) {
  return getOrgFromHeaderOrQuery(request, HTTP.HEADERS.X_SFDC_ID, HTTP.HEADERS.X_SFDC_API_VERSION);
}

/**
 * The version is interpolated into every Salesforce request path (`/services/data/v{version}/...`), so the
 * override gets the same treatment as on the web server.
 */
describe('getOrgFromHeaderOrQuery api version override', () => {
  it.each(['66.0', 'v66.0'])('builds the connection with the bare version number for "%s"', (apiVersion) => {
    const result = getConnection(
      buildRequest({ headers: { [HTTP.HEADERS.X_SFDC_ID]: 'org-1', [HTTP.HEADERS.X_SFDC_API_VERSION]: apiVersion } }),
    );

    expect(result?.jetstreamConn.sessionInfo.apiVersion).toBe('66.0');
  });

  it('strips the prefix from a version sent in the query string', () => {
    const result = getConnection(
      buildRequest({ query: { [HTTP.HEADERS.X_SFDC_ID]: 'org-1', [HTTP.HEADERS.X_SFDC_API_VERSION]: 'v66.0' } }),
    );

    expect(result?.jetstreamConn.sessionInfo.apiVersion).toBe('66.0');
  });

  it('uses the version stored on the org when there is no override', () => {
    const result = getConnection(buildRequest({ headers: { [HTTP.HEADERS.X_SFDC_ID]: 'org-1' } }));

    expect(result?.jetstreamConn.sessionInfo.apiVersion).toBe('60.0');
  });

  it.each(['66.0/../../data/v66.0/query?q=', '../66.0', 'vv66.0', '66', '66.0#', 'latest'])('refuses the version "%s"', (apiVersion) => {
    const request = buildRequest({ headers: { [HTTP.HEADERS.X_SFDC_ID]: 'org-1', [HTTP.HEADERS.X_SFDC_API_VERSION]: apiVersion } });

    expect(() => getConnection(request)).toThrow('Invalid Salesforce API version');
  });

  it('refuses a path-altering version sent in the query string', () => {
    const request = buildRequest({ query: { [HTTP.HEADERS.X_SFDC_ID]: 'org-1', [HTTP.HEADERS.X_SFDC_API_VERSION]: '66.0/../../x' } });

    expect(() => getConnection(request)).toThrow('Invalid Salesforce API version');
  });
});

it('discards a refresh completed after switching desktop accounts', async () => {
  const fakeFetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ message: 'Session expired or invalid' }, { status: 401 }))
    .mockImplementationOnce(async () => {
      vi.mocked(getOrgSessionId).mockReturnValue('session-b');
      return Response.json({ access_token: 'rotated', refresh_token: 'rotated-refresh' });
    });
  vi.stubGlobal('fetch', fakeFetch);
  try {
    const result = getConnection(buildRequest({ headers: { [HTTP.HEADERS.X_SFDC_ID]: 'org-1' } }));
    const connection = result!.jetstreamConn;
    await expect(connection.apiRequest({ url: '/services/data/v60.0', sessionInfo: connection.sessionInfo })).rejects.toThrow();
    expect(fakeFetch).toHaveBeenCalledTimes(2);
    expect(updateAccessTokens).not.toHaveBeenCalled();
    expect(updateSalesforceOrg_UNSAFE).not.toHaveBeenCalled();
    expect(connection.sessionInfo.accessToken).toBe('access-token');
  } finally {
    vi.unstubAllGlobals();
    vi.mocked(getOrgSessionId).mockReset();
  }
});

it('discards a refresh completed after the account signed out', async () => {
  const fakeFetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ message: 'Session expired or invalid' }, { status: 401 }))
    .mockImplementationOnce(async () => {
      vi.mocked(getOrgSessionId).mockReturnValue(undefined);
      return Response.json({ access_token: 'rotated', refresh_token: 'rotated-refresh' });
    });
  vi.stubGlobal('fetch', fakeFetch);
  try {
    const result = getConnection(buildRequest({ headers: { [HTTP.HEADERS.X_SFDC_ID]: 'org-1' } }));
    const connection = result!.jetstreamConn;
    await expect(connection.apiRequest({ url: '/services/data/v60.0', sessionInfo: connection.sessionInfo })).rejects.toThrow();
    expect(fakeFetch).toHaveBeenCalledTimes(2);
    expect(updateAccessTokens).not.toHaveBeenCalled();
    expect(updateSalesforceOrg_UNSAFE).not.toHaveBeenCalled();
    expect(connection.sessionInfo.accessToken).toBe('access-token');
  } finally {
    vi.unstubAllGlobals();
    vi.mocked(getOrgSessionId).mockReset();
  }
});

describe('handleErrorResponse', () => {
  const createError = (status: number, code?: string, message = 'message') =>
    new ApiRequestError(message, new Response(null, { status }), code);

  it.each([400, 403, 404, 429, 500, 502, 503])('passes on the status and code of Salesforce (%i)', async (status) => {
    const response = handleErrorResponse(createError(status, 'SOME_CODE'));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: true, message: 'message', data: { code: 'SOME_CODE' } });
    expect(response.headers.get(HTTP.HEADERS.X_SFDC_ORG_CONNECTION_ERROR)).toBeNull();
  });

  it('answers 400 without a code for anything else', async () => {
    for (const error of [new Error('message'), createError(304), Object.assign(new Error('message'), { status: 500 })]) {
      const response = handleErrorResponse(error);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: true, message: 'message' });
    }
  });

  it.each([ERROR_MESSAGES.SFDC_EXPIRED_TOKEN, ERROR_MESSAGES.SFDC_EXPIRED_SESSION])(
    'marks an expired connection as a 401 (%s)',
    (message) => {
      const response = handleErrorResponse(createError(400, undefined, message), { 'X-Other': '1' });
      expect(response.status).toBe(401);
      expect(response.headers.get(HTTP.HEADERS.X_SFDC_ORG_CONNECTION_ERROR)).toBe(ERROR_MESSAGES.SFDC_EXPIRED_TOKEN);
      expect(response.headers.get('X-Other')).toBe('1');
    },
  );
});
