import { HTTP } from '@jetstream/shared/constants';
import { describe, expect, it, vi } from 'vitest';
import { getOrgDpopSigner } from '../../services/dpop.service';
import {
  decryptTokenPortable,
  getOrgDpop,
  getOrgSessionId,
  updateAccessTokens,
  updateSalesforceOrg_UNSAFE,
} from '../../services/persistence.service';
import { getOrgFromHeaderOrQuery } from '../route.utils';

vi.mock('electron-log', () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../config/environment', () => ({ ENV: { SFDC_API_VERSION: '64.0', DESKTOP_SFDC_CLIENT_ID: 'client-id' } }));
vi.mock('../../services/dpop.service', () => ({ getOrgDpopSigner: vi.fn(() => undefined) }));
vi.mock('../../services/persistence.service', () => ({
  getOrgSessionId: vi.fn(() => 'session-a'),
  decryptTokenPortable: vi.fn(() => 'access-token refresh-token'),
  getOrgDpop: vi.fn(() => null),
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

it('signs requests and the token refresh for an org whose tokens are DPoP-bound', async () => {
  const createProof = vi.fn(async ({ url }: { url: string }) => `proof:${new URL(url).pathname}`);
  vi.mocked(getOrgDpopSigner).mockReturnValueOnce({ createProof, getNonce: () => 'nonce', setNonce: vi.fn() });
  const fakeFetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json([{ errorCode: 'INVALID_AUTH_HEADER' }], { status: 401 }))
    .mockResolvedValueOnce(Response.json({ access_token: 'rotated', refresh_token: 'rotated-refresh' }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal('fetch', fakeFetch);
  try {
    const connection = getConnection(buildRequest({ headers: { [HTTP.HEADERS.X_SFDC_ID]: 'org-1' } }))!.jetstreamConn;
    await connection.apiRequest({ url: '/services/data/v60.0', sessionInfo: connection.sessionInfo });

    const [[, firstRequest], [refreshUrl, refreshRequest], [, retriedRequest]] = fakeFetch.mock.calls;
    expect(firstRequest.headers).toMatchObject({ Authorization: 'DPoP access-token', DPoP: 'proof:/services/data/v60.0' });
    expect(firstRequest.headers).not.toHaveProperty(HTTP.HEADERS.X_SFDC_Session);
    expect(refreshUrl).toBe('https://acme.my.salesforce.com/services/oauth2/token');
    expect(refreshRequest.headers).toMatchObject({ DPoP: 'proof:/services/oauth2/token' });
    expect(retriedRequest.headers).toMatchObject({ Authorization: 'DPoP rotated' });
    expect(updateAccessTokens).toHaveBeenCalledWith('org-1', { accessToken: 'rotated', refreshToken: 'rotated-refresh' });
  } finally {
    vi.unstubAllGlobals();
    vi.mocked(updateAccessTokens).mockClear();
  }
});

it.each([
  ['succeeds', () => Response.json({ access_token: 'rotated', refresh_token: 'rotated-refresh' })],
  ['is refused', () => Response.json({ error: 'invalid_grant' }, { status: 400 })],
])('leaves an org that was reconnected with a new key alone when an earlier refresh %s', async (_description, getRefreshResponse) => {
  const fakeFetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ message: 'Session expired or invalid' }, { status: 401 }))
    .mockImplementationOnce(async () => {
      vi.mocked(getOrgDpop).mockReturnValue('new-key');
      vi.mocked(decryptTokenPortable).mockReturnValue('reconnected-token reconnected-refresh');
      return getRefreshResponse();
    });
  vi.stubGlobal('fetch', fakeFetch);
  try {
    const connection = getConnection(buildRequest({ headers: { [HTTP.HEADERS.X_SFDC_ID]: 'org-1' } }))!.jetstreamConn;
    await expect(connection.apiRequest({ url: '/services/data/v60.0', sessionInfo: connection.sessionInfo })).rejects.toThrow();
    expect(fakeFetch).toHaveBeenCalledTimes(2);
    expect(updateAccessTokens).not.toHaveBeenCalled();
    expect(updateSalesforceOrg_UNSAFE).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.mocked(getOrgDpop).mockReset();
    vi.mocked(decryptTokenPortable).mockReset();
  }
});

it('uses the tokens of a bearer reconnect instead of overwriting them with an earlier refresh', async () => {
  const fakeFetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ message: 'Session expired or invalid' }, { status: 401 }))
    .mockImplementationOnce(async () => {
      vi.mocked(decryptTokenPortable).mockReturnValue('reconnected-token reconnected-refresh');
      return Response.json({ access_token: 'rotated', refresh_token: 'rotated-refresh' });
    })
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal('fetch', fakeFetch);
  try {
    const connection = getConnection(buildRequest({ headers: { [HTTP.HEADERS.X_SFDC_ID]: 'org-1' } }))!.jetstreamConn;
    await connection.apiRequest({ url: '/services/data/v60.0', sessionInfo: connection.sessionInfo });
    expect(updateAccessTokens).not.toHaveBeenCalled();
    expect(fakeFetch.mock.calls[2][1].headers).toMatchObject({ Authorization: 'Bearer reconnected-token' });
  } finally {
    vi.unstubAllGlobals();
    vi.mocked(decryptTokenPortable).mockReset();
  }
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
