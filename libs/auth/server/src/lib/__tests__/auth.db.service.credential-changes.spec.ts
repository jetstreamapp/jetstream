import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOrUpdateOtpAuthFactor,
  deleteAuthFactor,
  generatePasswordResetToken,
  getUserActivity,
  handleSignInOrRegistration,
  hasRememberDeviceRecord,
  isPasswordLoginAllowedForUser,
  linkIdentityToUser,
  removeIdentityFromUser,
  resetUserPassword,
  revokeAllUserSessions,
  setPasswordForUser,
  toggleEnableDisableAuthFactor,
} from '../auth.db.service';
import { InvalidAction, InvalidOrExpiredResetToken, PasswordReused } from '../auth.errors';
import { notifySessionsRevoked } from '../session-revocation';

/**
 * Credential and login-method changes, and what each one has to take with it:
 * - a remembered device (which skips 2FA) never outlives a change to the account's factors or identities
 * - revoking sessions is all-or-nothing and always drops the live sockets
 * - a password reset consumes exactly the token that was submitted
 * - the "identity linked" notice follows the identity insert, not the flow around it
 */

interface StoredResetToken {
  userId: string;
  email: string;
  token: string;
  expiresAt: Date;
}

/** An in-memory `passwordResetToken` table that honours the predicates resetUserPassword relies on */
const resetTokenTable = vi.hoisted(() => {
  const rows: StoredResetToken[] = [];
  const matches = (row: StoredResetToken, where: { email?: string; token?: string; expiresAt?: { gt?: Date } }) =>
    (where.email === undefined || row.email === where.email) &&
    (where.token === undefined || row.token === where.token) &&
    (where.expiresAt?.gt === undefined || row.expiresAt > where.expiresAt.gt);
  return {
    rows,
    /** runs once, right after the next findMany resolves - the gap a concurrent request can land in */
    afterNextRead: null as null | (() => void),
    findMany: vi.fn(async ({ where }: { where: { email: string } }) => {
      const found = rows.filter((row) => matches(row, where)).map((row) => ({ ...row, user: { teamMembership: null } }));
      const afterRead = resetTokenTable.afterNextRead;
      resetTokenTable.afterNextRead = null;
      afterRead?.();
      return found;
    }),
    deleteMany: vi.fn(async ({ where }: { where: { email?: string; token?: string; expiresAt?: { gt?: Date } } }) => {
      const remaining = rows.filter((row) => !matches(row, where));
      const count = rows.length - remaining.length;
      rows.splice(0, rows.length, ...remaining);
      return { count };
    }),
    create: vi.fn(async ({ data }: { data: StoredResetToken }) => {
      rows.push({ ...data });
      return data;
    }),
  };
});

const transactionUserUpdate = vi.hoisted(() => vi.fn());
const prismaMock = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findFirstOrThrow: vi.fn(),
    update: vi.fn(),
  },
  team: { findFirst: vi.fn() },
  teamMember: { findFirst: vi.fn() },
  authFactors: { findMany: vi.fn(), update: vi.fn(), upsert: vi.fn(), delete: vi.fn() },
  authIdentity: { create: vi.fn(), delete: vi.fn() },
  emailChangeRequest: { updateMany: vi.fn() },
  loginActivity: { findMany: vi.fn() },
  sessions: { findMany: vi.fn(), deleteMany: vi.fn() },
  webExtensionToken: { findMany: vi.fn(), deleteMany: vi.fn() },
  rememberedDevice: { findFirst: vi.fn(), update: vi.fn(), deleteMany: vi.fn() },
  passwordHistory: { findMany: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
  passwordResetToken: resetTokenTable,
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  // Both forms: a batch of operations (all must succeed) and an interactive callback
  $transaction: vi.fn(async (operationsOrCallback: Promise<unknown>[] | ((tx: unknown) => unknown)) => {
    if (Array.isArray(operationsOrCallback)) return Promise.all(operationsOrCallback);
    const snapshot = [...resetTokenTable.rows];
    try {
      return await operationsOrCallback({ ...prismaMock, user: { ...prismaMock.user, update: transactionUserUpdate } });
    } catch (err) {
      resetTokenTable.rows.splice(0, resetTokenTable.rows.length, ...snapshot);
      throw err;
    }
  }),
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: { JETSTREAM_AUTH_2FA_EMAIL_DEFAULT_VALUE: false, JETSTREAM_AUTH_OTP_SECRET: 'otp-secret' },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: prismaMock,
  DbCacheProvider: class {
    static cleanupExpired = vi.fn();
    consumeOnceAsync = vi.fn();
  },
}));

