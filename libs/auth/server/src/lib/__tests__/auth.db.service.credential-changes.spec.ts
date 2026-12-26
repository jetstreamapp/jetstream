import { prisma } from '@jetstream/api-config';
import { createDbMock, type DbMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOrUpdateOtpAuthFactor,
  deleteAuthFactor,
  getUserActivity,
  handleSignInOrRegistration,
  hasRememberDeviceRecord,
  linkIdentityToUser,
  removeIdentityFromUser,
  resetUserPassword,
  revokeAllUserSessions,
  setPasswordForUser,
  toggleEnableDisableAuthFactor,
} from '../auth.db.service';
import { InvalidOrExpiredResetToken, PasswordReused } from '../auth.errors';
import { notifySessionsRevoked } from '../session-revocation';
import { applyOptionalFilters, describeFilter, filtersOf, rawStatements } from './db-mock.utils';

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

type ResetTokenFilter = { email?: string; token?: string; expiresAt?: { gt?: Date } };

/** An in-memory `PasswordResetToken` table that honours the predicates resetUserPassword relies on */
const resetTokenTable = vi.hoisted(() => {
  const rows: StoredResetToken[] = [];
  const matches = (row: StoredResetToken, filters: ResetTokenFilter[]) =>
    filters.every(
      (where) =>
        (where.email === undefined || row.email === where.email) &&
        (where.token === undefined || row.token === where.token) &&
        (where.expiresAt?.gt === undefined || row.expiresAt > where.expiresAt.gt),
    );
  return {
    rows,
    /** runs once, right after the next read resolves - the gap a concurrent request can land in */
    afterNextRead: null as null | (() => void),
    all: vi.fn(async (filters: ResetTokenFilter[]) => {
      const found = rows.filter((row) => matches(row, filters)).map((row) => ({ ...row, user: { teamMembership: null } }));
      const afterRead = resetTokenTable.afterNextRead;
      resetTokenTable.afterNextRead = null;
      afterRead?.();
      return found;
    }),
    deleteAndCount: vi.fn(async (filters: ResetTokenFilter[]) => {
      const remaining = rows.filter((row) => !matches(row, filters));
      const count = rows.length - remaining.length;
      rows.splice(0, rows.length, ...remaining);
      return count;
    }),
    create: vi.fn(async (data: StoredResetToken) => {
      rows.push({ ...data });
      return data;
    }),
  };
});

/** Password writes made inside a transaction, kept apart from the ones made outside of one */
const transactionUserUpdate = vi.hoisted(() => vi.fn());
const userUpdate = vi.hoisted(() => vi.fn());

