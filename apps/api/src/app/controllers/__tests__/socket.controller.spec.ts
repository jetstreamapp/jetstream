/**
 * Coverage for the socket connection auth middleware, which decides how each client authenticates:
 *   - browser extension origins authenticate against the web extension token audience
 *   - the desktop app (identified by the handshake auth payload, or the `X-Source` header on older
 *     clients using the polling transport) authenticates against the desktop token audience
 *   - everything else is a cookie-authenticated browser client and must pass the origin allowlist,
 *     which is the Cross-Site WebSocket Hijacking backstop
 */
import { HTTP, HTTP_SOURCE_DESKTOP } from '@jetstream/shared/constants';
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { io as createClient } from 'socket.io-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeWorkerSocketConnections,
  getSocketConnectionAuthMiddleware,
  initSocketServer,
  registerClusterTokenInvalidation,
  socketRoomForDevice,
} from '../socket.controller';

// vi.mock factories are hoisted above module scope, so anything they reference must be hoisted with them.
const mocks = vi.hoisted(() => ({
  CHROME_EXTENSION_ID: 'chrome-ext-id',
  MOZILLA_EXTENSION_ID: 'mozilla-ext-id',
  AUDIENCE_WEB_EXT: 'https://getjetstream.app/web-extension',
  AUDIENCE_DESKTOP: 'https://getjetstream.app/desktop-app',
  verifyToken: vi.fn(),
  onSessionsRevoked: vi.fn(),
  invalidateCacheForDevice: vi.fn(),
  invalidateCacheForUser: vi.fn(),
  warn: vi.fn(),
  checkUserAgentSimilarity: vi.fn(),
}));

const { CHROME_EXTENSION_ID, MOZILLA_EXTENSION_ID, AUDIENCE_WEB_EXT, AUDIENCE_DESKTOP } = mocks;