vi.mock('@jetstream/shared/node-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/node-utils')>()),
  encryptString: vi.fn(() => 'encrypted-secret'),
}));

vi.mock('../session-revocation', () => ({ notifySessionsRevoked: vi.fn() }));

vi.mock('../auth.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth.utils')>()),
  hashPassword: vi.fn(async () => 'hashed-password'),
  verifyPassword: vi.fn(async () => false),
}));

const USER_ID = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa';
const EMAIL = 'person@example.com';
const USER = { id: USER_ID, email: EMAIL, teamMembership: null };
const AUTHENTICATED_USER = {
  id: USER_ID,
  name: 'Person',
  email: EMAIL,
  emailVerified: true,
  tosAcceptedVersion: null,
  authFactors: [],
  teamMembership: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  resetTokenTable.rows.length = 0;
  resetTokenTable.afterNextRead = null;
  prismaMock.teamMember.findFirst.mockResolvedValue(null);
  prismaMock.authFactors.findMany.mockResolvedValue([]);
  prismaMock.authFactors.update.mockResolvedValue({});
  prismaMock.authFactors.upsert.mockResolvedValue({});
  prismaMock.authFactors.delete.mockResolvedValue({});
  prismaMock.authIdentity.create.mockResolvedValue({});
  prismaMock.authIdentity.delete.mockResolvedValue({});
  prismaMock.emailChangeRequest.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.loginActivity.findMany.mockResolvedValue([]);
  prismaMock.sessions.findMany.mockResolvedValue([]);
  prismaMock.sessions.deleteMany.mockResolvedValue({ count: 0 });
  prismaMock.webExtensionToken.findMany.mockResolvedValue([]);
  prismaMock.webExtensionToken.deleteMany.mockResolvedValue({ count: 0 });
  prismaMock.rememberedDevice.findFirst.mockResolvedValue(null);
  prismaMock.rememberedDevice.update.mockResolvedValue({});
  prismaMock.rememberedDevice.deleteMany.mockResolvedValue({ count: 1 });
  prismaMock.passwordHistory.findMany.mockResolvedValue([]);
  prismaMock.passwordHistory.create.mockResolvedValue({});
  prismaMock.user.update.mockResolvedValue({});
  prismaMock.user.findFirst.mockReset();
  prismaMock.user.findMany.mockReset();
  prismaMock.user.findFirstOrThrow.mockReset();
  prismaMock.user.findFirstOrThrow.mockResolvedValue(AUTHENTICATED_USER);
});

