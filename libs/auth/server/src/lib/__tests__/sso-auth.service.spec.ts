import { prisma } from '@jetstream/api-config';
import type { DbMock } from '@jetstream/prisma/testing';
import { SeatLimitError } from '@jetstream/team-seats';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailAddressInUseError, getLoginConfiguration, lockUnusedEmailAddressOrThrow } from '../auth.db.service';
import { ProviderNotAllowed, SsoAutoProvisioningDisabled, SsoInvalidAction, SsoLicenseLimitExceeded } from '../auth.errors';
import { initSession } from '../auth.service';
import { buildSsoProviderAccountId, handleSsoLogin, linkSsoIdentity, resolveSsoUser } from '../sso-auth.service';
import { describeFilter, filtersOf } from './db-mock.utils';

const loggerMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

const prismaMock = prisma as unknown as DbMock;
const db = prismaMock.orm.public;

const teamSeatsMock = vi.hoisted(() => ({
  withTeamLock: vi.fn(),
  assertSeatAvailable: vi.fn(),
  addMemberFromInvitation: vi.fn(),
  findDefaultAccessProfileId: vi.fn(),
}));

const auditLogMock = vi.hoisted(() => ({ createTeamAuditLog: vi.fn() }));

vi.mock('@jetstream/api-config', async () => ({
  ENV: {},
  logger: loggerMock,
  prisma: (await vi.importActual<typeof import('@jetstream/prisma/testing')>('@jetstream/prisma/testing')).createDbMock(),
}));

// The lock runs its callback against the prisma mock; seat math (isBillableRole) and SeatLimitError stay real.
vi.mock('@jetstream/team-seats', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jetstream/team-seats')>();
  return { ...actual, ...teamSeatsMock };
});

vi.mock('@jetstream/audit-logs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jetstream/audit-logs')>();
  return { ...actual, ...auditLogMock };
});

vi.mock('@jetstream/auth/types', () => ({
  AuthenticatedUserSchema: {
    parse: (value: unknown) => value,
  },
}));

vi.mock('../auth-logging.db.service', () => ({ createUserActivity: vi.fn() }));

vi.mock('../auth.db.service', () => ({
  // Both run against the same mock model the service would
  selectAuthenticatedUser: (client?: { orm: typeof prisma.orm }) => (client ?? prisma).orm.public.User,
  findUserById_UNSAFE: (id: string) => prisma.orm.public.User.where({ id }).firstOrThrow(),
  discoverSsoByDomain: vi.fn(),
  EmailAddressInUseError: class EmailAddressInUseError extends Error {},
  getLoginConfiguration: vi.fn(),
  lockUnusedEmailAddressOrThrow: vi.fn(),
}));

vi.mock('../auth.service', () => ({ initSession: vi.fn() }));

const fakeUser = (overrides: Record<string, unknown> = {}) => ({
  id: 'user-1',
  email: 'user@example.com',
  ...overrides,
});

/** An error `isUniqueConstraintError` recognizes */
function uniqueConstraintError(): Error {
  return Object.assign(new Error('unique_violation'), { kind: 'sql_query', sqlState: '23505' });
}

type IdentityFilter = Record<string, unknown>;

/** The identity filter of every user lookup made through `identities.some` */
function identityLookups(): IdentityFilter[] {
  return (filtersOf(db.User) as Array<{ identities?: { some: IdentityFilter } }>).flatMap(({ identities }) =>
    identities ? [identities.some] : [],
  );
}

