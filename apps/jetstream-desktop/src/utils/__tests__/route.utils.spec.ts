import { HTTP } from '@jetstream/shared/constants';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getOrgSessionId, updateAccessTokens, updateSalesforceOrg_UNSAFE } from '../../services/persistence.service';
import { getOrgFromHeaderOrQuery } from '../route.utils';

vi.mock('electron-log', () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const mockEnv = vi.hoisted(() => ({
  SFDC_API_VERSION: '64.0',
  DESKTOP_SFDC_CLIENT_ID: 'client-id',
  DESKTOP_SFDC_ECA_CLIENT_ID: 'eca-client-id' as string | undefined,
}));
/** What a reconnect stored for an org since its connection was built */
const reconnectedOrgs = vi.hoisted(() => new Map<string, { accessToken: string; oauthClient: string }>());
vi.mock('../../config/environment', () => ({ ENV: mockEnv }));
vi.mock('../../services/persistence.service', () => ({
  getOrgSessionId: vi.fn(() => 'session-a'),
  decryptTokenPortable: (token: string) => (token === 'encrypted-token' ? 'access-token refresh-token' : token),
  getSalesforceOrgById: (uniqueId: string) => {
    const oauthClientByOrg: Record<string, string | undefined> = {
      'org-1': undefined,
      'org-eca': 'ECA',
      'org-connected-app': 'CONNECTED_APP',
    };
    return uniqueId in oauthClientByOrg
      ? {
          uniqueId,
          accessToken: 'encrypted-token',
          instanceUrl: 'https://acme.my.salesforce.com',
          userId: '005000000000001',
          organizationId: '00D000000000001',
          apiVersion: '60.0',
          oauthClient: oauthClientByOrg[uniqueId],
          ...reconnectedOrgs.get(uniqueId),
        }
      : undefined;
  },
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

describe('Salesforce OAuth client per org', () => {
  it.each([
    ['org-1', 'client-id'],
    ['org-connected-app', 'client-id'],
    ['org-eca', 'eca-client-id'],
  ])('refreshes %s with %s', (uniqueId, expectedClientId) => {
    const result = getConnection(buildRequest({ headers: { [HTTP.HEADERS.X_SFDC_ID]: uniqueId } }));
    expect(result?.jetstreamConn.sessionInfo.sfdcClientId).toBe(expectedClientId);
  });

  it('refuses to fall back to the connected app for an external client app org when none is configured', () => {
    const configuredEcaClientId = mockEnv.DESKTOP_SFDC_ECA_CLIENT_ID;
    mockEnv.DESKTOP_SFDC_ECA_CLIENT_ID = '';
    try {
      expect(() => getConnection(buildRequest({ headers: { [HTTP.HEADERS.X_SFDC_ID]: 'org-eca' } }))).toThrow(
        'not configured to connect with the external client app',
      );
    } finally {
      mockEnv.DESKTOP_SFDC_ECA_CLIENT_ID = configuredEcaClientId;
    }
  });
});

describe('refreshing an org that was switched to the other app', () => {
  const expiredSession = () => Response.json({ message: 'Session expired or invalid' }, { status: 401 });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    reconnectedOrgs.clear();
  });

  function buildConnection() {
    const connection = getConnection(buildRequest({ headers: { [HTTP.HEADERS.X_SFDC_ID]: 'org-1' } }))!.jetstreamConn;
    return { connection, request: () => connection.apiRequest({ url: '/services/data/v60.0', sessionInfo: connection.sessionInfo }) };
  }

  it('uses the reconnected tokens when the switch revoked the refresh token a refresh was using', async () => {
    const fakeFetch = vi
      .fn()
      .mockResolvedValueOnce(expiredSession())
      .mockImplementationOnce(async () => {
        reconnectedOrgs.set('org-1', { accessToken: 'eca-access eca-refresh', oauthClient: 'ECA' });
        return Response.json({ error: 'invalid_grant', error_description: 'token revoked' }, { status: 400 });
      })
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fakeFetch);
    const { connection, request } = buildConnection();

    await expect(request()).resolves.toEqual({ ok: true });

    expect(connection.sessionInfo.accessToken).toBe('eca-access');
    expect(updateSalesforceOrg_UNSAFE).not.toHaveBeenCalled();
    expect(updateAccessTokens).not.toHaveBeenCalled();
  });

  it('still marks the org expired when a refresh fails and it was not reconnected', async () => {
    const fakeFetch = vi
      .fn()
      .mockResolvedValueOnce(expiredSession())
      .mockResolvedValueOnce(Response.json({ error: 'invalid_grant', error_description: 'expired' }, { status: 400 }));
    vi.stubGlobal('fetch', fakeFetch);

    await expect(buildConnection().request()).rejects.toThrow();

    expect(updateSalesforceOrg_UNSAFE).toHaveBeenCalledWith('org-1', { connectionError: expect.any(String) });
  });

  it('refreshes with the new app once the tokens it adopted expire as well', async () => {
    const fakeFetch = vi
      .fn()
      .mockResolvedValueOnce(expiredSession())
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(expiredSession())
      .mockResolvedValueOnce(Response.json({ access_token: 'eca-access-2' }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fakeFetch);
    const { request } = buildConnection();
    reconnectedOrgs.set('org-1', { accessToken: 'eca-access eca-refresh', oauthClient: 'ECA' });

    await request();
    await request();

    const [, tokenRequest] = fakeFetch.mock.calls[3];
    expect(new URLSearchParams(String(tokenRequest.body)).get('client_id')).toBe('eca-client-id');
    expect(updateAccessTokens).toHaveBeenCalledWith('org-1', { accessToken: 'eca-access-2', refreshToken: 'eca-refresh' });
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