describe('remembered devices are forgotten when factors or identities change', () => {
  const forgetAllDevices = { where: { userId: USER_ID } };

  it('when an authenticator app is added or replaced', async () => {
    await createOrUpdateOtpAuthFactor(USER, 'totp-secret');

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prismaMock.authFactors.upsert).toHaveBeenCalledTimes(1);
    expect(prismaMock.rememberedDevice.deleteMany).toHaveBeenCalledWith(forgetAllDevices);
  });

  it.each([
    ['2fa-otp', 'enable'],
    ['2fa-otp', 'disable'],
    ['2fa-email', 'enable'],
    ['2fa-email', 'disable'],
  ] as const)('when %s is toggled to %s', async (type, action) => {
    await toggleEnableDisableAuthFactor(USER, type as never, action);

    expect(prismaMock.rememberedDevice.deleteMany).toHaveBeenCalledWith(forgetAllDevices);
  });

  it('when a factor is deleted', async () => {
    await deleteAuthFactor(USER, '2fa-otp');

    expect(prismaMock.authFactors.delete).toHaveBeenCalledTimes(1);
    expect(prismaMock.rememberedDevice.deleteMany).toHaveBeenCalledWith(forgetAllDevices);
  });

  it('when an identity is unlinked', async () => {
    prismaMock.user.findFirstOrThrow.mockResolvedValue({
      hasPasswordSet: true,
      identities: [{ provider: 'google', providerAccountId: 'google-1' }],
    });

    await removeIdentityFromUser(USER_ID, 'google', 'google-1', 'current-session');

    expect(prismaMock.authIdentity.delete).toHaveBeenCalledTimes(1);
    expect(prismaMock.rememberedDevice.deleteMany).toHaveBeenCalledWith(forgetAllDevices);
  });

  it('but not when the unlink is refused', async () => {
    prismaMock.user.findFirstOrThrow.mockResolvedValue({
      hasPasswordSet: false,
      identities: [{ provider: 'google', providerAccountId: 'google-1' }],
    });

    await expect(removeIdentityFromUser(USER_ID, 'google', 'google-1')).rejects.toThrow(/last identity/);

    expect(prismaMock.rememberedDevice.deleteMany).not.toHaveBeenCalled();
  });
});

