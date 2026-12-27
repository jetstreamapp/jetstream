import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isVerifiedCredentialCurrent, removeIdentityFromUser, removePasswordFromUser, verifyPasswordForUserId } from '../auth.db.service';
import { AccountLocked, InvalidCredentials, PasswordResetRequired } from '../auth.errors';

/**
 * Locks in that step-up password verification is scoped by userId.
 *
 * User.email carries no unique constraint (production contains duplicates, and the sign-in paths
 * have explicit multi-match handling for them). The login helper resolves the account by email via
 * findFirst, which for a duplicated address returns an arbitrary row. Reusing it for step-up would
 * accept a different user's password as proof of identity AND charge that unrelated user's
 * failed-attempt counter, handing anyone sharing an email address a lockout weapon.
 */

const prismaMock = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findFirst: vi.fn(),
    findFirstOrThrow: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  authFactors: { findFirstOrThrow: vi.fn() },
  authIdentity: { delete: vi.fn() },
  emailChangeRequest: { updateMany: vi.fn() },
  sessions: { findMany: vi.fn(), deleteMany: vi.fn() },
  webExtensionToken: { findMany: vi.fn(), deleteMany: vi.fn() },
  rememberedDevice: { deleteMany: vi.fn() },
  $queryRaw: vi.fn(),
  $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback(prismaMock)),
}));

const authUtilsMock = vi.hoisted(() => ({
  verifyPassword: vi.fn(),
  hashPassword: vi.fn(),
  timingSafeStringCompare: vi.fn(),
  checkUserAgentSimilarity: vi.fn(),
  hashOpaqueToken: vi.fn(),
  maskEmail: vi.fn(),
  REMEMBER_DEVICE_DAYS: 30,
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: {},
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  prisma: prismaMock,
  DbCacheProvider: class {
    static cleanupExpired = vi.fn();
    consumeOnceAsync = vi.fn();
  },
}));

vi.mock('../auth.utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth.utils')>();
  return { ...actual, ...authUtilsMock };
});

const USER_A = 'aaaaaaaa-0000-0000-0000-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-0000-0000-0000-bbbbbbbbbbbb';
const SHARED_EMAIL = 'shared@example.com';

/**
 * verifyPasswordForUserId reads the user three times via findUnique, in order:
 * 1. its own {id, password} lookup, 2. isAccountLocked, 3. isPasswordResetRequired (correct password only).
 */
function mockUserLookups({
  password,
  lockedUntil = null,
  forcePasswordReset = false,
}: {
  password: string | null;
  lockedUntil?: Date | null;
  forcePasswordReset?: boolean;
}) {
  prismaMock.user.findUnique
    .mockResolvedValueOnce({ id: USER_A, email: SHARED_EMAIL, password })
    .mockResolvedValueOnce({ lockedUntil, failedLoginAttempts: 0 })
    .mockResolvedValueOnce({ forcePasswordReset, passwordResetReason: forcePasswordReset ? 'Admin initiated' : null })
    .mockResolvedValue({ failedLoginAttempts: 0, lockedUntil: null });
}

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks does not drain queued mockResolvedValueOnce values, and the early-return paths
  // below leave some unconsumed - they would otherwise surface as the first result in the next test.
  prismaMock.user.findUnique.mockReset();
  prismaMock.$transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback(prismaMock));
  // recordFailedLoginAttempt: the single UPDATE ... RETURNING statement
  prismaMock.$queryRaw.mockReset();
  prismaMock.$queryRaw.mockResolvedValue([{ failedLoginAttempts: 1 }]);
  // resetFailedLoginAttemptsUnlessLocked: one row updated means the account was not locked
  prismaMock.user.updateMany.mockResolvedValue({ count: 1 });
});

/** The bound values of the tagged-template `$queryRaw` call (everything after the strings array) */
function getFailedAttemptQuery() {
  expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
  const [sqlStrings, ...boundValues] = prismaMock.$queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
  return { sql: sqlStrings.join('?'), boundValues };
}