vi.mock('@jetstream/api-config', () => ({
  ENV: {
    ENVIRONMENT: 'test',
    JETSTREAM_CLIENT_URL: 'https://app.test',
    JETSTREAM_SERVER_URL: 'https://api.test',
    WEB_EXTENSION_ID_CHROME: mocks.CHROME_EXTENSION_ID,
    WEB_EXTENSION_ID_MOZILLA: mocks.MOZILLA_EXTENSION_ID,
  },
  logger: { debug: vi.fn(), info: vi.fn(), warn: mocks.warn, error: vi.fn(), child: () => ({ debug: vi.fn(), error: vi.fn() }) },
  hashSessionId: vi.fn(),
  getLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const PLACEHOLDER_USER_ID = '00000000-0000-0000-0000-000000000000';

vi.mock('@jetstream/auth/server', () => ({
  onSessionsRevoked: mocks.onSessionsRevoked,
  checkUserAgentSimilarity: mocks.checkUserAgentSimilarity,
  PLACEHOLDER_USER_ID: '00000000-0000-0000-0000-000000000000',
  convertUserProfileToSession_External: vi.fn((userProfile) => ({ id: userProfile.id })),
}));

vi.mock('../../services/external-auth.service', () => ({
  AUDIENCE_WEB_EXT: mocks.AUDIENCE_WEB_EXT,
  AUDIENCE_DESKTOP: mocks.AUDIENCE_DESKTOP,
  verifyToken: mocks.verifyToken,
  invalidateCacheForDevice: mocks.invalidateCacheForDevice,
  invalidateCacheForUser: mocks.invalidateCacheForUser,
}));

function createSocket({
  origin,
  auth = {},
  headers = {},
}: {
  origin?: string;
  auth?: Record<string, unknown>;
  headers?: Record<string, string | string[]>;
}) {
  return {
    handshake: {
      auth,
      headers: { ...(origin ? { origin } : {}), ...headers },
    },
    // The auth middleware attaches the resolved session here
    request: {} as Record<string, unknown>,
  };
}

const validDesktopAuth = {
  [HTTP.HEADERS.AUTHORIZATION]: 'Bearer valid-token',
  [HTTP.HEADERS.X_EXT_DEVICE_ID]: 'device-1',
};

// The token paths resolve through promise chains, so let all pending microtasks settle before asserting.
async function runMiddleware(socket: unknown) {
  const next = vi.fn();
  getSocketConnectionAuthMiddleware()(socket as Parameters<ReturnType<typeof getSocketConnectionAuthMiddleware>>[0], next);
  await new Promise((resolve) => setImmediate(resolve));
  return next;
}

describe('socket connection auth middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifyToken.mockResolvedValue({ userProfile: { id: 'user-1' } });
  });

  describe('browser extension clients', () => {
    it.each([
      ['chrome', `chrome-extension://${CHROME_EXTENSION_ID}`],
      ['firefox', `moz-extension://${MOZILLA_EXTENSION_ID}`],
    ])('authenticates a %s extension origin against the web extension audience', async (_browser, origin) => {
      const next = await runMiddleware(createSocket({ origin, auth: validDesktopAuth }));

      expect(mocks.verifyToken).toHaveBeenCalledWith({ token: 'valid-token', deviceId: 'device-1' }, AUDIENCE_WEB_EXT);
      expect(next).toHaveBeenCalledWith();
    });

    it('rejects an unknown extension id as a foreign origin', async () => {
      const next = await runMiddleware(createSocket({ origin: 'chrome-extension://some-other-extension' }));

      expect(mocks.verifyToken).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Forbidden origin' }));
    });
  });

  describe('desktop clients', () => {
    it('authenticates against the desktop audience when the handshake auth payload identifies the desktop app', async () => {
      const socket = createSocket({ auth: { ...validDesktopAuth, [HTTP.HEADERS.X_SOURCE]: HTTP_SOURCE_DESKTOP } });
      const next = await runMiddleware(socket);

      expect(mocks.verifyToken).toHaveBeenCalledWith({ token: 'valid-token', deviceId: 'device-1' }, AUDIENCE_DESKTOP);
      expect(next).toHaveBeenCalledWith();
      expect(socket.request.session).toEqual({ user: { id: 'user-1' }, deviceId: 'device-1' });
    });

    it('falls back to the X-Source header for older desktop clients on the polling transport', async () => {
      const next = await runMiddleware(
        createSocket({ auth: validDesktopAuth, headers: { [HTTP.HEADERS.X_SOURCE.toLowerCase()]: HTTP_SOURCE_DESKTOP } }),
      );

      expect(mocks.verifyToken).toHaveBeenCalledWith({ token: 'valid-token', deviceId: 'device-1' }, AUDIENCE_DESKTOP);
      expect(next).toHaveBeenCalledWith();
    });

    it('normalizes a duplicated X-Source header to a single value', async () => {
      const next = await runMiddleware(
        createSocket({
          auth: validDesktopAuth,
          headers: { [HTTP.HEADERS.X_SOURCE.toLowerCase()]: [HTTP_SOURCE_DESKTOP, HTTP_SOURCE_DESKTOP] },
        }),
      );

      expect(mocks.verifyToken).toHaveBeenCalledWith({ token: 'valid-token', deviceId: 'device-1' }, AUDIENCE_DESKTOP);
      expect(next).toHaveBeenCalledWith();
    });

    it('rejects a desktop client without a token', async () => {
      const next = await runMiddleware(createSocket({ auth: { [HTTP.HEADERS.X_SOURCE]: HTTP_SOURCE_DESKTOP } }));

      expect(mocks.verifyToken).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Unauthorized' }));
    });

    it('rejects a non-string Authorization value instead of throwing inside the middleware', async () => {
      const next = await runMiddleware(
        createSocket({ auth: { ...validDesktopAuth, [HTTP.HEADERS.X_SOURCE]: HTTP_SOURCE_DESKTOP, [HTTP.HEADERS.AUTHORIZATION]: 1 } }),
      );

      expect(mocks.verifyToken).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Unauthorized' }));
    });

    it('rejects a foreign origin claiming to be the desktop app when the token is invalid', async () => {
      mocks.verifyToken.mockRejectedValue(new Error('Invalid token'));
      const next = await runMiddleware(
        createSocket({ origin: 'https://evil.test', auth: { ...validDesktopAuth, [HTTP.HEADERS.X_SOURCE]: HTTP_SOURCE_DESKTOP } }),
      );

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Unauthorized' }));
    });
  });

  describe('browser (cookie-authenticated) clients', () => {
    it.each([
      ['client url', 'https://app.test'],
      ['server url', 'https://api.test'],
    ])('allows the configured %s origin without token verification', async (_name, origin) => {
      const next = await runMiddleware(createSocket({ origin }));

      expect(mocks.verifyToken).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith();
    });

    it('rejects a foreign origin', async () => {
      const next = await runMiddleware(createSocket({ origin: 'https://evil.test' }));

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Forbidden origin' }));
      expect(mocks.warn).toHaveBeenCalled();
    });

    it('allows a request with no origin header, which carries no ambient cookie', async () => {
      const next = await runMiddleware(createSocket({}));

      expect(next).toHaveBeenCalledWith();
    });

    it('rejects localhost origins outside of development', async () => {
      const next = await runMiddleware(createSocket({ origin: 'http://localhost:4200' }));

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Forbidden origin' }));
    });

    /**
     * A session that has a user but has not cleared every login gate holds only the first factor. It
     * must be refused here for the same reasons checkAuth refuses it on HTTP routes, and with the same
     * rule: any non-nullish pendingVerification counts as open, an empty array included.
     */
    describe('sessions that have not finished signing in', () => {
      function createBrowserSocket(session: Record<string, unknown>) {
        const socket = createSocket({ origin: 'https://app.test' });
        socket.request.session = session;
        return socket;
      }

      it.each([
        ['an empty pendingVerification array', { user: { id: 'user-1' }, pendingVerification: [] }],
        ['a pending second factor', { user: { id: 'user-1' }, pendingVerification: [{ type: '2fa-otp', exp: Date.now() + 60_000 }] }],
        ['a pending authenticator enrollment', { user: { id: 'user-1' }, pendingMfaEnrollment: { factor: '2fa-otp' } }],
        ['pending terms acceptance', { user: { id: 'user-1' }, pendingTosAcceptance: true }],
        ['the placeholder user', { user: { id: PLACEHOLDER_USER_ID } }],
      ])('rejects a session with %s', async (_name, session) => {
        const next = await runMiddleware(createBrowserSocket(session));

        expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Unauthorized' }));
        expect(mocks.warn).toHaveBeenCalled();
      });

      it('allows a session that has completed sign in', async () => {
        const next = await runMiddleware(
          createBrowserSocket({
            user: { id: 'user-1' },
            pendingVerification: null,
            pendingMfaEnrollment: undefined,
            pendingTosAcceptance: undefined,
          }),
        );

        expect(next).toHaveBeenCalledWith();
      });

      it('allows a session with no user, which joins no rooms', async () => {
        const next = await runMiddleware(createBrowserSocket({}));

        expect(next).toHaveBeenCalledWith();
      });
    });

    describe('sessions used from another browser', () => {
      function createBrowserSocket(session: Record<string, unknown>, userAgent?: string) {
        const socket = createSocket({ origin: 'https://app.test', headers: userAgent ? { 'user-agent': userAgent } : {} });
        socket.request.session = session;
        return socket;
      }
      const session = { user: { id: 'user-1' }, userAgent: 'browser-a' };

      it('allows the browser the session was created in', async () => {
        const next = await runMiddleware(createBrowserSocket(session, 'browser-a'));

        expect(next).toHaveBeenCalledWith();
      });

      it('allows a User-Agent that is similar enough, such as a newer version', async () => {
        mocks.checkUserAgentSimilarity.mockReturnValue(true);
        const next = await runMiddleware(createBrowserSocket(session, 'browser-a-updated'));

        expect(next).toHaveBeenCalledWith();
      });

      it.each([['a different User-Agent', 'browser-b'] as const, ['no User-Agent', undefined] as const])(
        'rejects %s',
        async (_name, userAgent) => {
          mocks.checkUserAgentSimilarity.mockReturnValue(false);
          const next = await runMiddleware(createBrowserSocket(session, userAgent));

          expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Unauthorized' }));
        },
      );
    });
  });
});