describe('revokeAllUserSessions', () => {
  it('deletes sessions, tokens and remembered devices in one transaction, then drops the sockets', async () => {
    await revokeAllUserSessions(USER_ID, 'keep-this-session');

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    const [operations] = prismaMock.$transaction.mock.calls[0] as unknown as [unknown[]];
    expect(operations).toHaveLength(3);
    expect(prismaMock.sessions.deleteMany).toHaveBeenCalledWith({
      where: { userId: { equals: USER_ID }, NOT: { sid: 'keep-this-session' } },
    });
    expect(prismaMock.webExtensionToken.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(prismaMock.rememberedDevice.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'user', userId: USER_ID, exceptSessionId: 'keep-this-session' });
  });

  it('still drops the sockets, and reports the failure, when the remembered device delete fails', async () => {
    prismaMock.rememberedDevice.deleteMany.mockRejectedValue(new Error('connection lost'));

    await expect(revokeAllUserSessions(USER_ID)).rejects.toThrow('connection lost');

    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'user', userId: USER_ID, exceptSessionId: undefined });
  });

  it('leaves the notification to the caller when it runs inside the caller transaction', async () => {
    const transactionClient = {
      sessions: { deleteMany: vi.fn() },
      webExtensionToken: { deleteMany: vi.fn() },
      rememberedDevice: { deleteMany: vi.fn() },
    };

    await revokeAllUserSessions(USER_ID, null, transactionClient as never);

    expect(transactionClient.sessions.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(transactionClient.webExtensionToken.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(transactionClient.rememberedDevice.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });
});

describe('resetUserPassword consumes exactly the submitted token', () => {
  beforeEach(() => {
    prismaMock.user.findUniqueOrThrow.mockResolvedValue({ email: EMAIL });
  });

  const OLD_TOKEN = '11111111-1111-4111-8111-111111111111';
  const NEW_TOKEN = '22222222-2222-4222-8222-222222222222';
  const inTenMinutes = () => new Date(Date.now() + 10 * 60_000);

  function storeToken(token: string, expiresAt = inTenMinutes()) {
    resetTokenTable.rows.push({ userId: USER_ID, email: EMAIL, token, expiresAt });
  }

  function expectPasswordUnchanged() {
    expect(transactionUserUpdate).not.toHaveBeenCalled();
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    expect(prismaMock.sessions.deleteMany).not.toHaveBeenCalled();
  }

  it('uses the transaction client for the password and restores the token if history fails', async () => {
    storeToken(OLD_TOKEN);
    prismaMock.passwordHistory.create.mockRejectedValueOnce(new Error('history failed'));
    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'new-password')).rejects.toThrow('history failed');
    expect(prismaMock.$queryRaw).toHaveBeenCalledBefore(prismaMock.passwordHistory.findMany);
    expect(transactionUserUpdate).toHaveBeenCalledOnce();
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    expect(resetTokenTable.rows).toHaveLength(1);
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });

  it('rolls back the reset claim when session deletion fails', async () => {
    storeToken(OLD_TOKEN);
    prismaMock.sessions.deleteMany.mockRejectedValueOnce(new Error('session deletion failed'));
    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'new-password')).rejects.toThrow('session deletion failed');
    expect(resetTokenTable.rows).toHaveLength(1);
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });

  it('disconnects sockets when the commit outcome is unknown after the sessions were deleted', async () => {
    storeToken(OLD_TOKEN);
    prismaMock.$transaction.mockImplementationOnce(async (callback) => {
      await (callback as (tx: unknown) => unknown)({ ...prismaMock, user: { ...prismaMock.user, update: transactionUserUpdate } });
      throw new Error('connection lost on commit');
    });
    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'new-password')).rejects.toThrow('connection lost on commit');
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'user', userId: USER_ID, exceptSessionId: undefined });
  });

  it('rejects a second initial password after a concurrent change commits', async () => {
    prismaMock.user.findUnique
      .mockResolvedValueOnce({ email: EMAIL })
      .mockResolvedValueOnce({ id: USER_ID, email: EMAIL, password: 'hashed-first-password' });
    const result = await setPasswordForUser(USER_ID, 'second-password');
    expect(result).toEqual({ error: expect.objectContaining({ message: expect.stringMatching(/already set/) }) });
    // Address lock, then the row lock, then the read the decision is made on
    expect(prismaMock.$executeRaw).toHaveBeenCalledBefore(prismaMock.$queryRaw);
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.user.findUnique.mock.invocationCallOrder[1]);
    expectPasswordUnchanged();
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });

  it('preserves the current session when setting the initial password', async () => {
    prismaMock.user.findUnique.mockResolvedValueOnce({ email: EMAIL }).mockResolvedValueOnce({ id: USER_ID, email: EMAIL, password: null });
    prismaMock.user.findFirst.mockResolvedValueOnce(null);
    prismaMock.user.findFirstOrThrow.mockResolvedValueOnce(AUTHENTICATED_USER);
    await setPasswordForUser(USER_ID, 'first-password', 'current');
    expect(prismaMock.sessions.deleteMany).toHaveBeenCalledWith({ where: { userId: { equals: USER_ID }, NOT: { sid: 'current' } } });
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'user', userId: USER_ID, exceptSessionId: 'current' });
  });

  it('refuses an initial password when any other account sharing the address already has one', async () => {
    prismaMock.user.findUnique.mockResolvedValueOnce({ email: EMAIL }).mockResolvedValueOnce({ id: USER_ID, email: EMAIL, password: null });
    prismaMock.user.findFirst.mockResolvedValueOnce({ id: 'another-user' });
    const result = await setPasswordForUser(USER_ID, 'first-password');
    expect(result).toEqual({ error: expect.objectContaining({ message: expect.stringMatching(/another user with the same email/) }) });
    // The lookup filters on the password itself, so an account without one cannot hide one that has it
    expect(prismaMock.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { not: USER_ID }, email: EMAIL, hasPasswordSet: true } }),
    );
    expectPasswordUnchanged();
  });

  it('refuses an initial password when the address changed before the lock was taken', async () => {
    prismaMock.user.findUnique
      .mockResolvedValueOnce({ email: EMAIL })
      .mockResolvedValueOnce({ id: USER_ID, email: 'new@example.com', password: null });
    const result = await setPasswordForUser(USER_ID, 'first-password');
    expect(result).toEqual({ error: expect.objectContaining({ message: expect.stringMatching(/email address changed/) }) });
    expectPasswordUnchanged();
  });

  it('changes the password, clears every token for the email and revokes sessions', async () => {
    storeToken(OLD_TOKEN);
    storeToken(NEW_TOKEN);

    await expect(resetUserPassword('Person@Example.com', OLD_TOKEN, 'new-password')).resolves.toBe(USER_ID);

    expect(transactionUserUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: USER_ID }, data: expect.objectContaining({ password: 'hashed-password' }) }),
    );
    expect(prismaMock.emailChangeRequest.updateMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, status: 'PENDING' },
      data: expect.objectContaining({ status: 'CANCELLED', resolvedVia: 'PASSWORD_RESET', resolvedAt: expect.any(Date) }),
    });
    expect(resetTokenTable.rows).toEqual([]);
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'user', userId: USER_ID, exceptSessionId: undefined });
  });

  it('cancels pending email change requests when setting a password', async () => {
    prismaMock.user.findUnique.mockResolvedValueOnce({ email: EMAIL }).mockResolvedValueOnce({ id: USER_ID, email: EMAIL, password: null });
    prismaMock.user.findFirst.mockResolvedValueOnce(null);
    prismaMock.user.findFirstOrThrow.mockResolvedValueOnce(AUTHENTICATED_USER);

    await setPasswordForUser(USER_ID, 'first-password', 'current');

    expect(prismaMock.emailChangeRequest.updateMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, status: 'PENDING' },
      data: expect.objectContaining({ status: 'CANCELLED', resolvedVia: 'PASSWORD_CHANGE', resolvedAt: expect.any(Date) }),
    });
  });

  it('rejects a token that was replaced between the read and the claim, and leaves the replacement usable', async () => {
    storeToken(OLD_TOKEN);
    // generatePasswordResetToken for the same email lands after this request read the rows: delete all, insert new
    resetTokenTable.afterNextRead = () => {
      resetTokenTable.rows.length = 0;
      storeToken(NEW_TOKEN);
    };

    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'attacker-password')).rejects.toBeInstanceOf(InvalidOrExpiredResetToken);

    expectPasswordUnchanged();
    expect(resetTokenTable.rows.map(({ token }) => token)).toEqual([NEW_TOKEN]);
  });

  it('lets only one of two concurrent submissions of the same token through', async () => {
    storeToken(OLD_TOKEN);

    const results = await Promise.allSettled([
      resetUserPassword(EMAIL, OLD_TOKEN, 'first-password'),
      resetUserPassword(EMAIL, OLD_TOKEN, 'second-password'),
    ]);

    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(transactionUserUpdate).toHaveBeenCalledTimes(1);
  });

  it('rejects a token sent to an address the account has since moved away from', async () => {
    storeToken(OLD_TOKEN);
    prismaMock.user.findUniqueOrThrow.mockResolvedValue({ email: 'moved@example.com' });

    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'new-password')).rejects.toBeInstanceOf(InvalidOrExpiredResetToken);

    // Read under the user row lock, which completing an email change takes as well
    expect(prismaMock.$queryRaw).toHaveBeenCalledBefore(prismaMock.user.findUniqueOrThrow);
    expectPasswordUnchanged();
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });

  it('accepts a token for an account whose stored address differs only in case', async () => {
    storeToken(OLD_TOKEN);
    prismaMock.user.findUniqueOrThrow.mockResolvedValue({ email: 'Person@Example.com' });

    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'new-password')).resolves.toBe(USER_ID);
  });

  it('rejects an expired token without changing the password', async () => {
    storeToken(OLD_TOKEN, new Date(Date.now() - 1000));

    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'new-password')).rejects.toBeInstanceOf(InvalidOrExpiredResetToken);

    expectPasswordUnchanged();
    expect(resetTokenTable.rows).toEqual([]);
  });

  it('never deletes the stored token for a wrong token (unauthenticated callers cannot burn a pending reset)', async () => {
    storeToken(OLD_TOKEN);

    await expect(resetUserPassword(EMAIL, NEW_TOKEN, 'new-password')).rejects.toBeInstanceOf(InvalidOrExpiredResetToken);

    expectPasswordUnchanged();
    expect(resetTokenTable.deleteMany).not.toHaveBeenCalled();
    expect(resetTokenTable.rows.map(({ token }) => token)).toEqual([OLD_TOKEN]);
  });

  it('puts the same token back when the new password was used recently, so the user can retry', async () => {
    const expiresAt = inTenMinutes();
    storeToken(OLD_TOKEN, expiresAt);
    const { verifyPassword } = await import('../auth.utils');
    prismaMock.passwordHistory.findMany.mockResolvedValue([{ password: 'old-hash' }]);
    vi.mocked(verifyPassword).mockResolvedValueOnce(true);

    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'reused-password')).rejects.toBeInstanceOf(PasswordReused);

    expectPasswordUnchanged();
    expect(resetTokenTable.rows).toEqual([{ userId: USER_ID, email: EMAIL, token: OLD_TOKEN, expiresAt }]);
  });
});