describe('resolveSsoUser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.AuthIdentity.updateAndCount.mockResolvedValue(1);
    db.WebExtensionToken.updateAndCount.mockResolvedValue(0);
  });

  it('returns the user identified by the config-prefixed subject when an AuthIdentity matches', async () => {
    db.User.first.mockResolvedValueOnce(fakeUser());

    const result = await resolveSsoUser({
      provider: 'saml',
      email: 'user@example.com',
      subject: 'nameid-abc-123',
      teamId: 'team-1',
      samlConfigurationId: 'saml-1',
    });

    expect(result).toEqual(fakeUser());
    expect(db.User.first).toHaveBeenCalledTimes(1);
    expect(identityLookups()).toEqual([{ provider: 'saml', providerAccountId: 'saml-1:nameid-abc-123', samlConfigurationId: 'saml-1' }]);
    expect(db.User.all).not.toHaveBeenCalled();
    expect(prismaMock.transaction).not.toHaveBeenCalled();
  });

  it('falls back to legacy email-keyed identity and migrates it to the prefixed subject key', async () => {
    db.User.first
      .mockResolvedValueOnce(null) // prefixed subject misses
      .mockResolvedValueOnce(null) // bare subject misses
      .mockResolvedValueOnce(null) // prefixed email misses
      .mockResolvedValueOnce(fakeUser()); // legacy bare email hits

    const result = await resolveSsoUser({
      provider: 'saml',
      email: 'user@example.com',
      subject: 'nameid-abc-123',
      teamId: 'team-1',
      samlConfigurationId: 'saml-1',
    });

    expect(result).toEqual(fakeUser());
    expect(prismaMock.transaction).toHaveBeenCalledTimes(1);
    expect(identityLookups().map(({ providerAccountId }) => providerAccountId)).toEqual([
      'saml-1:nameid-abc-123',
      'nameid-abc-123',
      'saml-1:user@example.com',
      'user@example.com',
    ]);
    // Scoped to the resolved user so the move can never touch somebody else's row
    expect(filtersOf(db.AuthIdentity)[0]).toEqual({ userId: 'user-1', provider: 'saml', providerAccountId: 'user@example.com' });
    expect(db.AuthIdentity.updateAndCount).toHaveBeenCalledWith({ providerAccountId: 'saml-1:nameid-abc-123' });
    expect(filtersOf(db.WebExtensionToken)).toEqual([{ userId: 'user-1', provider: 'saml', providerAccountId: 'user@example.com' }]);
    expect(db.WebExtensionToken.updateAndCount).toHaveBeenCalledWith({ providerAccountId: 'saml-1:nameid-abc-123' });
    expect(db.User.all).not.toHaveBeenCalled();
  });

  it('re-keys an un-prefixed subject row to the config-prefixed key on login', async () => {
    db.User.first
      .mockResolvedValueOnce(null) // prefixed subject misses
      .mockResolvedValueOnce(fakeUser()); // bare subject hits, before any email key is tried

    await resolveSsoUser({
      provider: 'saml',
      email: 'user@example.com',
      subject: 'nameid-abc-123',
      teamId: 'team-1',
      samlConfigurationId: 'saml-1',
    });

    expect(db.User.first).toHaveBeenCalledTimes(2);
    expect(filtersOf(db.AuthIdentity)[0]).toEqual({ userId: 'user-1', provider: 'saml', providerAccountId: 'nameid-abc-123' });
    expect(db.AuthIdentity.updateAndCount).toHaveBeenCalledWith({ providerAccountId: 'saml-1:nameid-abc-123' });
  });

  it('never resolves another team’s identity row that squats the bare subject', async () => {
    // The lookup is always scoped to this team's configuration, so a row another team created under the bare subject
    // is invisible here; with the key now prefixed it can no longer collide with this team's row either.
    db.User.first.mockResolvedValue(null);
    db.User.all.mockResolvedValueOnce([]);

    await resolveSsoUser({
      provider: 'saml',
      email: 'bob@victim.com',
      subject: 'bob@victim.com',
      teamId: 'victim-team',
      samlConfigurationId: 'victim-saml',
    });
    for (const filter of identityLookups()) {
      expect(filter).toMatchObject({ samlConfigurationId: 'victim-saml' });
    }
    expect(identityLookups()[0]).toMatchObject({ providerAccountId: 'victim-saml:bob@victim.com' });
  });

  it('throws SsoAmbiguousAccount when multiple users share the email and none can be disambiguated by team', async () => {
    db.User.first.mockResolvedValue(null);
    db.User.all.mockResolvedValueOnce([fakeUser({ id: 'user-1' }), fakeUser({ id: 'user-2' })]);

    await expect(
      resolveSsoUser({
        provider: 'saml',
        email: 'user@example.com',
        subject: 'nameid-abc-123',
        teamId: 'team-1',
        samlConfigurationId: 'saml-1',
      }),
    ).rejects.toMatchObject({ type: 'SsoAmbiguousAccount' });

    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'user@example.com', matchCount: 2, teamMatchCount: 0 }),
      expect.stringContaining('multiple users share this email'),
    );
  });

  it('disambiguates multiple email matches by preferring the user already in this team', async () => {
    db.User.first.mockResolvedValue(null);
    db.User.all.mockResolvedValueOnce([
      fakeUser({ id: 'user-1', teamMembership: { teamId: 'team-other' } }),
      fakeUser({ id: 'user-2', teamMembership: { teamId: 'team-1' } }),
    ]);

    const result = await resolveSsoUser({
      provider: 'saml',
      email: 'user@example.com',
      subject: 'nameid-abc-123',
      teamId: 'team-1',
      samlConfigurationId: 'saml-1',
    });

    expect(result).toMatchObject({ id: 'user-2' });
  });

  it('throws SsoAmbiguousAccount when multiple users with this email are members of the same team', async () => {
    db.User.first.mockResolvedValue(null);
    db.User.all.mockResolvedValueOnce([
      fakeUser({ id: 'user-1', teamMembership: { teamId: 'team-1' } }),
      fakeUser({ id: 'user-2', teamMembership: { teamId: 'team-1' } }),
    ]);

    await expect(
      resolveSsoUser({
        provider: 'saml',
        email: 'user@example.com',
        subject: 'nameid-abc-123',
        teamId: 'team-1',
        samlConfigurationId: 'saml-1',
      }),
    ).rejects.toMatchObject({ type: 'SsoAmbiguousAccount' });

    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ matchCount: 2, teamMatchCount: 2 }),
      expect.stringContaining('multiple users share this email'),
    );
  });

  it('returns the single matching user via email fallback when no identity exists yet', async () => {
    db.User.first.mockResolvedValue(null);
    db.User.all.mockResolvedValueOnce([fakeUser()]);

    const result = await resolveSsoUser({
      provider: 'saml',
      email: 'user@example.com',
      subject: 'nameid-abc-123',
      teamId: 'team-1',
      samlConfigurationId: 'saml-1',
    });

    expect(result).toEqual(fakeUser());
    expect(prismaMock.transaction).not.toHaveBeenCalled();
  });

  it('returns null when no identity and no user matches (triggers JIT in caller)', async () => {
    db.User.first.mockResolvedValue(null);
    db.User.all.mockResolvedValueOnce([]);

    const result = await resolveSsoUser({
      provider: 'oidc',
      email: 'new@example.com',
      subject: 'sub-999',
      teamId: 'team-1',
      oidcConfigurationId: 'oidc-1',
    });

    expect(result).toBeNull();
  });

  it('skips subject lookup when IdP did not provide a subject', async () => {
    db.User.first.mockResolvedValueOnce(fakeUser());

    const result = await resolveSsoUser({
      provider: 'saml',
      email: 'user@example.com',
      subject: undefined,
      teamId: 'team-1',
      samlConfigurationId: 'saml-1',
    });

    expect(result).toEqual(fakeUser());
    expect(db.User.first).toHaveBeenCalledTimes(1);
    expect(identityLookups()).toEqual([expect.objectContaining({ providerAccountId: 'saml-1:user@example.com' })]);
  });

  it('does not migrate the identity key when subject equals email (no-op case)', async () => {
    db.User.first.mockResolvedValueOnce(fakeUser());

    await resolveSsoUser({
      provider: 'saml',
      email: 'user@example.com',
      subject: 'user@example.com',
      teamId: 'team-1',
      samlConfigurationId: 'saml-1',
    });

    expect(prismaMock.transaction).not.toHaveBeenCalled();
    expect(db.AuthIdentity.updateAndCount).not.toHaveBeenCalled();
  });

  it('blocks the login when a non-constraint migration failure occurs (avoids orphan rows)', async () => {
    db.User.first.mockResolvedValueOnce(null).mockResolvedValueOnce(fakeUser());
    prismaMock.transaction.mockRejectedValueOnce(new Error('db unavailable'));

    await expect(
      resolveSsoUser({
        provider: 'saml',
        email: 'user@example.com',
        subject: 'nameid-abc-123',
        teamId: 'team-1',
        samlConfigurationId: 'saml-1',
      }),
    ).rejects.toMatchObject({ type: 'SsoInvalidAction' });

    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', email: 'user@example.com', subject: 'nameid-abc-123' }),
      expect.stringContaining('blocking login to avoid creating an orphan'),
    );
  });

  it('throws SsoAmbiguousAccount when the migration hits a unique-constraint violation', async () => {
    db.User.first.mockResolvedValueOnce(null).mockResolvedValueOnce(fakeUser());
    prismaMock.transaction.mockRejectedValueOnce(uniqueConstraintError());

    await expect(
      resolveSsoUser({
        provider: 'saml',
        email: 'user@example.com',
        subject: 'nameid-abc-123',
        teamId: 'team-1',
        samlConfigurationId: 'saml-1',
      }),
    ).rejects.toMatchObject({ type: 'SsoAmbiguousAccount' });

    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', subject: 'nameid-abc-123' }),
      expect.stringContaining('migration blocked'),
    );
  });

  it('scopes OIDC identity lookups by oidcConfigurationId', async () => {
    db.User.first.mockResolvedValueOnce(fakeUser());

    await resolveSsoUser({
      provider: 'oidc',
      email: 'user@example.com',
      subject: 'sub-xyz',
      teamId: 'team-1',
      oidcConfigurationId: 'oidc-1',
    });

    const [lookup] = identityLookups();
    expect(lookup).toEqual({ provider: 'oidc', providerAccountId: 'oidc-1:sub-xyz', oidcConfigurationId: 'oidc-1' });
    expect(lookup).not.toHaveProperty('samlConfigurationId');
  });
});