it('relays only scoped token invalidations across workers and keeps session IDs local', () => {
  const server = { on: vi.fn(), serverSideEmit: vi.fn() };
  registerClusterTokenInvalidation(server);
  const [revoke] = mocks.onSessionsRevoked.mock.calls[0];
  revoke({ type: 'session', sessionId: 'private' });
  revoke({ type: 'user', userId: 'user-a', exceptSessionId: 'private' });
  revoke({ type: 'device', userId: 'user-b', deviceId: 'device' });
  expect(server.serverSideEmit.mock.calls).toEqual([
    ['invalidateUserTokens', 'user-a'],
    ['invalidateDeviceTokens', 'device', 'user-b'],
  ]);
  expect(server.on).toHaveBeenCalledWith('invalidateDeviceTokens', mocks.invalidateCacheForDevice);
  expect(server.on).toHaveBeenCalledWith('invalidateUserTokens', mocks.invalidateCacheForUser);
});

describe('socketRoomForDevice', () => {
  it('scopes device rooms by userId and deviceId so different users sharing a deviceId stay isolated', () => {
    expect(socketRoomForDevice('user-a', 'shared-device')).toBe('device:user-a:shared-device');
    expect(socketRoomForDevice('user-b', 'shared-device')).toBe('device:user-b:shared-device');
    expect(socketRoomForDevice('user-a', 'shared-device')).not.toBe(socketRoomForDevice('user-b', 'shared-device'));
  });
});