describe('identity linked notice follows the identity insert', () => {
  const providerUser = {
    id: 'google-new-identity',
    email: EMAIL,
    emailVerified: true,
    username: 'person',
    name: 'Person',
    givenName: null,
    familyName: null,
    picture: null,
  };
  const linkedEvent = { userId: USER_ID, email: EMAIL, provider: 'google' };

  describe('linking from the profile', () => {
    it('fires when a new identity row is inserted', async () => {
      prismaMock.user.findFirst.mockResolvedValue(null);
      const onIdentityLinked = vi.fn();

      await linkIdentityToUser({ userId: USER_ID, provider: 'google', providerUser, onIdentityLinked });

      expect(prismaMock.authIdentity.create).toHaveBeenCalledTimes(1);
      expect(onIdentityLinked).toHaveBeenCalledExactlyOnceWith(linkedEvent);
    });

    it('does not fire when the identity is already linked to this user (no-op)', async () => {
      prismaMock.user.findFirst.mockResolvedValue(AUTHENTICATED_USER);
      const onIdentityLinked = vi.fn();

      await linkIdentityToUser({ userId: USER_ID, provider: 'google', providerUser, onIdentityLinked });

      expect(prismaMock.authIdentity.create).not.toHaveBeenCalled();
      expect(onIdentityLinked).not.toHaveBeenCalled();
    });

    it('does not fire when the insert fails (e.g. a concurrent link won the unique constraint)', async () => {
      prismaMock.user.findFirst.mockResolvedValue(null);
      prismaMock.authIdentity.create.mockRejectedValue(new Error('Unique constraint failed'));
      const onIdentityLinked = vi.fn();

      await expect(linkIdentityToUser({ userId: USER_ID, provider: 'google', providerUser, onIdentityLinked })).rejects.toThrow();

      expect(onIdentityLinked).not.toHaveBeenCalled();
    });

    it('keeps the link when the notification itself throws', async () => {
      prismaMock.user.findFirst.mockResolvedValue(null);
      const onIdentityLinked = vi.fn(() => {
        throw new Error('mailer exploded');
      });

      await expect(linkIdentityToUser({ userId: USER_ID, provider: 'google', providerUser, onIdentityLinked })).resolves.toMatchObject({
        id: USER_ID,
      });
    });
  });

  describe('auto-link on sign in', () => {
    function signIn(onIdentityLinked: () => void) {
      return handleSignInOrRegistration({ providerType: 'oauth', provider: 'google', providerUser, teamInvite: null, onIdentityLinked });
    }

    it('fires when the sign in attached the identity to the account with the same verified email', async () => {
      prismaMock.user.findFirst.mockResolvedValue(null);
      prismaMock.user.findMany.mockResolvedValue([AUTHENTICATED_USER]);
      const onIdentityLinked = vi.fn();

      await signIn(onIdentityLinked);

      expect(prismaMock.authIdentity.create).toHaveBeenCalledTimes(1);
      expect(onIdentityLinked).toHaveBeenCalledExactlyOnceWith(linkedEvent);
    });

    it('still fires when a later sign-in step fails after the link was committed', async () => {
      prismaMock.user.findFirst.mockResolvedValue(null);
      prismaMock.user.findMany.mockResolvedValue([AUTHENTICATED_USER]);
      // the reload that follows the insert - the identity row is already committed at this point
      prismaMock.user.findFirstOrThrow.mockRejectedValue(new Error('database went away'));
      const onIdentityLinked = vi.fn();

      await expect(signIn(onIdentityLinked)).rejects.toThrow();

      expect(prismaMock.authIdentity.create).toHaveBeenCalledTimes(1);
      expect(onIdentityLinked).toHaveBeenCalledExactlyOnceWith(linkedEvent);
    });

    it('does not fire for an ordinary sign in with an identity that is already linked', async () => {
      prismaMock.user.findFirst.mockResolvedValue(AUTHENTICATED_USER);
      const onIdentityLinked = vi.fn();

      await signIn(onIdentityLinked);

      expect(prismaMock.authIdentity.create).not.toHaveBeenCalled();
      expect(onIdentityLinked).not.toHaveBeenCalled();
    });
  });
});