interface IdentityRow {
  userId: string;
  provider: string;
  providerAccountId: string;
  samlConfigurationId: string | null;
  oidcConfigurationId: string | null;
}

/**
 * Backs the AuthIdentity mocks with real rows so a test can assert who owns which key after a login, instead of
 * asserting the order of mocked calls. Enforces the table's (provider, providerAccountId) primary key.
 */
function useIdentityTable(rows: IdentityRow[], users: Array<ReturnType<typeof fakeUser>>) {
  const matches = (row: IdentityRow, where: Record<string, unknown>) =>
    Object.entries(where).every(([field, expected]) => {
      const actual = row[field as keyof IdentityRow];
      if (expected === undefined) {
        return true;
      }
      return actual === expected;
    });
  // Each query is built and run in one go, so the latest `where` belongs to the call being answered
  const lastFilter = (model: typeof db.User) => describeFilter(model.where.mock.calls.at(-1)?.[0]) as IdentityFilter;
  const rowsMatchingLastFilter = () => rows.filter((candidate) => matches(candidate, lastFilter(db.AuthIdentity)));

  db.User.first.mockImplementation(async () => {
    const { identities } = lastFilter(db.User) as { identities: { some: IdentityFilter } };
    const row = rows.find((candidate) => matches(candidate, identities.some));
    return row ? users.find(({ id }) => id === row.userId) : null;
  });
  db.User.all.mockImplementation(async () => users.filter(({ email }) => email === lastFilter(db.User).email));
  db.AuthIdentity.first.mockImplementation(async () => {
    const [row] = rowsMatchingLastFilter();
    return row ? { ...row } : null;
  });
  db.AuthIdentity.updateFirst.mockImplementation(async () => rowsMatchingLastFilter()[0] ?? null);
  db.AuthIdentity.updateAndCount.mockImplementation(async (data: Partial<IdentityRow>) => {
    const matchedRows = rowsMatchingLastFilter();
    for (const row of matchedRows) {
      const isKeyTaken = rows.some(
        (other) => other !== row && other.provider === row.provider && other.providerAccountId === data.providerAccountId,
      );
      if (isKeyTaken) {
        throw uniqueConstraintError();
      }
      Object.assign(row, data);
    }
    return matchedRows.length;
  });
  db.AuthIdentity.create.mockImplementation(async (data: IdentityRow) => {
    rows.push({
      userId: data.userId,
      provider: data.provider,
      providerAccountId: data.providerAccountId,
      samlConfigurationId: data.samlConfigurationId ?? null,
      oidcConfigurationId: data.oidcConfigurationId ?? null,
    });
  });

  return {
    ownerOf: (providerAccountId: string) => rows.find((row) => row.providerAccountId === providerAccountId)?.userId,
    keysOf: (userId: string) => rows.filter((row) => row.userId === userId).map((row) => row.providerAccountId),
    rows,
  };
}

const samlRow = (userId: string, providerAccountId: string, samlConfigurationId: string | null = 'saml-1'): IdentityRow => ({
  userId,
  provider: 'saml',
  providerAccountId,
  samlConfigurationId,
  oidcConfigurationId: null,
});