const AUTHENTICATED_USER_A = {
  id: USER_A,
  name: 'User A',
  email: SHARED_EMAIL,
  emailVerified: true,
  tosAcceptedVersion: null,
  authFactors: [],
  teamMembership: null,
  password: 'hash-for-a',
  passwordUpdatedAt: null as Date | null,
};

describe('verifyPasswordForUserId', () => {
  it('should resolve the account by id, not by email', async () => {
    mockUserLookups({ password: 'hash-for-a' });
    authUtilsMock.verifyPassword.mockResolvedValue(true);
    prismaMock.user.findFirstOrThrow.mockResolvedValue(AUTHENTICATED_USER_A);

    await verifyPasswordForUserId(USER_A, 'password-a');

    expect(prismaMock.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: USER_A } }));
    // The email-keyed lookup used by the login path must not appear anywhere here.
    const emailLookups = prismaMock.user.findFirst.mock.calls.filter(([args]) => 'email' in ((args?.where as object) ?? {}));
    expect(emailLookups).toHaveLength(0);
  });

  it('should reject user B password when verifying against user A, even on a shared email', async () => {
    // Only user A's hash is ever loaded, so user B's password cannot match.
    mockUserLookups({ password: 'hash-for-a' });
    authUtilsMock.verifyPassword.mockResolvedValue(false);

    const { error } = await verifyPasswordForUserId(USER_A, 'password-belonging-to-b');

    expect(error).toBeInstanceOf(InvalidCredentials);
    expect(authUtilsMock.verifyPassword).toHaveBeenCalledWith('password-belonging-to-b', 'hash-for-a');
    // Failed-attempt accounting must land on A - the account actually being verified - never on B.
    const { boundValues } = getFailedAttemptQuery();
    expect(boundValues).toContain(USER_A);
    expect(boundValues).not.toContain(USER_B);
  });

  it('should count a failed attempt and set the lock in a single statement', async () => {
    mockUserLookups({ password: 'hash-for-a' });
    authUtilsMock.verifyPassword.mockResolvedValue(false);
    prismaMock.$queryRaw.mockResolvedValue([{ failedLoginAttempts: 999 }]);
    const startedAt = Date.now();

    const { error } = await verifyPasswordForUserId(USER_A, 'wrong');

    expect(error).toBeInstanceOf(AccountLocked);
    // No second write that a concurrent success/reset could slip in front of, or that could fail on its own
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    expect(prismaMock.user.updateMany).not.toHaveBeenCalled();
    const { sql, boundValues } = getFailedAttemptQuery();
    expect(sql).toMatch(/"failedLoginAttempts" = "failedLoginAttempts" \+ 1/);
    expect(sql).toMatch(/"lockedUntil" = CASE\s+WHEN "failedLoginAttempts" \+ 1 >= \? THEN \?\s+ELSE "lockedUntil"/);
    const lockedUntil = boundValues.find((value): value is Date => value instanceof Date && value.getTime() > startedAt + 1000);
    expect(lockedUntil).toBeInstanceOf(Date);
  });

  it('should report invalid credentials, not a lock, while attempts remain', async () => {
    mockUserLookups({ password: 'hash-for-a' });
    authUtilsMock.verifyPassword.mockResolvedValue(false);
    prismaMock.$queryRaw.mockResolvedValue([{ failedLoginAttempts: 1 }]);

    const { error } = await verifyPasswordForUserId(USER_A, 'wrong');

    expect(error).toBeInstanceOf(InvalidCredentials);
  });

  it('should only clear the counters of an account that is still unlocked after the password compare', async () => {
    mockUserLookups({ password: 'hash-for-a' });
    authUtilsMock.verifyPassword.mockResolvedValue(true);
    prismaMock.user.findFirstOrThrow.mockResolvedValue(AUTHENTICATED_USER_A);
    const startedAt = new Date();

    const result = await verifyPasswordForUserId(USER_A, 'password-a');

    expect(result.error).toBeNull();
    expect(result).toMatchObject({ user: { id: USER_A } });
    expect(prismaMock.user.update).not.toHaveBeenCalled();
    expect(prismaMock.user.updateMany).toHaveBeenCalledTimes(1);
    const [{ where, data }] = prismaMock.user.updateMany.mock.calls[0];
    expect(data).toEqual({ failedLoginAttempts: 0, lockedUntil: null });
    expect(where).toEqual({ id: USER_A, OR: [{ lockedUntil: null }, { lockedUntil: { lte: expect.any(Date) } }] });
    expect(where.OR[1].lockedUntil.lte.getTime()).toBeGreaterThanOrEqual(startedAt.getTime());
    expect(where.OR[1].lockedUntil.lte.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it.each([
    ['password', { password: 'new-hash' }],
    ['password removal', { password: null }],
    ['email address', { email: 'new-address@example.com' }],
  ])('should refuse a correct password when the %s changed during the password compare', async (_, change) => {
    mockUserLookups({ password: 'hash-for-a' });
    authUtilsMock.verifyPassword.mockResolvedValue(true);
    prismaMock.user.findFirstOrThrow.mockResolvedValue({ ...AUTHENTICATED_USER_A, ...change });

    const result = await verifyPasswordForUserId(USER_A, 'password-a');

    expect(result.error).toBeInstanceOf(InvalidCredentials);
    expect('user' in result ? result.user : undefined).toBeUndefined();
  });

  it('should refuse a correct password when the account was locked during the password compare', async () => {
    // A parallel burst: this request passed the lock check, then other guesses reached the threshold while it hashed
    mockUserLookups({ password: 'hash-for-a' });
    authUtilsMock.verifyPassword.mockResolvedValue(true);
    prismaMock.user.updateMany.mockResolvedValue({ count: 0 });

    const result = await verifyPasswordForUserId(USER_A, 'password-a');

    expect(result.error).toBeInstanceOf(AccountLocked);
    expect('user' in result ? result.user : undefined).toBeUndefined();
    expect(prismaMock.user.findFirstOrThrow).not.toHaveBeenCalled();
    // a correct guess is not charged as a failed attempt either
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it('should answer a correct guess that lands after the lock exactly like a wrong one', async () => {
    // Whoever sent the burst sees every response. A difference in wording, in the fields returned or in the number of
    // lookups would single out the guess that was the right password, to be used once the lock expires.
    mockUserLookups({ password: 'hash-for-a' });
    authUtilsMock.verifyPassword.mockResolvedValue(true);
    prismaMock.user.updateMany.mockResolvedValue({ count: 0 });
    const correctGuess = await verifyPasswordForUserId(USER_A, 'password-a');
    const lookupsForCorrectGuess = prismaMock.user.findUnique.mock.calls.length;

    prismaMock.user.findUnique.mockReset();
    mockUserLookups({ password: 'hash-for-a' });
    authUtilsMock.verifyPassword.mockResolvedValue(false);
    prismaMock.$queryRaw.mockResolvedValue([{ failedLoginAttempts: 999 }]);
    const wrongGuess = await verifyPasswordForUserId(USER_A, 'wrong');

    expect(correctGuess.error).toBeInstanceOf(AccountLocked);
    expect(wrongGuess.error).toBeInstanceOf(AccountLocked);
    expect(correctGuess.error?.message).toBe(wrongGuess.error?.message);
    expect({ ...correctGuess.error }).toEqual({ ...wrongGuess.error });
    expect(prismaMock.user.findUnique.mock.calls.length).toBe(lookupsForCorrectGuess);
  });

  it('should spend a constant-cost compare when the account has no password', async () => {
    // Keeps a passwordless account indistinguishable by response time from a wrong password.
    prismaMock.user.findUnique.mockResolvedValue({ id: USER_A, password: null });
    authUtilsMock.verifyPassword.mockResolvedValue(false);

    const { error } = await verifyPasswordForUserId(USER_A, 'anything');

    expect(error).toBeInstanceOf(InvalidCredentials);
    expect(authUtilsMock.verifyPassword).toHaveBeenCalledTimes(1);
  });

  it('should spend a constant-cost compare when the account does not exist', async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);
    authUtilsMock.verifyPassword.mockResolvedValue(false);

    const { error } = await verifyPasswordForUserId(USER_A, 'anything');

    expect(error).toBeInstanceOf(InvalidCredentials);
    expect(authUtilsMock.verifyPassword).toHaveBeenCalledTimes(1);
  });

  it('should surface a locked account before doing any bcrypt work', async () => {
    mockUserLookups({ password: 'hash-for-a', lockedUntil: new Date(Date.now() + 60_000) });

    const { error } = await verifyPasswordForUserId(USER_A, 'password-a');

    expect(error).toBeInstanceOf(AccountLocked);
    expect(authUtilsMock.verifyPassword).not.toHaveBeenCalled();
  });

  it('should refuse a correct password when an admin has forced a password reset', async () => {
    mockUserLookups({ password: 'hash-for-a', forcePasswordReset: true });
    authUtilsMock.verifyPassword.mockResolvedValue(true);

    const result = await verifyPasswordForUserId(USER_A, 'password-a');

    expect(result.error).toBeInstanceOf(PasswordResetRequired);
    expect('user' in result ? result.user : undefined).toBeUndefined();
    expect(prismaMock.user.findFirstOrThrow).not.toHaveBeenCalled();
  });

  it('should answer a wrong password the same whether or not a password reset is forced', async () => {
    authUtilsMock.verifyPassword.mockResolvedValue(false);
    mockUserLookups({ password: 'hash-for-a' });
    const { error: regularError } = await verifyPasswordForUserId(USER_A, 'wrong');

    prismaMock.user.findUnique.mockReset();
    prismaMock.$queryRaw.mockClear();
    mockUserLookups({ password: 'hash-for-a', forcePasswordReset: true });
    const { error: forcedResetError } = await verifyPasswordForUserId(USER_A, 'wrong');

    expect(forcedResetError).toBeInstanceOf(InvalidCredentials);
    expect(forcedResetError?.message).toBe(regularError?.message);
    // and it is charged as a failed attempt like any other
    expect(getFailedAttemptQuery().boundValues).toContain(USER_A);
  });
});

/**
 * Only an OAuth identity counts as an alternative login method. Credentials users have no AuthIdentity
 * rows at all, and SSO identities depend on the team's SSO configuration, so neither may be left
 * without a password.
 */
describe('removePasswordFromUser', () => {
  const AUTHENTICATED_USER = {
    id: USER_A,
    name: 'User A',
    email: 'a@example.com',
    emailVerified: true,
    tosAcceptedVersion: null,
    authFactors: [],
    teamMembership: null,
  };

  function mockUser({ password = 'hash-for-a', identityTypes }: { password?: string | null; identityTypes: ('oauth' | 'sso')[] }) {
    prismaMock.user.findUniqueOrThrow.mockResolvedValueOnce({
      id: USER_A,
      password,
      identities: identityTypes.map((type) => ({ type, provider: type === 'oauth' ? 'google' : 'saml' })),
    });
  }

  it('should reject removing the password when the user has no identities', async () => {
    mockUser({ identityTypes: [] });

    const result = await removePasswordFromUser(USER_A);

    expect(result).toEqual({ error: expect.any(Error) });
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('should reject removing the password when the user only has an SSO identity', async () => {
    mockUser({ identityTypes: ['sso'] });

    const result = await removePasswordFromUser(USER_A);

    expect(result).toEqual({ error: expect.any(Error) });
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('should reject when the user has no password set', async () => {
    mockUser({ password: null, identityTypes: ['oauth'] });

    const result = await removePasswordFromUser(USER_A);

    expect(result).toEqual({ error: new Error('Password is not set') });
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('should remove the password when the user has an OAuth identity', async () => {
    mockUser({ identityTypes: ['oauth'] });
    prismaMock.user.update.mockResolvedValueOnce(AUTHENTICATED_USER);

    const result = await removePasswordFromUser(USER_A);

    expect(result).toEqual(AUTHENTICATED_USER);
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.emailChangeRequest.updateMany).toHaveBeenCalledWith({
      where: { userId: USER_A, status: 'PENDING' },
      data: expect.objectContaining({ status: 'CANCELLED', resolvedVia: 'PASSWORD_CHANGE' }),
    });
    // The user row lock must be held before the login methods are checked, or a concurrent unlink can slip in
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.user.findUniqueOrThrow.mock.invocationCallOrder[0]);
    expect(prismaMock.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: USER_A }, data: expect.objectContaining({ password: null }) }),
    );
  });

  it('should remove the password when the user has both OAuth and SSO identities', async () => {
    mockUser({ identityTypes: ['oauth', 'sso'] });
    prismaMock.user.update.mockResolvedValueOnce(AUTHENTICATED_USER);

    const result = await removePasswordFromUser(USER_A);

    expect(result).toEqual(AUTHENTICATED_USER);
    expect(prismaMock.user.update).toHaveBeenCalledTimes(1);
  });
});

describe('removeIdentityFromUser', () => {
  beforeEach(() => {
    prismaMock.sessions.findMany.mockResolvedValue([]);
    prismaMock.webExtensionToken.findMany.mockResolvedValue([]);
  });

  it('should reject removing the last identity when no password is set', async () => {
    prismaMock.user.findFirstOrThrow.mockResolvedValueOnce({
      hasPasswordSet: false,
      identities: [{ provider: 'google', providerAccountId: 'google-a' }],
    });

    await expect(removeIdentityFromUser(USER_A, 'google', 'google-a')).rejects.toThrow(
      'Cannot remove the last identity without a password set',
    );
    expect(prismaMock.authIdentity.delete).not.toHaveBeenCalled();
  });

  it('should take the user row lock before checking the remaining login methods', async () => {
    prismaMock.user.findFirstOrThrow.mockResolvedValueOnce({
      hasPasswordSet: true,
      identities: [{ provider: 'google', providerAccountId: 'google-a' }],
    });

    await removeIdentityFromUser(USER_A, 'google', 'google-a');

    // Without the lock held first, a concurrent password removal can pass its own check and leave no login method
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.user.findFirstOrThrow.mock.invocationCallOrder[0]);
    expect(prismaMock.authIdentity.delete).toHaveBeenCalledWith({
      where: { userId: USER_A, provider_providerAccountId: { provider: 'google', providerAccountId: 'google-a' } },
    });
  });
});

describe('isVerifiedCredentialCurrent', () => {
  const passwordUpdatedAt = new Date('2026-01-01T00:00:00.000Z');
  const verifiedCredential = { userId: USER_A, email: SHARED_EMAIL, passwordUpdatedAt };

  it.each([
    ['nothing changed', { email: SHARED_EMAIL, passwordUpdatedAt: new Date(passwordUpdatedAt) }, true],
    ['the password changed', { email: SHARED_EMAIL, passwordUpdatedAt: new Date('2026-01-02T00:00:00.000Z') }, false],
    ['the email changed', { email: 'new-address@example.com', passwordUpdatedAt }, false],
    ['the account was deleted', null, false],
  ])('reads the account under its row lock when %s', async (_, user, expected) => {
    prismaMock.user.findUnique.mockResolvedValue(user);

    await expect(isVerifiedCredentialCurrent(verifiedCredential)).resolves.toBe(expected);

    expect(prismaMock.$queryRaw.mock.calls[0][0].join('?')).toContain('FOR UPDATE');
    expect(prismaMock.$queryRaw).toHaveBeenCalledBefore(prismaMock.user.findUnique);
  });

  it('treats an account whose password never had a change date as current', async () => {
    prismaMock.user.findUnique.mockResolvedValue({ email: SHARED_EMAIL, passwordUpdatedAt: null });

    await expect(isVerifiedCredentialCurrent({ ...verifiedCredential, passwordUpdatedAt: null })).resolves.toBe(true);
  });
});