vi.mock('@jetstream/api-config', async () => ({
  ENV: { JETSTREAM_AUTH_2FA_EMAIL_DEFAULT_VALUE: false, JETSTREAM_AUTH_OTP_SECRET: 'otp-secret' },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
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

const prismaMock = prisma as unknown as DbMock;
const db = prismaMock.orm.public;

let openTransactions = 0;

/**
 * Runs the callback on a copy of the shared mock (the service tells a transaction apart from the client by identity),
 * rolling the reset token table back if it throws
 */
async function runTransaction(callback: (tx: unknown) => unknown) {
  const snapshot = [...resetTokenTable.rows];
  openTransactions++;
  try {
    return await callback({ ...prismaMock });
  } catch (err) {
    resetTokenTable.rows.splice(0, resetTokenTable.rows.length, ...snapshot);
    throw err;
  } finally {
    openTransactions--;
  }
}

/** A query over the reset token table that keeps its own filters, so reads and deletes can honour them */
function resetTokenQuery(filters: ResetTokenFilter[] = []) {
  const query = {
    where: (filter: unknown) => resetTokenQuery([...filters, describeFilter(filter) as ResetTokenFilter]),
    select: () => query,
    include: () => query,
    orderBy: () => query,
    all: () => resetTokenTable.all(filters),
    deleteAndCount: () => resetTokenTable.deleteAndCount(filters),
    create: resetTokenTable.create,
  };
  return query;
}
Object.assign(prismaMock.orm.public, { PasswordResetToken: resetTokenQuery() });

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
  prismaMock.transaction.mockImplementation(runTransaction);
  prismaMock.query.mockResolvedValue([]);
  db.User.updateFirst.mockImplementation((data: unknown) => (openTransactions > 0 ? transactionUserUpdate(data) : userUpdate(data)));
  transactionUserUpdate.mockResolvedValue({ id: USER_ID });
  userUpdate.mockResolvedValue({ id: USER_ID });
  applyOptionalFilters(db.sessions);
  db.TeamMember.first.mockResolvedValue(null);
  db.AuthFactors.all.mockResolvedValue([]);
  db.AuthFactors.updateFirst.mockResolvedValue({});
  db.AuthFactors.upsert.mockResolvedValue({});
  db.AuthFactors.deleteFirst.mockResolvedValue({});
  db.AuthIdentity.create.mockResolvedValue({});
  db.AuthIdentity.deleteFirst.mockResolvedValue({});
  db.EmailChangeRequest.updateAndCount.mockResolvedValue(0);
  db.LoginActivity.all.mockResolvedValue([]);
  db.sessions.all.mockResolvedValue([]);
  db.sessions.deleteAndCount.mockResolvedValue(0);
  db.WebExtensionToken.all.mockResolvedValue([]);
  db.WebExtensionToken.deleteAndCount.mockResolvedValue(0);
  db.RememberedDevice.first.mockResolvedValue(null);
  db.RememberedDevice.updateFirst.mockResolvedValue({});
  db.RememberedDevice.deleteAndCount.mockResolvedValue(1);
  db.PasswordHistory.all.mockResolvedValue([]);
  db.PasswordHistory.create.mockResolvedValue({});
  db.User.first.mockReset();
  db.User.all.mockReset();
  db.User.firstOrThrow.mockReset();
  db.User.firstOrThrow.mockResolvedValue(AUTHENTICATED_USER);
});

describe('remembered devices are forgotten when factors or identities change', () => {
  function expectAllDevicesForgotten() {
    expect(db.RememberedDevice.deleteAndCount).toHaveBeenCalled();
    expect(filtersOf(db.RememberedDevice)).toEqual([{ userId: USER_ID }]);
  }

  it('when an authenticator app is added or replaced', async () => {
    await createOrUpdateOtpAuthFactor(USER, 'totp-secret');

    expect(prismaMock.transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.query).toHaveBeenCalledTimes(1);
    expect(db.AuthFactors.upsert).toHaveBeenCalledTimes(1);
    expectAllDevicesForgotten();
  });

  it.each([
    ['2fa-otp', 'enable'],
    ['2fa-otp', 'disable'],
    ['2fa-email', 'enable'],
    ['2fa-email', 'disable'],
  ] as const)('when %s is toggled to %s', async (type, action) => {
    await toggleEnableDisableAuthFactor(USER, type as never, action);

    expectAllDevicesForgotten();
  });

  it('when a factor is deleted', async () => {
    await deleteAuthFactor(USER, '2fa-otp');

    expect(db.AuthFactors.deleteFirst).toHaveBeenCalledTimes(1);
    expectAllDevicesForgotten();
  });

  it('when an identity is unlinked', async () => {
    db.User.firstOrThrow.mockResolvedValue({
      hasPasswordSet: true,
      identities: [{ provider: 'google', providerAccountId: 'google-1' }],
    });

    await removeIdentityFromUser(USER_ID, 'google', 'google-1', 'current-session');

    expect(db.AuthIdentity.deleteFirst).toHaveBeenCalledTimes(1);
    expectAllDevicesForgotten();
  });

  it('but not when the unlink is refused', async () => {
    db.User.firstOrThrow.mockResolvedValue({
      hasPasswordSet: false,
      identities: [{ provider: 'google', providerAccountId: 'google-1' }],
    });

    await expect(removeIdentityFromUser(USER_ID, 'google', 'google-1')).rejects.toThrow(/last identity/);

    expect(db.RememberedDevice.deleteAndCount).not.toHaveBeenCalled();
  });
});

describe('revokeAllUserSessions', () => {
  it('deletes sessions, tokens and remembered devices in one transaction, then drops the sockets', async () => {
    const deletedInTransaction: boolean[] = [];
    const recordDelete = async () => {
      deletedInTransaction.push(openTransactions > 0);
      return 0;
    };
    db.sessions.deleteAndCount.mockImplementationOnce(recordDelete);
    db.WebExtensionToken.deleteAndCount.mockImplementationOnce(recordDelete);
    db.RememberedDevice.deleteAndCount.mockImplementationOnce(recordDelete);

    await revokeAllUserSessions(USER_ID, 'keep-this-session');

    expect(prismaMock.transaction).toHaveBeenCalledTimes(1);
    expect(deletedInTransaction).toEqual([true, true, true]);
    expect(filtersOf(db.sessions)).toEqual([{ userId: USER_ID }, { sid: { neq: 'keep-this-session' } }]);
    expect(filtersOf(db.WebExtensionToken)).toEqual([{ userId: USER_ID }]);
    expect(filtersOf(db.RememberedDevice)).toEqual([{ userId: USER_ID }]);
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'user', userId: USER_ID, exceptSessionId: 'keep-this-session' });
  });

  it('still drops the sockets, and reports the failure, when the remembered device delete fails', async () => {
    db.RememberedDevice.deleteAndCount.mockRejectedValueOnce(new Error('connection lost'));

    await expect(revokeAllUserSessions(USER_ID)).rejects.toThrow('connection lost');

    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'user', userId: USER_ID, exceptSessionId: undefined });
  });

  it('leaves the notification to the caller when it runs inside the caller transaction', async () => {
    const transactionClient = createDbMock();
    const tx = transactionClient.orm.public;

    await revokeAllUserSessions(USER_ID, null, transactionClient as never);

    for (const model of [tx.sessions, tx.WebExtensionToken, tx.RememberedDevice]) {
      expect(model.deleteAndCount).toHaveBeenCalledTimes(1);
      expect(filtersOf(model)).toEqual([{ userId: USER_ID }]);
    }
    expect(prismaMock.transaction).not.toHaveBeenCalled();
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });
});

