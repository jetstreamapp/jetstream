import { HTTP } from '@jetstream/shared/constants';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appOn: vi.fn(),
  whenReady: vi.fn(),
  createWindow: vi.fn(),
  onBeforeSendHeaders: vi.fn(),
  onHeadersReceived: vi.fn(),
  protocolHandle: vi.fn(),
  streamDownload: vi.fn(),
  OrgFileReadError: class extends Error {},
  initApiConnection: vi.fn(() => ({ jetstreamConn: { sessionInfo: { accessToken: 'org-token' } } })),
  getAppData: vi.fn(() => ({ accessToken: 'desktop-token', deviceId: 'device' })),
  getSalesforceOrgById: vi.fn((id: string) => (id === 'org' ? { instanceUrl: 'https://acme.my.salesforce.com' } : undefined)),
  getStreamingAccessToken: vi.fn(
    (_uniqueId: string, jetstreamConn: { sessionInfo: { accessToken: string } }): string | Promise<string> =>
      jetstreamConn.sessionInfo.accessToken,
  ),
  invalidateStreamingSession: vi.fn(),
  serverUrl: 'https://desktop.test',
}));

vi.mock('electron', () => ({
  app: { on: mocks.appOn, whenReady: mocks.whenReady },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: mocks.protocolHandle },
  net: { fetch: vi.fn() },
  session: { defaultSession: { webRequest: mocks } },
}));
vi.mock('electron-log', () => ({ default: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../config/environment', () => ({
  get SERVER_URL() {
    return new URL(mocks.serverUrl);
  },
  ENV: { CLIENT_URL: 'app://jetstream/client/index.html' },
}));
vi.mock('../../browser/browser', () => ({ Browser: { create: mocks.createWindow } }));
vi.mock('../../utils/utils', () => ({ getCspPolicy: () => 'csp' }));
vi.mock('../../utils/route.utils', () => ({ initApiConnection: mocks.initApiConnection }));
vi.mock('../../utils/request-headers.utils', () => ({
  getDesktopRequestHeaders: ({ accessToken, deviceId }: { accessToken: string; deviceId: string }) => ({
    headers: { Authorization: `Bearer ${accessToken}`, [HTTP.HEADERS.X_EXT_DEVICE_ID]: deviceId },
  }),
}));
vi.mock('../download-progress.service', () => ({}));
vi.mock('../persistence.service', () => ({
  getAppData: mocks.getAppData,
  OrgFileReadError: mocks.OrgFileReadError,
  getSalesforceOrgById: mocks.getSalesforceOrgById,
}));

vi.mock('../streaming-session.service', () => ({
  getStreamingAccessToken: mocks.getStreamingAccessToken,
  invalidateStreamingSession: mocks.invalidateStreamingSession,
}));

async function registerHandlers(serverUrl = 'https://desktop.test') {
  mocks.serverUrl = serverUrl;
  vi.resetModules();
  const { registerWebRequestHandlers } = await import('../protocol.service');
  registerWebRequestHandlers();
}

function request(url: string, method = 'GET') {
  const callback = vi.fn();
  mocks.onBeforeSendHeaders.mock.lastCall![1]({ url, method, requestHeaders: { Accept: '*/*' } }, callback);
  return callback.mock.calls[0][0];
}

function response(url: string, statusCode = 200, extraHeaders: Record<string, string[]> = {}) {
  const callback = vi.fn();
  mocks.onHeadersReceived.mock.lastCall![0]({ url, statusCode, responseHeaders: { Test: ['ok'], ...extraHeaders } }, callback);
  return callback.mock.calls[0][0];
}

const sfQuery = `?${HTTP.HEADERS.X_SFDC_ID}=org`;
const cometd = `https://acme.my.salesforce.com/cometd/66.0${sfQuery}`;