describe('resolveSsoUser against identity rows', () => {
  const memberA = fakeUser({ id: 'user-a', email: 'shared@example.com', teamMembership: { teamId: 'team-1', status: 'ACTIVE' } });
  const memberB = fakeUser({ id: 'user-b', email: 'b@example.com', teamMembership: { teamId: 'team-1', status: 'ACTIVE' } });
  const loginAs = (subject: string | undefined, email: string) =>
    resolveSsoUser({ provider: 'saml', email, subject, teamId: 'team-1', samlConfigurationId: 'saml-1' });

  beforeEach(() => {
    vi.resetAllMocks();
    db.WebExtensionToken.updateAndCount.mockResolvedValue(0);
  });

  // The table-backed implementations must not leak into the call-order tests in the other suites
  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('one migrated member and one legacy member in the same team', () => {
    it('signs a legacy member in as themselves when they present the email another member is keyed by', async () => {
      // A's row is keyed by the prefixed email; B still has a pre-prefix subject row and now presents A's email
      const table = useIdentityTable([samlRow('user-a', 'saml-1:shared@example.com'), samlRow('user-b', 'subject-b')], [memberA, memberB]);

      const resolved = await loginAs('subject-b', 'shared@example.com');

      expect(resolved).toMatchObject({ id: 'user-b' });
      expect(table.keysOf('user-b')).toEqual(['saml-1:subject-b']);
      // A's identity was not handed to B's subject and is still where A's next login will find it
      expect(table.keysOf('user-a')).toEqual(['saml-1:shared@example.com']);

      const resolvedLater = await loginAs('subject-a', 'shared@example.com');

      expect(resolvedLater).toMatchObject({ id: 'user-a' });
      expect(table.ownerOf('saml-1:subject-a')).toBe('user-a');
      expect(table.ownerOf('saml-1:subject-b')).toBe('user-b');
      expect(table.rows).toHaveLength(2);
    });

    it('signs a migrated member in as themselves when they present the email a legacy member is keyed by', async () => {
      const table = useIdentityTable([samlRow('user-a', 'shared@example.com'), samlRow('user-b', 'saml-1:subject-b')], [memberA, memberB]);

      const resolved = await loginAs('subject-b', 'shared@example.com');

      expect(resolved).toMatchObject({ id: 'user-b' });
      expect(table.keysOf('user-a')).toEqual(['shared@example.com']);
      expect(table.keysOf('user-b')).toEqual(['saml-1:subject-b']);
      expect(db.AuthIdentity.updateAndCount).not.toHaveBeenCalled();
    });

    it('creates the session for the subject’s owner and leaves the other member’s identity alone (handleSsoLogin)', async () => {
      vi.mocked(getLoginConfiguration).mockResolvedValue({
        id: 'login-config-1',
        ssoEnabled: true,
        ssoProvider: 'SAML',
        domains: ['example.com'],
        samlConfiguration: { id: 'saml-1' },
        oidcConfiguration: null,
        ssoJitProvisioningEnabled: true,
        ssoRequireMfa: false,
        allowedMfaMethods: new Set(),
      } as any);
      db.TeamMemberInvitation.first.mockResolvedValue(null);
      db.User.updateFirst.mockResolvedValue({ id: 'user-b' });
      const table = useIdentityTable([samlRow('user-a', 'saml-1:shared@example.com'), samlRow('user-b', 'subject-b')], [memberA, memberB]);

      const signedIn = await handleSsoLogin(
        'saml',
        'team-1',
        { email: 'shared@example.com', userName: 'shared', subject: 'subject-b' },
        {} as any,
      );

      expect(signedIn).toMatchObject({ id: 'user-b' });
      expect(initSession).toHaveBeenCalledTimes(1);
      expect(vi.mocked(initSession).mock.calls[0][1]).toMatchObject({
        user: { id: 'user-b' },
        provider: 'saml',
        providerAccountId: 'saml-1:subject-b',
      });
      expect(db.User.updateFirst).toHaveBeenCalledOnce();
      expect(filtersOf(db.User)).toContainEqual({ id: 'user-b' });
      expect(table.ownerOf('saml-1:subject-b')).toBe('user-b');
      expect(table.keysOf('user-a')).toEqual(['saml-1:shared@example.com']);
    });
  });

  describe('identities written without a configuration id', () => {
    const member = fakeUser({ teamMembership: { teamId: 'team-1', status: 'ACTIVE' } });

    it('are never matched', async () => {
      // Production holds no such rows and nothing writes them any more, so they are simply out of reach: an
      // unscoped key says nothing about which organization's IdP issued it
      const outsider = fakeUser({
        id: 'outsider',
        email: 'outsider@other.com',
        teamMembership: { teamId: 'team-other', status: 'ACTIVE' },
      });
      const table = useIdentityTable(
        [samlRow('outsider', 'user@example.com', null), samlRow('outsider', 'nameid-abc-123', null)],
        [member, outsider],
      );

      const resolved = await loginAs('nameid-abc-123', 'user@example.com');

      expect(resolved).toMatchObject({ id: 'user-1' });
      expect(table.keysOf('outsider')).toEqual(['user@example.com', 'nameid-abc-123']);
      expect(db.AuthIdentity.updateAndCount).not.toHaveBeenCalled();
      for (const filter of identityLookups()) {
        expect(filter.samlConfigurationId).toBe('saml-1');
      }
    });
  });

  describe('two logins of one legacy user racing to re-key the same row', () => {
    /** The losing login read the row under its old key, but the winner has moved it by the time the loser writes. */
    function loseTheRaceFor(staleRow: IdentityRow, user: ReturnType<typeof fakeUser>) {
      const lookUpCurrentRows = db.User.first.getMockImplementation() as () => Promise<unknown>;
      db.User.first.mockImplementation(async () =>
        identityLookups().at(-1)?.providerAccountId === staleRow.providerAccountId ? user : lookUpCurrentRows(),
      );
    }

    it('signs the loser in when the winner already moved the row to this user’s key', async () => {
      const table = useIdentityTable([], [memberB]);
      loseTheRaceFor(samlRow('user-b', 'subject-b'), memberB);
      // The first lookup (prefixed subject) ran before the winner committed
      db.User.first.mockResolvedValueOnce(null);
      table.rows.push(samlRow('user-b', 'saml-1:subject-b'));

      const resolved = await loginAs('subject-b', 'b@example.com');

      expect(resolved).toMatchObject({ id: 'user-b' });
      expect(db.AuthIdentity.updateAndCount).toHaveResolvedWith(0);
      expect(table.rows).toEqual([samlRow('user-b', 'saml-1:subject-b')]);
      expect(loggerMock.error).not.toHaveBeenCalled();
    });

    it.each([
      ['is owned by another user', samlRow('user-a', 'saml-1:subject-b')],
      ['belongs to another configuration', samlRow('user-b', 'saml-1:subject-b', 'saml-other')],
      ['does not exist', undefined],
    ])('refuses the login when the old row is gone and the new key %s', async (_label, targetRow) => {
      const table = useIdentityTable([], [memberA, memberB]);
      loseTheRaceFor(samlRow('user-b', 'subject-b'), memberB);
      db.User.first.mockResolvedValueOnce(null);
      if (targetRow) {
        table.rows.push(targetRow);
      }

      await expect(loginAs('subject-b', 'b@example.com')).rejects.toMatchObject({ type: 'SsoInvalidAction' });
    });
  });
});

describe('buildSsoProviderAccountId', () => {
  it('prefixes the identifier with the one configuration it was given', () => {
    expect(buildSsoProviderAccountId({ samlConfigurationId: 'saml-1' }, 'subject')).toBe('saml-1:subject');
    expect(buildSsoProviderAccountId({ samlConfigurationId: null, oidcConfigurationId: 'oidc-1' }, 'subject')).toBe('oidc-1:subject');
  });

  it.each([
    ['both configurations', { samlConfigurationId: 'saml-1', oidcConfigurationId: 'oidc-1' }],
    ['no configuration', {}],
  ])('rejects %s rather than guessing which one keys the identity', (_label, configScope) => {
    expect(() => buildSsoProviderAccountId(configScope, 'subject')).toThrow(expect.objectContaining({ type: 'SsoInvalidAction' }));
  });
});

