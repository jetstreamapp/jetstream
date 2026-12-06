/**
 * oidc.service.spec.ts replaces oauth4webapi's request functions, so nothing there reaches the fetch wrapper that
 * bounds identity provider requests by time and size. These tests run the real oauth4webapi discovery request through
 * that wrapper against a local HTTP server (the dev/CI path) and through the pinned fetch (the production path).
 */
import * as dns from 'dns/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch as undiciFetch } from 'undici';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { oidcService } from '../oidc.service';

const mocks = vi.hoisted(() => ({
  ENV: { USE_SECURE_COOKIES: false, ALLOW_LOCAL_SSO_IDP: true, JETSTREAM_SERVER_URL: 'http://localhost:3333' },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@jetstream/api-config', () => ({ ENV: mocks.ENV, logger: mocks.logger, getLogger: () => mocks.logger }));
vi.mock('dns/promises', () => ({ resolve4: vi.fn(), resolve6: vi.fn() }));

const mockedDns = vi.mocked(dns);

const OIDC_REQUEST_TIMEOUT_MS = 10_000;
const OIDC_MAX_RESPONSE_BYTES = 512 * 1024;
const SHORTENED_TIMEOUT_MS = 150;

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

describe('OIDC identity provider requests', () => {
  let server: http.Server;
  let origin: string;
  let handler: Handler;
  let requestCount = 0;
  let issuerSequence = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      requestCount++;
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.ENV.ALLOW_LOCAL_SSO_IDP = true;
    requestCount = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A unique issuer per test, so the discovery cache never answers for the server */
  function nextIssuer() {
    return `${origin}/tenant-${++issuerSequence}`;
  }

  function discoveryDocument(issuer: string, extra: Record<string, unknown> = {}) {
    return JSON.stringify({
      issuer,
      authorization_endpoint: `${issuer}/auth`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/jwks`,
      ...extra,
    });
  }

  /** Runs the wrapper with a short deadline, after checking the real one is what the service asks for */
  function shortenRequestDeadline() {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    return vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(SHORTENED_TIMEOUT_MS));
  }

  describe('without pinning (dev/CI)', () => {
    it('returns a normal discovery document', async () => {
      const issuer = nextIssuer();
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(discoveryDocument(issuer));
      };

      const authServer = await oidcService.discoverOidcConfiguration(issuer);

      expect(authServer.token_endpoint).toBe(`${issuer}/token`);
      expect(requestCount).toBe(1);
    });

    it('rebuilds a response that came from the pinned fetch implementation', async () => {
      // Production requests go through the undici package's fetch (see fetchWithPinnedPublicIp), whose Response and
      // Headers are not the global classes the wrapper rebuilds the capped response with. A public address cannot be
      // reached from a test, so the same implementation is put in place of the global fetch instead.
      vi.stubGlobal('fetch', undiciFetch);
      const issuer = nextIssuer();
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(discoveryDocument(issuer));
      };

      try {
        await expect(oidcService.discoverOidcConfiguration(issuer)).resolves.toMatchObject({ issuer, jwks_uri: `${issuer}/jwks` });
        expect(requestCount).toBe(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('accepts a document just under the size cap', async () => {
      const issuer = nextIssuer();
      const document = discoveryDocument(issuer, { padding: 'x'.repeat(OIDC_MAX_RESPONSE_BYTES - 1024) });
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(document);
      };

      await expect(oidcService.discoverOidcConfiguration(issuer)).resolves.toMatchObject({ issuer });
    });

    it('refuses a response whose declared length is over the cap without reading it', async () => {
      const issuer = nextIssuer();
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(OIDC_MAX_RESPONSE_BYTES + 1) });
        res.write('{');
      };

      await expect(oidcService.discoverOidcConfiguration(issuer)).rejects.toThrow('Identity provider response is too large');
    });

    it('stops reading a streamed response once it passes the cap', async () => {
      const issuer = nextIssuer();
      const chunk = Buffer.alloc(64 * 1024, 'x');
      let bytesWritten = 0;
      handler = (_req, res) => {
        // Chunked, so there is no Content-Length to check up front. Would stream forever if nothing stopped it.
        res.writeHead(200, { 'content-type': 'application/json' });
        const writeMore = () => {
          if (res.destroyed) {
            return;
          }
          bytesWritten += chunk.byteLength;
          res.write(chunk, () => setImmediate(writeMore));
        };
        writeMore();
      };

      await expect(oidcService.discoverOidcConfiguration(issuer)).rejects.toThrow('Identity provider response is too large');
      // The connection was dropped shortly after the cap rather than drained
      expect(bytesWritten).toBeLessThan(OIDC_MAX_RESPONSE_BYTES * 20);
    });

    it('gives up on an identity provider that never answers', async () => {
      const issuer = nextIssuer();
      const timeoutSpy = shortenRequestDeadline();
      handler = () => undefined;

      const startedAt = performance.now();
      await expect(oidcService.discoverOidcConfiguration(issuer)).rejects.toThrow(/OIDC discovery failed/);

      expect(timeoutSpy).toHaveBeenCalledWith(OIDC_REQUEST_TIMEOUT_MS);
      expect(performance.now() - startedAt).toBeLessThan(3000);
    });

    it('applies the same deadline to a body that stalls after the headers', async () => {
      const issuer = nextIssuer();
      shortenRequestDeadline();
      handler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"issuer":');
      };

      const startedAt = performance.now();
      await expect(oidcService.discoverOidcConfiguration(issuer)).rejects.toThrow(/OIDC discovery failed/);

      expect(performance.now() - startedAt).toBeLessThan(3000);
    });
  });

  describe('with pinning (production)', () => {
    beforeEach(() => {
      mocks.ENV.ALLOW_LOCAL_SSO_IDP = false;
    });

    it('refuses an issuer that resolves to a private address, without connecting', async () => {
      mockedDns.resolve4.mockResolvedValue(['127.0.0.1']);
      mockedDns.resolve6.mockRejectedValue(new Error('no AAAA'));

      await expect(oidcService.discoverOidcConfiguration('https://rebind-idp.example')).rejects.toThrow(/private or reserved/);

      expect(mockedDns.resolve4).toHaveBeenCalledWith('rebind-idp.example');
      expect(requestCount).toBe(0);
    });

    it('applies the deadline to DNS resolution of the issuer', async () => {
      const timeoutSpy = shortenRequestDeadline();
      // A nameserver that never answers
      mockedDns.resolve4.mockReturnValue(new Promise(() => undefined));
      mockedDns.resolve6.mockReturnValue(new Promise(() => undefined));

      const startedAt = performance.now();
      await expect(oidcService.discoverOidcConfiguration('https://slow-dns-idp.example')).rejects.toThrow(/OIDC discovery failed/);

      expect(timeoutSpy).toHaveBeenCalledWith(OIDC_REQUEST_TIMEOUT_MS);
      expect(mockedDns.resolve4).toHaveBeenCalledWith('slow-dns-idp.example');
      expect(performance.now() - startedAt).toBeLessThan(3000);
    });
  });
});