describe('desktop credential routing', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await registerHandlers();
  });

  it.each(['https://desktop.test:443/socket.io/?transport=polling', 'wss://desktop.test/socket.io/?transport=websocket'])(
    'authenticates the configured socket endpoint %s',
    (url) => {
      expect(request(url).requestHeaders).toEqual({
        Accept: '*/*',
        Authorization: 'Bearer desktop-token',
        [HTTP.HEADERS.X_EXT_DEVICE_ID]: 'device',
      });
      expect(response(url).responseHeaders['Access-Control-Allow-Origin']).toEqual(['app://jetstream']);
      expect(mocks.initApiConnection).not.toHaveBeenCalled();
    },
  );

  it('waits for a streaming session when the org needs one and sends that instead of the access token', async () => {
    mocks.getStreamingAccessToken.mockReturnValueOnce(Promise.resolve('streaming-session'));
    const callback = vi.fn();
    mocks.onBeforeSendHeaders.mock.lastCall![1]({ url: cometd, method: 'POST', requestHeaders: { Accept: '*/*' } }, callback);

    expect(callback).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(callback).toHaveBeenCalled());
    expect(callback).toHaveBeenCalledWith({ requestHeaders: { Accept: '*/*', Authorization: 'Bearer streaming-session' } });
  });

  it('cancels the streaming request when no session could be started', async () => {
    mocks.getStreamingAccessToken.mockReturnValueOnce(Promise.reject(new Error('no session')));
    const callback = vi.fn();
    mocks.onBeforeSendHeaders.mock.lastCall![1]({ url: cometd, method: 'POST', requestHeaders: { Accept: '*/*' } }, callback);

    await vi.waitFor(() => expect(callback).toHaveBeenCalledWith({ cancel: true }));
  });

  it('drops the streaming session when Salesforce refuses it', () => {
    response(cometd, 401);
    expect(mocks.invalidateStreamingSession).toHaveBeenCalledWith('org');

    mocks.invalidateStreamingSession.mockClear();
    response(cometd, 200);
    expect(mocks.invalidateStreamingSession).not.toHaveBeenCalled();
  });

  it('sends only Salesforce credentials to the selected org even if the query mentions Socket.IO', () => {
    const url = `${cometd}&route=/socket.io/`;
    expect(request(url).requestHeaders).toEqual({ Accept: '*/*', Authorization: 'Bearer org-token' });
    expect(response(url).responseHeaders['Access-Control-Allow-Origin']).toEqual(['app://jetstream']);
    expect(mocks.getAppData).not.toHaveBeenCalled();
  });

  it.each([
    'https://desktop.test:8443/socket.io/',
    'http://desktop.test/socket.io/',
    'ws://desktop.test/socket.io/',
    'wss://desktop.test:8443/socket.io/',
    'https://desktop.test/socket.io/other',
    'https://other.test/socket.io/',
    `https://other.my.salesforce.com/cometd/66.0${sfQuery}`,
    `https://acme.my.salesforce.com:8443/cometd/66.0${sfQuery}`,
    `http://acme.my.salesforce.com/cometd/66.0${sfQuery}`,
    `https://acme.my.salesforce.com/cometd/socket.io/${sfQuery}`,
    'https://acme.my.salesforce.com/cometd/66.0',
    `${cometd}-unknown`,
  ])('adds no credentials or CORS grant for %s', (url) => {
    expect(request(url)).toEqual({ requestHeaders: { Accept: '*/*' } });
    expect(response(url).responseHeaders).toEqual({ Test: ['ok'], 'Content-Security-Policy': ['csp'] });
    expect(mocks.getAppData).not.toHaveBeenCalled();
    expect(mocks.initApiConnection).not.toHaveBeenCalled();
  });

  it('makes the org streaming cookies eligible for cross-site use and leaves other responses alone', () => {
    const setCookie = {
      'set-cookie': [
        'sfproxy-id=abc; Max-Age=3600; HttpOnly',
        't=abc; path=/cometd/; HttpOnly',
        'BAYEUX_BROWSER=abc; path=/cometd/; secure',
        'BrowserId=abc; domain=.salesforce.com; path=/; secure; SameSite=None',
      ],
    };
    expect(response(cometd, 200, setCookie).responseHeaders['set-cookie']).toEqual([
      'sfproxy-id=abc; Max-Age=3600; HttpOnly; Secure; SameSite=None',
      't=abc; path=/cometd/; HttpOnly; Secure; SameSite=None',
      'BAYEUX_BROWSER=abc; path=/cometd/; secure; SameSite=None',
      'BrowserId=abc; domain=.salesforce.com; path=/; secure; SameSite=None',
    ]);

    for (const url of ['https://other.my.salesforce.com/cometd/66.0' + sfQuery, 'https://desktop.test/socket.io/?transport=polling']) {
      expect(response(url, 200, setCookie).responseHeaders['set-cookie']).toEqual(setCookie['set-cookie']);
    }
  });

  it('restricts development polling and WebSockets to the configured localhost port', async () => {
    await registerHandlers('http://localhost:3333');
    for (const scheme of ['http:', 'ws:']) {
      expect(request(`${scheme}//localhost:3333/socket.io/`).requestHeaders.Authorization).toBe('Bearer desktop-token');
      expect(request(`${scheme}//localhost:3334/socket.io/`).requestHeaders.Authorization).toBeUndefined();
    }
  });

  it('grants CORS on the desktop API only at the configured server origin', () => {
    expect(response('https://desktop.test/desktop-app/verify').responseHeaders['Access-Control-Allow-Origin']).toEqual(['app://jetstream']);
    expect(response('https://desktop.test:8443/desktop-app/verify').responseHeaders['Access-Control-Allow-Origin']).toBeUndefined();
  });

  it.each([
    ['https://desktop.test', ['https://desktop.test/socket.io/*', 'wss://desktop.test/socket.io/*']],
    ['http://localhost:3333', ['http://localhost/socket.io/*', 'ws://localhost/socket.io/*']],
  ])('registers the polling and WebSocket filters for %s', async (serverUrl, socketFilters) => {
    await registerHandlers(serverUrl);
    expect(mocks.onBeforeSendHeaders.mock.lastCall![0].urls).toEqual(['https://*.salesforce.com/cometd/*', ...socketFilters]);
  });

  it('answers preflight on eligible endpoints without sending credentials', () => {
    for (const url of [cometd, 'https://desktop.test/socket.io/']) {
      expect(request(url, 'OPTIONS').requestHeaders).toEqual({ Accept: '*/*' });
      const { responseHeaders } = response(url, 204);
      expect(responseHeaders['Access-Control-Allow-Origin']).toEqual(['app://jetstream']);
      expect(responseHeaders['Access-Control-Allow-Credentials']).toEqual(['true']);
    }
  });

  it('allows the Socket.IO extra headers only on the socket preflight', () => {
    const socketHeaders = [HTTP.HEADERS.X_EXT_DEVICE_ID, HTTP.HEADERS.X_SOURCE].map((header) => header.toLowerCase());
    const allowedHeaders = (url: string): string[] =>
      response(url, 204).responseHeaders['Access-Control-Allow-Headers'].map((header: string) => header.toLowerCase());
    expect(allowedHeaders('https://desktop.test/socket.io/')).toEqual(expect.arrayContaining(['authorization', ...socketHeaders]));
    const cometdAllowedHeaders = allowedHeaders(cometd);
    for (const header of socketHeaders) {
      expect(cometdAllowedHeaders).not.toContain(header);
    }
  });

  it('stops redirects from credential endpoints and allows an unrelated redirect', () => {
    for (const status of [301, 302, 303, 307, 308]) {
      expect(response(cometd, status)).toEqual({ cancel: true });
      expect(response('https://desktop.test/socket.io/', status)).toEqual({ cancel: true });
      expect(response('https://desktop.test/unrelated', status).cancel).toBeUndefined();
    }
  });

  it('cancels the request when credentials cannot be loaded', () => {
    mocks.initApiConnection.mockImplementationOnce(() => {
      throw new Error('org store unavailable');
    });
    expect(request(cometd)).toEqual({ cancel: true });
  });

  it('passes the response through without a CORS grant when the org lookup fails', () => {
    mocks.getSalesforceOrgById.mockImplementationOnce(() => {
      throw new Error('org store unavailable');
    });
    expect(response(cometd)).toEqual({ responseHeaders: { Test: ['ok'], 'Content-Security-Policy': ['csp'] } });
  });
});

