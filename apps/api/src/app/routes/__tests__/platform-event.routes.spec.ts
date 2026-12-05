import express from 'express';
import { connect, type AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import platformEventRoutes from '../platform-event.routes';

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

  it('rejects dot-segment paths that would escape the CometD path', async () => {
    const baseUrl = await startServer();
    const { port, hostname } = new URL(baseUrl);
    // fetch() normalizes dot-segments client-side, so send the raw request target over a socket
    const rawTarget = '/platform-event/../../services/data/v64.0/sobjects/Account';
    const rawResponse = await new Promise<string>((resolve) => {
      const socket = connect(Number(port), hostname, () => {
        socket.write(`GET ${rawTarget} HTTP/1.1\r\nHost: ${hostname}\r\nConnection: close\r\n\r\n`);
      });
      let data = '';
      socket.on('data', (chunk) => (data += chunk));
      socket.on('end', () => resolve(data));
    });

    expect(rawResponse).toContain('400');
    expect(mocks.proxyRequests).toHaveLength(0);
  });
});
