import express from 'express';
import expressSession from 'express-session';
import type { AddressInfo } from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InvalidCredentials } from '../auth.errors';
import { initSession, saveVerifiedPasswordSessionOrThrow } from '../auth.service';

const authDbMock = vi.hoisted(() => ({ isVerifiedCredentialCurrent: vi.fn() }));

vi.mock('@jetstream/api-config', () => ({
  ENV: { JETSTREAM_SESSION_SECRET: 'session-secret', USE_SECURE_COOKIES: false },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  enrichRequestContext: vi.fn(),
  prisma: {},
  DbCacheProvider: class {},
}));

vi.mock('../auth.db.service', () => authDbMock);

/** Starts a session for a user who must enroll an authenticator, with the emailed code the sign in asks for */
async function startSessionWithRequiredEnrollment({ emailVerified }: { emailVerified: boolean }) {
  const session: Record<string, unknown> = { id: 'session-id', regenerate: (callback: () => void) => callback() };
  const req = { session, get: () => 'user-agent', headers: {}, ip: '127.0.0.1', socket: {}, res: { cookie: vi.fn() } };

  await initSession(
    req as never,
    {
      user: { id: 'user-1', email: 'member@example.com', emailVerified },
      isNewUser: false,
      providerType: 'credentials',
      provider: 'credentials',
      mfaEnrollmentRequired: { factor: '2fa-otp' },
      teamInviteResponse: null,
      verificationRequired: { email: !emailVerified, twoFactor: [{ enabled: true, type: '2fa-email' }] },
    } as never,
  );
  return session;
}

describe('initSession - required authenticator enrollment', () => {
  it.each([
    { emailVerified: true, type: '2fa-email' },
    { emailVerified: false, type: 'email' },
  ])(
    'holds the session for a single $type code and for the enrollment (emailVerified: $emailVerified)',
    async ({ emailVerified, type }) => {
      const session = await startSessionWithRequiredEnrollment({ emailVerified });

      expect(session.pendingVerification).toEqual([{ type, exp: expect.any(Number), token: expect.any(String) }]);
      expect(session.pendingMfaEnrollment).toEqual({ factor: '2fa-otp' });
    },
  );
});

describe('saveVerifiedPasswordSessionOrThrow', () => {
  const verifiedCredential = { userId: 'user-1', email: 'member@example.com', passwordUpdatedAt: null };

  function makeSession() {
    return {
      save: vi.fn((callback: (error?: unknown) => void) => callback()),
      destroy: vi.fn((callback: (error?: unknown) => void) => callback()),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authDbMock.isVerifiedCredentialCurrent.mockResolvedValue(true);
  });

  it('stores the session before confirming the credential, and keeps it when nothing changed', async () => {
    const session = makeSession();
    // Held here because `save` is replaced once the credential is confirmed
    const { save } = session;

    await saveVerifiedPasswordSessionOrThrow({ session } as never, verifiedCredential);

    expect(save).toHaveBeenCalledBefore(authDbMock.isVerifiedCredentialCurrent);
    expect(authDbMock.isVerifiedCredentialCurrent).toHaveBeenCalledExactlyOnceWith(verifiedCredential);
    expect(session.destroy).not.toHaveBeenCalled();
  });

  it('ends the session and refuses the login when the password or email changed in the meantime', async () => {
    const session = makeSession();
    authDbMock.isVerifiedCredentialCurrent.mockResolvedValue(false);

    await expect(saveVerifiedPasswordSessionOrThrow({ session } as never, verifiedCredential)).rejects.toBeInstanceOf(InvalidCredentials);

    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  it('ends the session when the credential cannot be confirmed', async () => {
    const session = makeSession();
    authDbMock.isVerifiedCredentialCurrent.mockRejectedValue(new Error('connection lost'));

    await expect(saveVerifiedPasswordSessionOrThrow({ session } as never, verifiedCredential)).rejects.toThrow('connection lost');

    expect(session.destroy).toHaveBeenCalledTimes(1);
  });

  describe('with the express-session middleware', () => {
    /** Logs in through a real server. `beforeResponse` runs after the credential is confirmed and before the response ends */
    async function logIn(beforeResponse: (store: expressSession.MemoryStore, sessionId: string) => Promise<void>) {
      const store = new expressSession.MemoryStore();
      const storeSet = vi.spyOn(store, 'set');
      const app = express();
      app.use(
        expressSession({
          store,
          secret: 'session-secret',
          resave: false,
          saveUninitialized: false,
          rolling: true,
          cookie: { maxAge: 60_000 },
        }),
      );
      app.post('/login', async (req, res) => {
        await initSession(
          req as never,
          {
            user: { id: 'user-1', email: 'member@example.com', emailVerified: true },
            isNewUser: false,
            providerType: 'credentials',
            provider: 'credentials',
            teamInviteResponse: null,
            verificationRequired: { email: false, twoFactor: [{ enabled: true, type: '2fa-email' }] },
          } as never,
        );
        await saveVerifiedPasswordSessionOrThrow(req as never, verifiedCredential);
        await beforeResponse(store, req.session.id);
        res.json({ error: false });
      });

      const server = app.listen(0, '127.0.0.1');
      try {
        await new Promise<void>((resolve) => server.once('listening', resolve));
        const { port } = server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${port}/login`, { method: 'POST' });
        await response.text();
        const sessions = await new Promise<Record<string, unknown>>((resolve, reject) =>
          store.all((error, storedSessions) => (error ? reject(error) : resolve((storedSessions ?? {}) as Record<string, unknown>))),
        );
        return { response, storeSet, storedSessions: Object.values(sessions) };
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }

    it('stores the session once and sends the session cookie', async () => {
      const { response, storeSet, storedSessions } = await logIn(async () => undefined);

      expect(response.status).toBe(200);
      expect(response.headers.get('set-cookie')).toContain('connect.sid=');
      expect(storeSet).toHaveBeenCalledTimes(1);
      expect(storedSessions).toEqual([expect.objectContaining({ user: expect.objectContaining({ id: 'user-1' }) })]);
    });

    it('does not bring back a session deleted before the response ends', async () => {
      const { response, storedSessions } = await logIn(
        (store, sessionId) => new Promise((resolve, reject) => store.destroy(sessionId, (error) => (error ? reject(error) : resolve()))),
      );

      expect(response.status).toBe(200);
      expect(storedSessions).toEqual([]);
    });
  });
});