describe('app protocol file downloads', () => {
  const streamDownloadUrl = (query: Record<string, string>) =>
    `app://jetstream/api/file/stream-download?${new URLSearchParams(query).toString()}`;

  async function handleRequest(url: string): Promise<Response> {
    vi.resetModules();
    const { registerProtocols } = await import('../protocol.service');
    registerProtocols();
    const [, handler] = mocks.protocolHandle.mock.lastCall!;
    return handler({ url });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initApiConnection.mockReturnValue({ jetstreamConn: { org: { streamDownload: mocks.streamDownload } } } as never);
  });

  it('serves Salesforce file bytes as an opaque attachment so they can never render as a page', async () => {
    const htmlUpload = '<script>window.electronAPI.checkAuth()</script>';
    mocks.streamDownload.mockResolvedValue(new Response(htmlUpload).body);

    const response = await handleRequest(
      streamDownloadUrl({ [HTTP.HEADERS.X_SFDC_ID]: 'org', url: '/services/data/v62.0/sobjects/Attachment/00P000000000001/Body' }),
    );

    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-disposition')).toBe('attachment');
    expect(await response.text()).toBe(htmlUpload);
  });

  it.each(['storage', 'stream'])('returns a plain text response for a %s error', async (failure) => {
    if (failure === 'storage') {
      mocks.initApiConnection.mockImplementationOnce(() => {
        throw new mocks.OrgFileReadError('Your saved orgs could not be read.');
      });
    } else {
      mocks.streamDownload.mockRejectedValueOnce(new Error('upstream error'));
    }
    const response = await handleRequest(streamDownloadUrl({ [HTTP.HEADERS.X_SFDC_ID]: 'org', url: '/file' }));
    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.text()).toBe(
      failure === 'storage' ? 'Your saved orgs could not be read.' : 'Unable to download the Salesforce file.',
    );
  });

  it('answers a request it cannot serve as plain text rather than a document', async () => {
    const response = await handleRequest(streamDownloadUrl({ url: '/services/data/v62.0/sobjects/Attachment/00P000000000001/Body' }));

    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('registerFileOpenHandler', () => {
  it('waits for the app to be ready when the file is what launched it', async () => {
    const directory = await fs.mkdtemp(join(tmpdir(), 'jetstream-open-file-'));
    const filePath = join(directory, 'accounts.csv');
    await fs.writeFile(filePath, 'Id\n001');
    let becomeReady: () => void = () => undefined;
    mocks.whenReady.mockReturnValue(new Promise<void>((resolve) => (becomeReady = resolve)));
    const send = vi.fn();
    mocks.createWindow.mockReturnValue({ webContents: { isLoading: () => false, send } });
    const { registerFileOpenHandler } = await import('../protocol.service');
    registerFileOpenHandler();
    const openFile = mocks.appOn.mock.lastCall?.[1];

    const opening = openFile({ preventDefault: vi.fn() }, filePath);
    await Promise.resolve();
    expect(mocks.createWindow).not.toHaveBeenCalled();

    becomeReady();
    await opening;
    expect(send).toHaveBeenCalledWith(
      'action',
      expect.objectContaining({ payload: { fileContent: expect.objectContaining({ filename: 'accounts.csv', extension: '.csv' }) } }),
    );
    await fs.rm(directory, { recursive: true, force: true });
  });
});