describe('resetUserPassword consumes exactly the submitted token', () => {
  beforeEach(() => {
    db.User.firstOrThrow.mockResolvedValue({ email: EMAIL });
  });

  const OLD_TOKEN = '11111111-1111-4111-8111-111111111111';
  const NEW_TOKEN = '22222222-2222-4222-8222-222222222222';
  const inTenMinutes = () => new Date(Date.now() + 10 * 60_000);

  function storeToken(token: string, expiresAt = inTenMinutes()) {
    resetTokenTable.rows.push({ userId: USER_ID, email: EMAIL, token, expiresAt });
  }

  function expectPasswordUnchanged() {
    expect(db.User.updateFirst).not.toHaveBeenCalled();
    expect(db.sessions.deleteAndCount).not.toHaveBeenCalled();
  }

  it('uses the transaction client for the password and restores the token if history fails', async () => {
    storeToken(OLD_TOKEN);
    db.PasswordHistory.create.mockRejectedValueOnce(new Error('history failed'));
    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'new-password')).rejects.toThrow('history failed');
    expect(prismaMock.query).toHaveBeenCalledBefore(db.PasswordHistory.all);
    expect(transactionUserUpdate).toHaveBeenCalledOnce();
    expect(userUpdate).not.toHaveBeenCalled();
    expect(resetTokenTable.rows).toHaveLength(1);
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });

  it('rolls back the reset claim when session deletion fails', async () => {
    storeToken(OLD_TOKEN);
    db.sessions.deleteAndCount.mockRejectedValueOnce(new Error('session deletion failed'));
    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'new-password')).rejects.toThrow('session deletion failed');
    expect(resetTokenTable.rows).toHaveLength(1);
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });

  it('disconnects sockets when the commit outcome is unknown after the sessions were deleted', async () => {
    storeToken(OLD_TOKEN);
    prismaMock.transaction.mockImplementationOnce(async (callback: (tx: unknown) => unknown) => {
      await runTransaction(callback);
      throw new Error('connection lost on commit');
    });
    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'new-password')).rejects.toThrow('connection lost on commit');
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'user', userId: USER_ID, exceptSessionId: undefined });
  });

  it('rejects a second initial password after a concurrent change commits', async () => {
    db.User.first
      .mockResolvedValueOnce({ email: EMAIL })
      .mockResolvedValueOnce({ id: USER_ID, email: EMAIL, password: 'hashed-first-password' });
    const result = await setPasswordForUser(USER_ID, 'second-password');
    expect(result).toEqual({ error: expect.objectContaining({ message: expect.stringMatching(/already set/) }) });
    // Address lock, then the row lock, then the read the decision is made on
    const [addressLock, rowLock] = rawStatements(prismaMock);
    expect(addressLock.sql).toContain('pg_advisory_xact_lock');
    expect(rowLock.sql).toContain('FOR UPDATE');
    expect(addressLock.order).toBeLessThan(rowLock.order);
    expect(rowLock.order).toBeLessThan(db.User.first.mock.invocationCallOrder[1]);
    expectPasswordUnchanged();
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });

  it('preserves the current session when setting the initial password', async () => {
    db.User.first.mockResolvedValueOnce({ email: EMAIL }).mockResolvedValueOnce({ id: USER_ID, email: EMAIL, password: null });
    db.User.first.mockResolvedValueOnce(null);
    db.User.firstOrThrow.mockResolvedValueOnce(AUTHENTICATED_USER);
    await setPasswordForUser(USER_ID, 'first-password', 'current');
    expect(db.sessions.deleteAndCount).toHaveBeenCalledOnce();
    expect(filtersOf(db.sessions)).toEqual([{ userId: USER_ID }, { sid: { neq: 'current' } }]);
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'user', userId: USER_ID, exceptSessionId: 'current' });
  });

  it('refuses an initial password when any other account sharing the address already has one', async () => {
    db.User.first.mockResolvedValueOnce({ email: EMAIL }).mockResolvedValueOnce({ id: USER_ID, email: EMAIL, password: null });
    db.User.first.mockResolvedValueOnce({ id: 'another-user' });
    const result = await setPasswordForUser(USER_ID, 'first-password');
    expect(result).toEqual({ error: expect.objectContaining({ message: expect.stringMatching(/another user with the same email/) }) });
    // The lookup filters on the password itself, so an account without one cannot hide one that has it
    expect(filtersOf(db.User).slice(-2)).toEqual([{ email: EMAIL, hasPasswordSet: true }, { id: { neq: USER_ID } }]);
    expectPasswordUnchanged();
  });

  it('refuses an initial password when the address changed before the lock was taken', async () => {
    db.User.first.mockResolvedValueOnce({ email: EMAIL }).mockResolvedValueOnce({ id: USER_ID, email: 'new@example.com', password: null });
    const result = await setPasswordForUser(USER_ID, 'first-password');
    expect(result).toEqual({ error: expect.objectContaining({ message: expect.stringMatching(/email address changed/) }) });
    expectPasswordUnchanged();
  });

  it('changes the password, clears every token for the email and revokes sessions', async () => {
    storeToken(OLD_TOKEN);
    storeToken(NEW_TOKEN);

    await expect(resetUserPassword('Person@Example.com', OLD_TOKEN, 'new-password')).resolves.toBe(USER_ID);

    expect(transactionUserUpdate).toHaveBeenCalledWith(expect.objectContaining({ password: 'hashed-password' }));
    expect(filtersOf(db.User)).toContainEqual({ id: USER_ID });
    expect(filtersOf(db.EmailChangeRequest)).toEqual([{ userId: USER_ID, status: 'PENDING' }]);
    expect(db.EmailChangeRequest.updateAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'CANCELLED', resolvedVia: 'PASSWORD_RESET', resolvedAt: expect.any(Date) }),
    );
    expect(resetTokenTable.rows).toEqual([]);
    expect(notifySessionsRevoked).toHaveBeenCalledWith({ type: 'user', userId: USER_ID, exceptSessionId: undefined });
  });

  it('cancels pending email change requests when setting a password', async () => {
    db.User.first.mockResolvedValueOnce({ email: EMAIL }).mockResolvedValueOnce({ id: USER_ID, email: EMAIL, password: null });
    db.User.first.mockResolvedValueOnce(null);
    db.User.firstOrThrow.mockResolvedValueOnce(AUTHENTICATED_USER);

    await setPasswordForUser(USER_ID, 'first-password', 'current');

    expect(filtersOf(db.EmailChangeRequest)).toEqual([{ userId: USER_ID, status: 'PENDING' }]);
    expect(db.EmailChangeRequest.updateAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'CANCELLED', resolvedVia: 'PASSWORD_CHANGE', resolvedAt: expect.any(Date) }),
    );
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
    db.User.firstOrThrow.mockResolvedValue({ email: 'moved@example.com' });

    await expect(resetUserPassword(EMAIL, OLD_TOKEN, 'new-password')).rejects.toBeInstanceOf(InvalidOrExpiredResetToken);

    // Read under the user row lock, which completing an email change takes as well
    expect(prismaMock.query).toHaveBeenCalledBefore(db.User.firstOrThrow);
    expectPasswordUnchanged();
    expect(notifySessionsRevoked).not.toHaveBeenCalled();
  });

  it('accepts a token for an account whose stored address differs only in case', async () => {
    storeToken(OLD_TOKEN);
    db.User.firstOrThrow.mockResolvedValue({ email: 'Person@Example.com' });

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
    expect(resetTokenTable.deleteAndCount).not.toHaveBeenCalled();
    expect(resetTokenTable.rows.map(({ token }) => token)).toEqual([OLD_TOKEN]);
  });

  it('puts the same token back when the new password was used recently, so the user can retry', async () => {
    const expiresAt = inTenMinutes();
    storeToken(OLD_TOKEN, expiresAt);
    const { verifyPassword } = await import('../auth.utils');
    db.PasswordHistory.all.mockResolvedValue([{ password: 'old-hash' }]);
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
      db.User.first.mockResolvedValue(null);
      const onIdentityLinked = vi.fn();

      await linkIdentityToUser({ userId: USER_ID, provider: 'google', providerUser, onIdentityLinked });

      expect(db.AuthIdentity.create).toHaveBeenCalledTimes(1);
      expect(onIdentityLinked).toHaveBeenCalledExactlyOnceWith(linkedEvent);
    });

    it('does not fire when the identity is already linked to this user (no-op)', async () => {
      db.User.first.mockResolvedValue(AUTHENTICATED_USER);
      const onIdentityLinked = vi.fn();

      await linkIdentityToUser({ userId: USER_ID, provider: 'google', providerUser, onIdentityLinked });

      expect(db.AuthIdentity.create).not.toHaveBeenCalled();
      expect(onIdentityLinked).not.toHaveBeenCalled();
    });

    it('does not fire when the insert fails (e.g. a concurrent link won the unique constraint)', async () => {
      db.User.first.mockResolvedValue(null);
      db.AuthIdentity.create.mockRejectedValue(new Error('Unique constraint failed'));
      const onIdentityLinked = vi.fn();

      await expect(linkIdentityToUser({ userId: USER_ID, provider: 'google', providerUser, onIdentityLinked })).rejects.toThrow();

      expect(onIdentityLinked).not.toHaveBeenCalled();
    });

    it('keeps the link when the notification itself throws', async () => {
      db.User.first.mockResolvedValue(null);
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
      db.User.first.mockResolvedValue(null);
      db.User.all.mockResolvedValue([AUTHENTICATED_USER]);
      const onIdentityLinked = vi.fn();

      await signIn(onIdentityLinked);

      expect(db.AuthIdentity.create).toHaveBeenCalledTimes(1);
      expect(onIdentityLinked).toHaveBeenCalledExactlyOnceWith(linkedEvent);
    });

    it('still fires when a later sign-in step fails after the link was committed', async () => {
      db.User.first.mockResolvedValue(null);
      db.User.all.mockResolvedValue([AUTHENTICATED_USER]);
      // the reload that follows the insert - the identity row is already committed at this point
      db.User.firstOrThrow.mockRejectedValue(new Error('database went away'));
      const onIdentityLinked = vi.fn();

      await expect(signIn(onIdentityLinked)).rejects.toThrow();

      expect(db.AuthIdentity.create).toHaveBeenCalledTimes(1);
      expect(onIdentityLinked).toHaveBeenCalledExactlyOnceWith(linkedEvent);
    });

    it('does not fire for an ordinary sign in with an identity that is already linked', async () => {
      db.User.first.mockResolvedValue(AUTHENTICATED_USER);
      const onIdentityLinked = vi.fn();

      await signIn(onIdentityLinked);

      expect(db.AuthIdentity.create).not.toHaveBeenCalled();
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
    db.RememberedDevice.first.mockResolvedValue(storedRecord);

    await expect(
      hasRememberDeviceRecord({ userId: USER_ID, deviceId: 'device-token', ipAddress: '127.0.0.1', userAgent: null }),
    ).resolves.toBe(false);
    expect(db.RememberedDevice.updateFirst).not.toHaveBeenCalled();
  });

  it('fails closed when the stored record has a userAgent and the request sends an empty User-Agent', async () => {
    db.RememberedDevice.first.mockResolvedValue(storedRecord);

    await expect(
      hasRememberDeviceRecord({ userId: USER_ID, deviceId: 'device-token', ipAddress: '127.0.0.1', userAgent: '' }),
    ).resolves.toBe(false);
    expect(db.RememberedDevice.updateFirst).not.toHaveBeenCalled();
  });

  it('allows a matching User-Agent and refreshes the record', async () => {
    db.RememberedDevice.first.mockResolvedValue(storedRecord);

    await expect(
      hasRememberDeviceRecord({
        userId: USER_ID,
        deviceId: 'device-token',
        ipAddress: '127.0.0.1',
        userAgent: storedRecord.userAgent,
      }),
    ).resolves.toBe(true);
    expect(db.RememberedDevice.updateFirst).toHaveBeenCalledTimes(1);
  });

  it('allows when the stored record has no userAgent', async () => {
    db.RememberedDevice.first.mockResolvedValue({ ...storedRecord, userAgent: null });

    await expect(
      hasRememberDeviceRecord({ userId: USER_ID, deviceId: 'device-token', ipAddress: '127.0.0.1', userAgent: null }),
    ).resolves.toBe(true);
    expect(db.RememberedDevice.updateFirst).toHaveBeenCalledTimes(1);
  });
});

describe('getUserActivity', () => {
  it('filters out OAUTH_INIT and DELETE_ACCOUNT by action rather than method', async () => {
    db.LoginActivity.all.mockResolvedValue([]);

    await getUserActivity(USER_ID);

    expect(filtersOf(db.LoginActivity)).toEqual([{ userId: USER_ID }, { action: { notIn: ['OAUTH_INIT', 'DELETE_ACCOUNT'] } }]);
  });
});