describe('linkSsoIdentity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates a new identity row keyed by the config-prefixed subject when none exists', async () => {
    db.AuthIdentity.first.mockResolvedValueOnce(null);

    await linkSsoIdentity(
      'user-1',
      'saml',
      'user@example.com',
      { email: 'user@example.com', userName: 'user', subject: 'nameid-abc' },
      { samlConfigurationId: 'saml-1' },
    );

    expect(db.AuthIdentity.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        provider: 'saml',
        providerAccountId: 'saml-1:nameid-abc',
        samlConfigurationId: 'saml-1',
        oidcConfigurationId: undefined,
      }),
    );
  });

  it('falls back to email-keyed identity when IdP did not provide a subject', async () => {
    db.AuthIdentity.first.mockResolvedValueOnce(null);

    await linkSsoIdentity(
      'user-1',
      'saml',
      'user@example.com',
      { email: 'user@example.com', userName: 'user' },
      { samlConfigurationId: 'saml-1' },
    );

    expect(filtersOf(db.AuthIdentity)).toEqual([{ provider: 'saml', providerAccountId: 'saml-1:user@example.com' }]);
    expect(db.AuthIdentity.create).toHaveBeenCalledWith(expect.objectContaining({ providerAccountId: 'saml-1:user@example.com' }));
  });

  it('no-ops when the existing identity already belongs to this user', async () => {
    db.AuthIdentity.first.mockResolvedValueOnce({ userId: 'user-1' });

    await linkSsoIdentity(
      'user-1',
      'saml',
      'user@example.com',
      { email: 'user@example.com', userName: 'user', subject: 'nameid-abc' },
      { samlConfigurationId: 'saml-1' },
    );

    expect(db.AuthIdentity.create).not.toHaveBeenCalled();
  });

  it('throws SsoInvalidAction when called with neither or both config ids', async () => {
    await expect(
      linkSsoIdentity('user-1', 'saml', 'user@example.com', { email: 'user@example.com', userName: 'user', subject: 'nameid-abc' }, {}),
    ).rejects.toMatchObject({ type: 'SsoInvalidAction' });

    await expect(
      linkSsoIdentity(
        'user-1',
        'saml',
        'user@example.com',
        { email: 'user@example.com', userName: 'user', subject: 'nameid-abc' },
        { samlConfigurationId: 'saml-1', oidcConfigurationId: 'oidc-1' },
      ),
    ).rejects.toMatchObject({ type: 'SsoInvalidAction' });

    expect(db.AuthIdentity.first).not.toHaveBeenCalled();
    expect(db.AuthIdentity.create).not.toHaveBeenCalled();
  });

  it('throws SsoAmbiguousAccount when an identity row exists for a different user', async () => {
    db.AuthIdentity.first.mockResolvedValueOnce({ userId: 'other-user' });

    await expect(
      linkSsoIdentity(
        'user-1',
        'saml',
        'user@example.com',
        { email: 'user@example.com', userName: 'user', subject: 'nameid-abc' },
        { samlConfigurationId: 'saml-1' },
      ),
    ).rejects.toMatchObject({ type: 'SsoAmbiguousAccount' });

    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.objectContaining({
        existingUserId: 'other-user',
        newUserId: 'user-1',
        provider: 'saml',
        providerAccountId: 'saml-1:nameid-abc',
      }),
      expect.stringContaining('row exists for a different user'),
    );
    expect(db.AuthIdentity.create).not.toHaveBeenCalled();
  });
});