describe('closeWorkerSocketConnections', () => {
  it('lets the HTTP server close while a client is connected, and leaves the client free to reconnect', async () => {
    const httpServer = initSocketServer(express(), { sessionMiddleware: (_req, _res, next) => next() });
    await once(httpServer.listen(0), 'listening');
    const { port } = httpServer.address() as AddressInfo;
    const client = createClient(`http://localhost:${port}`, { transports: ['websocket'] });

    try {
      await new Promise<void>((resolve) => client.once('connect', resolve));
      const disconnected = new Promise<string>((resolve) => client.once('disconnect', resolve));
      const closed = once(httpServer, 'close');

      httpServer.close();
      closeWorkerSocketConnections();

      // The client does not reconnect by itself after "io server disconnect"
      expect(await disconnected).toBe('transport close');
      expect(client.active).toBe(true);
      await closed;
    } finally {
      client.close();
    }
  });
});

describe('initSocketServer browser connections', () => {
  it.each([
    ['connects from the browser the session was created in', 'browser-a', 'connected'],
    ['refuses the connection from another browser', 'browser-b', 'Unauthorized'],
  ])('%s', async (_name, userAgent, expected) => {
    mocks.checkUserAgentSimilarity.mockReturnValue(false);
    const httpServer = initSocketServer(express(), {
      sessionMiddleware: (req, _res, next) => {
        Object.assign(req, { session: { id: 'session-1', user: { id: 'user-1' }, userAgent: 'browser-a' } });
        next();
      },
    });
    await once(httpServer.listen(0), 'listening');
    const { port } = httpServer.address() as AddressInfo;
    const client = createClient(`http://localhost:${port}`, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { 'User-Agent': userAgent, Origin: 'https://app.test' },
    });

    try {
      const outcome = await new Promise<string>((resolve) => {
        client.once('connect', () => resolve('connected'));
        client.once('connect_error', (error) => resolve(error.message));
      });
      expect(outcome).toBe(expected);
    } finally {
      client.close();
      closeWorkerSocketConnections();
      httpServer.close();
    }
  });
});