describe('hasRememberDeviceRecord user-agent validation', () => {
  const storedRecord = {
    id: 'device-row-1',
    deviceId: 'device-token',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
    ipAddress: '127.0.0.1',
    expiresAt: new Date(Date.now() + 60_000),
  };

  it('fails closed when the stored record has a userAgent but the request omits User-Agent', async () => {
    prismaMock.rememberedDevice.findFirst.mockResolvedValue(storedRecord);

    await expect(
      hasRememberDeviceRecord({ userId: USER_ID, deviceId: 'device-token', ipAddress: '127.0.0.1', userAgent: null }),
    ).resolves.toBe(false);
    expect(prismaMock.rememberedDevice.update).not.toHaveBeenCalled();
  });

  it('fails closed when the stored record has a userAgent and the request sends an empty User-Agent', async () => {
    prismaMock.rememberedDevice.findFirst.mockResolvedValue(storedRecord);

    await expect(
      hasRememberDeviceRecord({ userId: USER_ID, deviceId: 'device-token', ipAddress: '127.0.0.1', userAgent: '' }),
    ).resolves.toBe(false);
    expect(prismaMock.rememberedDevice.update).not.toHaveBeenCalled();
  });

  it('allows a matching User-Agent and refreshes the record', async () => {
    prismaMock.rememberedDevice.findFirst.mockResolvedValue(storedRecord);

    await expect(
      hasRememberDeviceRecord({
        userId: USER_ID,
        deviceId: 'device-token',
        ipAddress: '127.0.0.1',
        userAgent: storedRecord.userAgent,
      }),
    ).resolves.toBe(true);
    expect(prismaMock.rememberedDevice.update).toHaveBeenCalledTimes(1);
  });

  it('allows when the stored record has no userAgent', async () => {
    prismaMock.rememberedDevice.findFirst.mockResolvedValue({ ...storedRecord, userAgent: null });

    await expect(
      hasRememberDeviceRecord({ userId: USER_ID, deviceId: 'device-token', ipAddress: '127.0.0.1', userAgent: null }),
    ).resolves.toBe(true);
    expect(prismaMock.rememberedDevice.update).toHaveBeenCalledTimes(1);
  });
});

