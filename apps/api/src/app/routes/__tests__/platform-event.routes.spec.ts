import express from 'express';
import https from 'https';
import { connect, type AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import platformEventRoutes from '../platform-event.routes';
import { getOrgFromHeaderOrQuery } from '../route.middleware';

const mocks = vi.hoisted(() => ({
  proxyRequests: [] as Array<import('node:stream').PassThrough & { destroy: ReturnType<typeof vi.fn> }>,
  logger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  onOrgLookup: async () => undefined,
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: {
    JETSTREAM_CLIENT_URL: 'http://localhost:4200',
    JETSTREAM_SERVER_URL: 'http://localhost:3333',
    SFDC_API_VERSION: '64.0',
  },
  getLogger: () => mocks.logger,
}));

vi.mock('../route.middleware', () => ({
  checkAuth: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
  getOrgFromHeaderOrQuery: vi.fn(async () => {
    await mocks.onOrgLookup();
    return { jetstreamConn: { sessionInfo: { instanceUrl: 'https://example.my.salesforce.com', accessToken: 'token' } } };
  }),
}));

// A CometD long-poll: Salesforce accepts the request and holds it open without responding
vi.mock('https', () => ({
  default: {
    request: vi.fn(() => {
      const proxyRequest = new PassThrough();
      vi.spyOn(proxyRequest, 'destroy');
      mocks.proxyRequests.push(proxyRequest as (typeof mocks.proxyRequests)[number]);
      return proxyRequest;
    }),
  },
}));

describe('platform-event proxy', () => {
  let server: ReturnType<express.Express['listen']> | undefined;

  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
    server = undefined;
    mocks.proxyRequests.length = 0;
    mocks.onOrgLookup = async () => undefined;
    vi.clearAllMocks();
  });

  async function startServer() {
    const app = express();
    app.use('/platform-event', platformEventRoutes);
    server = app.listen(0);
    await new Promise((resolve) => server?.once('listening', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/platform-event/connect`;
  }

  it('destroys the upstream long-poll when the client disconnects before Salesforce responds', async () => {
    const url = await startServer();

    const abortController = new AbortController();
    const response = fetch(url, { method: 'POST', body: '[]', signal: abortController.signal });
    await vi.waitFor(() => expect(mocks.proxyRequests).toHaveLength(1));
    abortController.abort();

    await expect(response).rejects.toThrow();
    await vi.waitFor(() => expect(mocks.proxyRequests[0].destroy).toHaveBeenCalled());
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('does not start a long-poll when the client disconnects during the org lookup', async () => {
    const url = await startServer();
    const abortController = new AbortController();
    let resolveLookupFinished: () => void = () => undefined;
    const isLookupFinished = new Promise<void>((resolve) => {
      resolveLookupFinished = resolve;
    });
    mocks.onOrgLookup = async () => {
      abortController.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
      resolveLookupFinished();
    };

    await expect(fetch(url, { method: 'POST', body: '[]', signal: abortController.signal })).rejects.toThrow();
    await isLookupFinished;
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(mocks.proxyRequests).toHaveLength(0);
  });

  /** fetch() normalizes the request target client-side, so send it raw over a socket */
  async function sendRawRequest(baseUrl: string, rawTarget: string) {
    const { port, hostname } = new URL(baseUrl);
    return await new Promise<string>((resolve) => {
      const socket = connect(Number(port), hostname, () => {
        socket.write(`POST ${rawTarget} HTTP/1.1\r\nHost: ${hostname}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      socket.on('data', (chunk) => (data += chunk));
      socket.on('end', () => resolve(data));
      socket.on('close', () => resolve(data));
    });
  }

  function getForwardedUrl() {
    const forwardedUrl = vi.mocked(https.request).mock.calls[0][0];
    expect(forwardedUrl).toBeInstanceOf(URL);
    return forwardedUrl as URL;
  }

  // Exactly what the web client sends: cometd is configured with `appendMessageTypeToURL: false` and
  // `${serverUrl}/platform-event?X-SFDC-ID=<org>` (platform-event-monitor.utils.ts), so there is no path after the mount
  it('forwards the request the web client sends to the bare CometD endpoint', async () => {
    const baseUrl = await startServer();
    const abortController = new AbortController();
    const response = fetch(new URL(`/platform-event?X-SFDC-ID=${encodeURIComponent('00D000000000001EAA-005000000000001AAA')}`, baseUrl), {
      method: 'POST',
      body: '[{"channel":"/meta/handshake"}]',
      headers: { 'content-type': 'application/json;charset=UTF-8', 'X-SFDC-API-VERSION': '64.0' },
      signal: abortController.signal,
    });
    await vi.waitFor(() => expect(mocks.proxyRequests).toHaveLength(1));

    const forwardedUrl = getForwardedUrl();
    expect(forwardedUrl.origin).toBe('https://example.my.salesforce.com');
    expect(forwardedUrl.pathname).toBe('/cometd/64.0');
    expect(forwardedUrl.searchParams.get('X-SFDC-ID')).toBe('00D000000000001EAA-005000000000001AAA');

    abortController.abort();
    await expect(response).rejects.toThrow();
  });

  it('forwards a sub-path of the CometD endpoint', async () => {
    const baseUrl = await startServer();
    const abortController = new AbortController();
    const response = fetch(baseUrl, { method: 'POST', body: '[]', signal: abortController.signal });
    await vi.waitFor(() => expect(mocks.proxyRequests).toHaveLength(1));

    expect(getForwardedUrl().pathname).toBe('/cometd/64.0/connect');

    abortController.abort();
    await expect(response).rejects.toThrow();
  });

  it.each([
    ['dot segments', '/platform-event/../../services/data/v64.0/sobjects/Account'],
    ['dot segments on the bare endpoint', '/platform-event/..'],
    ['encoded dot segments', '/platform-event/%2e%2e/%2E%2E/services/data/v64.0/sobjects/Account'],
    ['mixed encoded dot segments', '/platform-event/.%2e/%2e./services/data/v64.0/sobjects/Account'],
    ['encoded slashes hiding dot segments', '/platform-event/..%2f..%2fservices/data/v64.0/sobjects/Account'],
    ['encoded backslashes hiding dot segments', '/platform-event/..%5C..%5Cservices/data/v64.0/sobjects/Account'],
    ['path parameters', '/platform-event/..;/..;/services/data/v64.0/sobjects/Account'],
    ['encoded path parameters', '/platform-event/..%3b/..%3B/services/data/v64.0/sobjects/Account'],
    ['a path parameter on a CometD path', '/platform-event/connect;a=b'],
    ['double-encoded separators', '/platform-event/..%252f..%252fservices/data/v64.0/sobjects/Account'],
    ['backslash separators', '/platform-event\\..\\..\\services\\data\\v64.0\\sobjects\\Account'],
    ['backslash dot segments', '/platform-event/..\\..\\services/data/v64.0/sobjects/Account'],
    ['a sibling path sharing the prefix', '/platform-event/../64.01/connect'],
    ['a different version', '/platform-event/../65.0/connect'],
    ['dot segments hidden behind a double slash', '/platform-event//../../../services/data/v64.0/sobjects/Account'],
    ['a mount path in another case', '/PLATFORM-EVENT/../../services/data/v64.0/sobjects/Account'],
    ['a mount path in another case with the real mount in the query', '/Platform-Event?next=/platform-event'],
    ['dot segments followed by a query string', '/platform-event/../../services/data/v64.0/query?q=SELECT+Id+FROM+User'],
  ])('rejects %s', async (_description, rawTarget) => {
    const baseUrl = await startServer();

    const rawResponse = await sendRawRequest(baseUrl, rawTarget);

    // 404 when express never matches the mount (backslash straight after it), 400 from the path check otherwise
    expect(rawResponse).toMatch(/^HTTP\/1\.1 (400|404) /);
    expect(mocks.proxyRequests).toHaveLength(0);
    expect(https.request).not.toHaveBeenCalled();
  });

  it.each([
    ['a query string that looks like a traversal', '/platform-event?X-SFDC-ID=x&next=/../../services/data', '/cometd/64.0'],
    ['a semicolon in the query string', '/platform-event?X-SFDC-ID=x;y%3B%25', '/cometd/64.0'],
    ['a double slash that stays under the endpoint', '/platform-event//connect', '/cometd/64.0//connect'],
    ['dot segments that resolve back under the endpoint', '/platform-event/a/../connect', '/cometd/64.0/connect'],
  ])('forwards the normalized URL for %s', async (_description, rawTarget, expectedPathname) => {
    const baseUrl = await startServer();

    void sendRawRequest(baseUrl, rawTarget);
    await vi.waitFor(() => expect(mocks.proxyRequests).toHaveLength(1));

    const forwardedUrl = getForwardedUrl();
    expect(forwardedUrl.origin).toBe('https://example.my.salesforce.com');
    expect(forwardedUrl.pathname).toBe(expectedPathname);
  });

  it('returns 400, not 500, when the upstream URL cannot be parsed', async () => {
    vi.mocked(getOrgFromHeaderOrQuery).mockResolvedValueOnce({
      jetstreamConn: { sessionInfo: { instanceUrl: 'not a url', accessToken: 'token' } },
    } as unknown as Awaited<ReturnType<typeof getOrgFromHeaderOrQuery>>);
    const baseUrl = await startServer();

    const response = await fetch(new URL('/platform-event?X-SFDC-ID=x', baseUrl), { method: 'POST', body: '[]' });

    expect(response.status).toBe(400);
    expect(mocks.proxyRequests).toHaveLength(0);
  });
});