describe('handleSsoLogin seat enforcement', () => {
  /** The relation writes of the nested create, built by the callbacks in the create payload */
  function createdRelation(relation: string) {
    const [createData] = db.User.create.mock.calls[0];
    return createData[relation]?.({ create: (data: unknown) => ({ create: data }) });
  }

  const TEAM_ID = 'team-1';
  const userInfo = { email: 'user@example.com', userName: 'user', subject: 'nameid-1' };
  const seats = {
    purchased: 5,
    pending: null,
    pendingEffectiveAt: null,
    effective: 5,
    used: 2,
    reserved: 1,
    available: 2,
    isUnlimited: false,
    isOverAllocated: false,
    includedSeats: 0,
  };
  const membership = { teamId: TEAM_ID, role: 'MEMBER', status: 'ACTIVE' };

  function makeSeatLimitError(kind: 'ADD' | 'ACCEPT_INVITATION') {
    return new SeatLimitError({ code: 'NO_SEATS', teamId: TEAM_ID, kind, seats: { ...seats, available: 0 } });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getLoginConfiguration).mockResolvedValue({
      id: 'login-config-1',
      ssoEnabled: true,
      ssoProvider: 'SAML',
      domains: ['example.com'],
      samlConfiguration: { id: 'saml-1' },
      oidcConfiguration: null,
      ssoJitProvisioningEnabled: true,
      ssoRequireMfa: false,
      allowedMfaMethods: new Set(),
    } as any);
    teamSeatsMock.withTeamLock.mockImplementation(async (_teamId: string, fn: (tx: unknown) => Promise<unknown>) => fn(prismaMock));
    teamSeatsMock.assertSeatAvailable.mockResolvedValue(seats);
    teamSeatsMock.addMemberFromInvitation.mockResolvedValue({ role: 'MEMBER', status: 'ACTIVE' });
    // The team has no default access profile (full access) unless a test says otherwise
    teamSeatsMock.findDefaultAccessProfileId.mockResolvedValue(null);
    // No invitation and no existing user unless a test says otherwise
    db.TeamMemberInvitation.first.mockResolvedValue(null);
    db.TeamMember.first.mockResolvedValue(null);
    db.User.first.mockResolvedValue(null);
    db.AuthIdentity.first.mockResolvedValue({ userId: 'user-1' });
    db.AuthIdentity.updateFirst.mockResolvedValue({ userId: 'user-1' });
    db.User.all.mockResolvedValue([]);
    db.User.create.mockResolvedValue(fakeUser({ authFactors: [], teamMembership: membership }));
    db.User.firstOrThrow.mockResolvedValue(fakeUser({ authFactors: [], teamMembership: membership }));
    db.User.updateFirst.mockResolvedValue({ id: 'user-1' });
    db.TeamMember.create.mockResolvedValue(membership);
  });

  describe('new user (JIT provisioning)', () => {
    it('without an invitation creates the user, then takes a brand-new seat (ADD) inside the same team lock', async () => {
      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(teamSeatsMock.withTeamLock).toHaveBeenCalledTimes(1);
      expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
      expect(db.User.create).toHaveBeenCalledTimes(1);
      expect(createdRelation('teamMembership')).toBeUndefined();
      expect(teamSeatsMock.assertSeatAvailable).toHaveBeenCalledWith(prismaMock, { teamId: TEAM_ID, kind: 'ADD', role: 'MEMBER' });
      expect(db.TeamMember.create).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: TEAM_ID,
          userId: 'user-1',
          role: 'MEMBER',
          status: 'ACTIVE',
          accessProfileId: null,
        }),
      );
      expect(teamSeatsMock.findDefaultAccessProfileId).toHaveBeenCalledWith(prismaMock, TEAM_ID);
      expect(teamSeatsMock.addMemberFromInvitation).not.toHaveBeenCalled();
      // A leftover expired invitation would otherwise reserve a second seat for this member if resent
      expect(db.TeamMemberInvitation.deleteAndCount).toHaveBeenCalledOnce();
      expect(filtersOf(db.TeamMemberInvitation).at(-1)).toEqual({ teamId: TEAM_ID, email: 'user@example.com' });
    });

    it("assigns the team's default access profile to a JIT provisioned member", async () => {
      teamSeatsMock.findDefaultAccessProfileId.mockResolvedValue('profile-default');

      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(db.TeamMember.create).toHaveBeenCalledWith(expect.objectContaining({ accessProfileId: 'profile-default' }));
    });

    it('with an invitation re-reads it under the lock and delegates to addMemberFromInvitation (no separate ADD check)', async () => {
      db.TeamMemberInvitation.first.mockResolvedValue({ id: 'invite-1', role: 'MEMBER' });

      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(filtersOf(db.TeamMemberInvitation)).toEqual(
        expect.arrayContaining([{ teamId: TEAM_ID, email: 'user@example.com' }, { expiresAt: { gte: expect.any(Date) } }]),
      );
      expect(teamSeatsMock.addMemberFromInvitation).toHaveBeenCalledWith(prismaMock, {
        teamId: TEAM_ID,
        userId: 'user-1',
        invitation: expect.objectContaining({ id: 'invite-1', role: 'MEMBER' }),
      });
      expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
      expect(db.TeamMember.create).not.toHaveBeenCalled();
      // The invitation carries its own access profile, so the team default must not be consulted
      expect(teamSeatsMock.findDefaultAccessProfileId).not.toHaveBeenCalled();
    });

    it('rejects the login and rolls back the user when the invitation disappears before the lock and JIT provisioning is disabled', async () => {
      vi.mocked(getLoginConfiguration).mockResolvedValue({
        id: 'login-config-1',
        ssoEnabled: true,
        ssoProvider: 'SAML',
        domains: ['example.com'],
        samlConfiguration: { id: 'saml-1' },
        oidcConfiguration: null,
        ssoJitProvisioningEnabled: false,
        ssoRequireMfa: false,
        allowedMfaMethods: new Set(),
      } as any);
      db.TeamMemberInvitation.first.mockResolvedValueOnce({ id: 'invite-1', role: 'MEMBER' }).mockResolvedValueOnce(null);

      await expect(handleSsoLogin('saml', TEAM_ID, userInfo, {} as any)).rejects.toBeInstanceOf(SsoAutoProvisioningDisabled);

      // The refusal escapes the lock callback, so the transaction holding the user create rolls back
      await expect(teamSeatsMock.withTeamLock.mock.results[0].value).rejects.toBeInstanceOf(SsoAutoProvisioningDisabled);
      expect(teamSeatsMock.addMemberFromInvitation).not.toHaveBeenCalled();
      expect(db.TeamMember.create).not.toHaveBeenCalled();
    });

    it('claims the email address under the team lock, before anything is written', async () => {
      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(lockUnusedEmailAddressOrThrow).toHaveBeenCalledWith(prismaMock, 'user@example.com');
      const [claimOrder] = vi.mocked(lockUnusedEmailAddressOrThrow).mock.invocationCallOrder;
      expect(claimOrder).toBeGreaterThan(teamSeatsMock.withTeamLock.mock.invocationCallOrder[0]);
      expect(claimOrder).toBeLessThan(db.User.create.mock.invocationCallOrder[0]);
    });

    it('signs in to the account a concurrent request created with the same address instead of adding a second one', async () => {
      vi.mocked(lockUnusedEmailAddressOrThrow).mockRejectedValueOnce(new EmailAddressInUseError());
      const createdMeanwhile = fakeUser({ emailVerified: true, authFactors: [], teamMembership: membership });
      db.User.all.mockResolvedValueOnce([]).mockResolvedValue([createdMeanwhile]);

      const user = await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(user.id).toBe('user-1');
      expect(db.User.create).not.toHaveBeenCalled();
      expect(initSession).toHaveBeenCalledTimes(1);
      expect(vi.mocked(initSession).mock.calls[0][1]).toMatchObject({ isNewUser: false });
    });

    it('maps a seat rejection to SsoLicenseLimitExceeded, audits it, and rolls back the user', async () => {
      const seatLimitError = makeSeatLimitError('ADD');
      teamSeatsMock.assertSeatAvailable.mockRejectedValueOnce(seatLimitError);

      await expect(handleSsoLogin('saml', TEAM_ID, userInfo, {} as any)).rejects.toBeInstanceOf(SsoLicenseLimitExceeded);

      // The rejection escapes the lock callback, so the transaction holding the user create rolls back
      await expect(teamSeatsMock.withTeamLock.mock.results[0].value).rejects.toBe(seatLimitError);
      expect(db.TeamMember.create).not.toHaveBeenCalled();
      expect(auditLogMock.createTeamAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: TEAM_ID,
          action: 'TEAM_MEMBER_ADD_BLOCKED_NO_SEATS',
          metadata: expect.objectContaining({ attemptedAction: 'SSO_JIT', code: 'NO_SEATS', kind: 'ADD', targetEmail: 'user@example.com' }),
        }),
      );
      // The rolled-back user id must not be recorded against the audit entry
      expect(auditLogMock.createTeamAuditLog.mock.calls[0][0].metadata.targetUserId).toBeUndefined();
    });
  });

  describe('existing user without a membership', () => {
    beforeEach(() => {
      db.User.first.mockResolvedValue(fakeUser({ authFactors: [], teamMembership: null }));
    });

    it('with an invitation re-reads it under the lock and delegates to addMemberFromInvitation (no separate ADD check)', async () => {
      db.TeamMemberInvitation.first.mockResolvedValue({ id: 'invite-1', role: 'MEMBER' });

      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(teamSeatsMock.withTeamLock).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
      expect(filtersOf(db.TeamMemberInvitation)).toEqual(
        expect.arrayContaining([{ teamId: TEAM_ID, email: 'user@example.com' }, { expiresAt: { gte: expect.any(Date) } }]),
      );
      expect(teamSeatsMock.addMemberFromInvitation).toHaveBeenCalledWith(prismaMock, {
        teamId: TEAM_ID,
        userId: 'user-1',
        invitation: expect.objectContaining({ id: 'invite-1', role: 'MEMBER' }),
      });
      expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
      expect(db.TeamMember.create).not.toHaveBeenCalled();
    });

    it('reports the new membership before the new session is created', async () => {
      const onTeamJoined = vi.fn().mockResolvedValue(undefined);

      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any, onTeamJoined);

      expect(onTeamJoined).toHaveBeenCalledExactlyOnceWith({ userId: 'user-1', teamId: TEAM_ID });
      expect(onTeamJoined.mock.invocationCallOrder[0]).toBeGreaterThan(db.TeamMember.create.mock.invocationCallOrder[0]);
      expect(onTeamJoined.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(initSession).mock.invocationCallOrder[0]);
    });

    it('does not report a membership that a concurrent login already created', async () => {
      const onTeamJoined = vi.fn();
      db.TeamMember.first.mockResolvedValue({ teamId: TEAM_ID, status: 'ACTIVE' });

      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any, onTeamJoined);

      expect(onTeamJoined).not.toHaveBeenCalled();
      expect(initSession).toHaveBeenCalledTimes(1);
    });

    it('does not report a membership when the user could not join', async () => {
      const onTeamJoined = vi.fn();
      teamSeatsMock.assertSeatAvailable.mockRejectedValueOnce(makeSeatLimitError('ADD'));

      await expect(handleSsoLogin('saml', TEAM_ID, userInfo, {} as any, onTeamJoined)).rejects.toBeInstanceOf(SsoLicenseLimitExceeded);

      expect(onTeamJoined).not.toHaveBeenCalled();
    });

    it('applies an invitation created while waiting for the lock instead of a plain MEMBER JIT join', async () => {
      db.TeamMemberInvitation.first.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'invite-late', role: 'ADMIN' });

      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(teamSeatsMock.addMemberFromInvitation).toHaveBeenCalledWith(prismaMock, {
        teamId: TEAM_ID,
        userId: 'user-1',
        invitation: expect.objectContaining({ id: 'invite-late', role: 'ADMIN' }),
      });
      expect(db.TeamMember.create).not.toHaveBeenCalled();
    });

    it('falls back to JIT provisioning as a MEMBER when the invitation disappears before the lock', async () => {
      db.TeamMemberInvitation.first.mockResolvedValueOnce({ id: 'invite-1', role: 'ADMIN' }).mockResolvedValueOnce(null);

      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(teamSeatsMock.addMemberFromInvitation).not.toHaveBeenCalled();
      expect(teamSeatsMock.assertSeatAvailable).toHaveBeenCalledWith(prismaMock, { teamId: TEAM_ID, kind: 'ADD', role: 'MEMBER' });
      expect(db.TeamMember.create).toHaveBeenCalledWith(expect.objectContaining({ teamId: TEAM_ID, userId: 'user-1', role: 'MEMBER' }));
    });

    it('rejects the login when the invitation disappears before the lock and JIT provisioning is disabled', async () => {
      vi.mocked(getLoginConfiguration).mockResolvedValue({
        id: 'login-config-1',
        ssoEnabled: true,
        ssoProvider: 'SAML',
        domains: ['example.com'],
        samlConfiguration: { id: 'saml-1' },
        oidcConfiguration: null,
        ssoJitProvisioningEnabled: false,
        ssoRequireMfa: false,
        allowedMfaMethods: new Set(),
      } as any);
      db.TeamMemberInvitation.first.mockResolvedValueOnce({ id: 'invite-1', role: 'MEMBER' }).mockResolvedValueOnce(null);

      await expect(handleSsoLogin('saml', TEAM_ID, userInfo, {} as any)).rejects.toBeInstanceOf(SsoAutoProvisioningDisabled);

      expect(teamSeatsMock.addMemberFromInvitation).not.toHaveBeenCalled();
      expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
      expect(db.TeamMember.create).not.toHaveBeenCalled();
    });

    it('lets the login continue when a concurrent login already added the user', async () => {
      db.TeamMember.first.mockResolvedValueOnce({ teamId: TEAM_ID, status: 'ACTIVE' });

      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(teamSeatsMock.assertSeatAvailable).not.toHaveBeenCalled();
      expect(teamSeatsMock.addMemberFromInvitation).not.toHaveBeenCalled();
      expect(db.TeamMember.create).not.toHaveBeenCalled();
      expect(auditLogMock.createTeamAuditLog).not.toHaveBeenCalled();
    });

    it('rejects login when a concurrent request added the user to a different team under lock', async () => {
      db.TeamMember.first.mockResolvedValueOnce({ teamId: 'other-team', status: 'ACTIVE' });

      await expect(handleSsoLogin('saml', TEAM_ID, userInfo, {} as any)).rejects.toBeInstanceOf(SsoInvalidAction);

      expect(db.AuthIdentity.create).not.toHaveBeenCalled();
      expect(initSession).not.toHaveBeenCalled();
    });

    it('rejects login when a concurrent membership under lock is inactive', async () => {
      db.TeamMember.first.mockResolvedValueOnce({ teamId: TEAM_ID, status: 'INACTIVE' });

      await expect(handleSsoLogin('saml', TEAM_ID, userInfo, {} as any)).rejects.toBeInstanceOf(SsoInvalidAction);

      expect(db.AuthIdentity.create).not.toHaveBeenCalled();
      expect(initSession).not.toHaveBeenCalled();
    });

    it('rejects login when reloaded user membership belongs to a different team after a unique-constraint race', async () => {
      teamSeatsMock.withTeamLock.mockRejectedValueOnce(uniqueConstraintError());
      db.User.firstOrThrow.mockResolvedValueOnce(
        fakeUser({ authFactors: [], teamMembership: { teamId: 'other-team', role: 'MEMBER', status: 'ACTIVE' } }),
      );

      await expect(handleSsoLogin('saml', TEAM_ID, userInfo, {} as any)).rejects.toBeInstanceOf(SsoInvalidAction);

      expect(db.AuthIdentity.create).not.toHaveBeenCalled();
      expect(initSession).not.toHaveBeenCalled();
    });

    it('rejects login when reloaded user membership is inactive after a unique-constraint race', async () => {
      teamSeatsMock.withTeamLock.mockRejectedValueOnce(uniqueConstraintError());
      db.User.firstOrThrow.mockResolvedValueOnce(
        fakeUser({ authFactors: [], teamMembership: { teamId: TEAM_ID, role: 'MEMBER', status: 'INACTIVE' } }),
      );

      await expect(handleSsoLogin('saml', TEAM_ID, userInfo, {} as any)).rejects.toBeInstanceOf(SsoInvalidAction);

      expect(db.AuthIdentity.create).not.toHaveBeenCalled();
      expect(initSession).not.toHaveBeenCalled();
    });

    it('without an invitation checks for a new seat (ADD) before creating the membership', async () => {
      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(teamSeatsMock.assertSeatAvailable).toHaveBeenCalledWith(prismaMock, { teamId: TEAM_ID, kind: 'ADD', role: 'MEMBER' });
      expect(db.TeamMember.create).toHaveBeenCalledWith(
        expect.objectContaining({ teamId: TEAM_ID, userId: 'user-1', role: 'MEMBER', accessProfileId: null }),
      );
      expect(teamSeatsMock.addMemberFromInvitation).not.toHaveBeenCalled();
    });

    it("assigns the team's default access profile when joining without an invitation", async () => {
      teamSeatsMock.findDefaultAccessProfileId.mockResolvedValue('profile-default');

      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(teamSeatsMock.findDefaultAccessProfileId).toHaveBeenCalledWith(prismaMock, TEAM_ID);
      expect(db.TeamMember.create).toHaveBeenCalledWith(expect.objectContaining({ accessProfileId: 'profile-default' }));
    });

    it('maps a seat rejection to SsoLicenseLimitExceeded with the user id in the audit entry', async () => {
      teamSeatsMock.assertSeatAvailable.mockRejectedValueOnce(makeSeatLimitError('ADD'));

      await expect(handleSsoLogin('saml', TEAM_ID, userInfo, {} as any)).rejects.toBeInstanceOf(SsoLicenseLimitExceeded);

      expect(db.TeamMember.create).not.toHaveBeenCalled();
      expect(auditLogMock.createTeamAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          teamId: TEAM_ID,
          action: 'TEAM_MEMBER_ADD_BLOCKED_NO_SEATS',
          metadata: expect.objectContaining({ attemptedAction: 'SSO_JIT', targetUserId: 'user-1' }),
        }),
      );
    });
  });
  describe('SSO identity key', () => {
    const returningMember = fakeUser({ authFactors: [], teamMembership: membership });

    function expectSessionFor(providerAccountId: string, provider = 'saml') {
      expect(initSession).toHaveBeenCalledTimes(1);
      expect(vi.mocked(initSession).mock.calls[0][1]).toMatchObject({ provider, providerType: 'sso', providerAccountId });
    }

    it('creates a JIT provisioned user’s identity and session under the config-prefixed subject', async () => {
      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(createdRelation('identities').create).toMatchObject({
        provider: 'saml',
        providerAccountId: 'saml-1:nameid-1',
        samlConfigurationId: 'saml-1',
        oidcConfigurationId: undefined,
      });
      expectSessionFor('saml-1:nameid-1');
    });

    it('links an existing user joining the team, and starts their session, under the config-prefixed subject', async () => {
      db.User.first.mockResolvedValue(fakeUser({ authFactors: [], teamMembership: null }));
      db.AuthIdentity.first.mockResolvedValue(null);

      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      expect(filtersOf(db.AuthIdentity)).toContainEqual({ provider: 'saml', providerAccountId: 'saml-1:nameid-1' });
      expect(db.AuthIdentity.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', providerAccountId: 'saml-1:nameid-1', samlConfigurationId: 'saml-1' }),
      );
      expectSessionFor('saml-1:nameid-1');
    });

    it('checks, upserts and starts a returning member’s session under the config-prefixed subject', async () => {
      db.User.first.mockResolvedValue(returningMember);
      // No identity of theirs under this key yet, so the update finds nothing and the row is created
      db.AuthIdentity.updateFirst.mockResolvedValue(null);

      await handleSsoLogin('saml', TEAM_ID, userInfo, {} as any);

      const identityKey = { provider: 'saml', providerAccountId: 'saml-1:nameid-1' };
      expect(filtersOf(db.AuthIdentity)).toEqual([identityKey, { userId: 'user-1', ...identityKey }]);
      expect(db.AuthIdentity.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', providerAccountId: 'saml-1:nameid-1', samlConfigurationId: 'saml-1' }),
      );
      expect(db.AuthIdentity.updateFirst.mock.calls[0][0]).not.toHaveProperty('providerAccountId');
      expectSessionFor('saml-1:nameid-1');
    });

    it('blocks a returning member whose prefixed key is owned by somebody else', async () => {
      db.User.first.mockResolvedValue(returningMember);
      db.AuthIdentity.first.mockResolvedValue({ userId: 'other-user' });

      await expect(handleSsoLogin('saml', TEAM_ID, userInfo, {} as any)).rejects.toMatchObject({ type: 'SsoAmbiguousAccount' });

      expect(db.User.updateFirst).not.toHaveBeenCalled();
      expect(initSession).not.toHaveBeenCalled();
    });

    it('falls back to the config-prefixed email when the IdP sends no subject', async () => {
      db.User.first.mockResolvedValue(returningMember);

      await handleSsoLogin('saml', TEAM_ID, { email: 'User@Example.com', userName: 'user' }, {} as any);

      expect(filtersOf(db.AuthIdentity)).toContainEqual({
        userId: 'user-1',
        provider: 'saml',
        providerAccountId: 'saml-1:user@example.com',
      });
      expectSessionFor('saml-1:user@example.com');
    });

    it('keys an OIDC login by the OIDC configuration even when the team also has a SAML configuration stored', async () => {
      vi.mocked(getLoginConfiguration).mockResolvedValue({
        id: 'login-config-1',
        ssoEnabled: true,
        ssoProvider: 'OIDC',
        domains: ['example.com'],
        samlConfiguration: { id: 'saml-1' },
        oidcConfiguration: { id: 'oidc-1' },
        ssoJitProvisioningEnabled: true,
        ssoRequireMfa: false,
        allowedMfaMethods: new Set(),
      } as any);

      await handleSsoLogin('oidc', TEAM_ID, userInfo, {} as any);

      expect(createdRelation('identities').create).toMatchObject({
        provider: 'oidc',
        providerAccountId: 'oidc-1:nameid-1',
        oidcConfigurationId: 'oidc-1',
        samlConfigurationId: undefined,
      });
      expectSessionFor('oidc-1:nameid-1', 'oidc');
    });
  });

  describe('email validation and domain matching', () => {
    it.each([
      ['missing @', 'not-an-email'],
      ['empty string', ''],
      ['whitespace only', '   '],
      ['multiple @ signs', 'attacker@example.com@evil.com'],
      ['quoted local part with allowed domain', '"attacker@example.com"@evil.com'],
      ['missing domain', 'user@'],
      ['missing local part', '@example.com'],
      ['over max length', `${'a'.repeat(245)}@example.com`],
      ['non-string payload', ['user@example.com'] as unknown as string],
    ])('rejects invalid email (%s) with ProviderNotAllowed without throwing TypeError', async (_label, badEmail) => {
      await expect(
        handleSsoLogin('saml', TEAM_ID, { email: badEmail, userName: 'user', subject: 'sub-1' }, {} as any),
      ).rejects.toBeInstanceOf(ProviderNotAllowed);
      expect(initSession).not.toHaveBeenCalled();
    });

    it('trims and lowercases the email and normalizes configured domains to lowercase', async () => {
      vi.mocked(getLoginConfiguration).mockResolvedValueOnce({
        id: 'login-config-1',
        ssoEnabled: true,
        ssoProvider: 'SAML',
        domains: ['Example.COM'],
        samlConfiguration: { id: 'saml-1' },
        oidcConfiguration: null,
        ssoJitProvisioningEnabled: true,
        ssoRequireMfa: false,
        allowedMfaMethods: new Set(),
      } as any);

      await handleSsoLogin('saml', TEAM_ID, { email: '  User@Example.COM  ', userName: 'user', subject: 'sub-1' }, {} as any);

      expect(db.User.create).toHaveBeenCalledWith(expect.objectContaining({ email: 'user@example.com' }));
      expect(initSession).toHaveBeenCalledTimes(1);
    });
  });
});