describe('getUserActivity', () => {
  it('filters out OAUTH_INIT and DELETE_ACCOUNT by action rather than method', async () => {
    prismaMock.loginActivity.findMany.mockResolvedValue([]);

    await getUserActivity(USER_ID);

    expect(prismaMock.loginActivity.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: USER_ID, action: { notIn: ['OAUTH_INIT', 'DELETE_ACCOUNT'] } },
      }),
    );
  });
});

describe('team login policy and passwords', () => {
  const PASSWORD_ALLOWED = {
    id: 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb',
    allowedMfaMethods: ['otp', 'email'],
    allowedProviders: ['credentials', 'google'],
    allowIdentityLinking: true,
    autoAddToTeam: false,
    domains: [],
    requireMfa: false,
    ssoRequireMfa: false,
    ssoEnabled: false,
    ssoProvider: 'NONE',
    ssoBypassEnabled: false,
    ssoBypassEnabledRoles: [],
    ssoJitProvisioningEnabled: false,
    samlConfiguration: null,
    oidcConfiguration: null,
    team: { id: 'team-id' },
  };
  const PASSWORD_DISABLED = { ...PASSWORD_ALLOWED, allowedProviders: ['google'] };
  const SSO_REQUIRED = {
    ...PASSWORD_ALLOWED,
    ssoEnabled: true,
    ssoProvider: 'SAML',
    ssoBypassEnabled: true,
    ssoBypassEnabledRoles: ['ADMIN'],
    samlConfiguration: { id: 'cccccccc-0000-4000-8000-cccccccccccc' },
  };

  function mockMembership(loginConfig: typeof PASSWORD_ALLOWED | typeof SSO_REQUIRED | null, role = 'MEMBER') {
    prismaMock.teamMember.findFirst.mockResolvedValue({ teamId: 'team-id', role });
    prismaMock.team.findFirst.mockResolvedValue({ loginConfig });
  }

  it.each([
    { scenario: 'the team allows passwords', loginConfig: PASSWORD_ALLOWED, role: 'MEMBER', expected: true },
    { scenario: 'the team has no login configuration', loginConfig: null, role: 'MEMBER', expected: true },
    { scenario: 'the team turned passwords off', loginConfig: PASSWORD_DISABLED, role: 'MEMBER', expected: false },
    { scenario: 'the role has to use SSO', loginConfig: SSO_REQUIRED, role: 'MEMBER', expected: false },
    { scenario: 'the role may bypass SSO', loginConfig: SSO_REQUIRED, role: 'ADMIN', expected: true },
  ])('is $expected when $scenario', async ({ loginConfig, role, expected }) => {
    mockMembership(loginConfig, role);
    await expect(isPasswordLoginAllowedForUser(USER_ID)).resolves.toBe(expected);
  });

  it('allows passwords for someone without an active team', async () => {
    await expect(isPasswordLoginAllowedForUser(USER_ID)).resolves.toBe(true);
    expect(prismaMock.teamMember.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: USER_ID, team: { status: 'ACTIVE' } } }),
    );
  });

  it('refuses an initial password the member could not sign in with', async () => {
    mockMembership(SSO_REQUIRED);
    prismaMock.user.findUnique.mockResolvedValueOnce({ email: EMAIL }).mockResolvedValueOnce({ id: USER_ID, email: EMAIL, password: null });

    await expect(setPasswordForUser(USER_ID, 'first-password')).resolves.toEqual({
      error: expect.objectContaining({ message: expect.stringMatching(/team does not allow/) }),
    });

    expect(transactionUserUpdate).not.toHaveBeenCalled();
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });

  it('does not create a reset link and leaves an earlier one alone when the member cannot use a password', async () => {
    mockMembership(PASSWORD_DISABLED);
    resetTokenTable.rows.push({ userId: USER_ID, email: EMAIL, token: 'earlier', expiresAt: new Date(Date.now() + 60_000) });
    prismaMock.user.findMany.mockResolvedValue([{ id: USER_ID, password: 'hash', teamMembership: null }]);

    await expect(generatePasswordResetToken(EMAIL)).rejects.toBeInstanceOf(InvalidAction);

    expect(resetTokenTable.create).not.toHaveBeenCalled();
    expect(resetTokenTable.rows).toHaveLength(1);
  });

  it('still creates a reset link for a member who can use a password', async () => {
    mockMembership(PASSWORD_ALLOWED);
    prismaMock.user.findMany.mockResolvedValue([{ id: USER_ID, password: 'hash', teamMembership: null }]);

    await generatePasswordResetToken(EMAIL);

    expect(resetTokenTable.create).toHaveBeenCalledTimes(1);
  });

  it('rejects a reset link with the generic error once the policy no longer allows passwords', async () => {
    const token = 'issued-before-the-change';
    prismaMock.user.findMany.mockResolvedValue([{ id: USER_ID, password: 'hash', teamMembership: null }]);
    prismaMock.user.findUnique.mockResolvedValue({ id: USER_ID, email: EMAIL });
    resetTokenTable.rows.push({ userId: USER_ID, email: EMAIL, token, expiresAt: new Date(Date.now() + 60_000) });
    mockMembership(SSO_REQUIRED);

    await expect(resetUserPassword(EMAIL, token, 'new-password')).rejects.toBeInstanceOf(InvalidOrExpiredResetToken);

    expect(prismaMock.teamMember.findFirst).toHaveBeenCalled();
    expect(transactionUserUpdate).not.toHaveBeenCalled();
  });
});
