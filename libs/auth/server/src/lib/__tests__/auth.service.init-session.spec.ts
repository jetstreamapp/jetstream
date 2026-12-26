import { describe, expect, it, vi } from 'vitest';
import { initSession } from '../auth.service';

vi.mock('@jetstream/api-config', () => ({
  ENV: { JETSTREAM_SESSION_SECRET: 'session-secret', USE_SECURE_COOKIES: false },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  enrichRequestContext: vi.fn(),
  prisma: {},
  DbCacheProvider: class {},
}));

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
