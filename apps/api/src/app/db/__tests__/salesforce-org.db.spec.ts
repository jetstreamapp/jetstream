import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Covers `refreshTokensWithLock` — the cross-worker coordination piece of the refresh-token
 * rotation fix. End-to-end exercise of the actual Postgres advisory lock semantics requires a
 * real test DB and isn't worth the CI plumbing; the lock itself is a thin Postgres call we can
 * trust. What we DO want to lock down here:
 *
 *   1. The optimistic check correctly skips the Salesforce call when the DB has already been
 *      updated by another worker (this is the whole point of the fix).
 *   2. `pg_advisory_xact_lock` is requested with the org id before any reads.
 *   3. The transaction is opened with `timeout: 20_000` so a slow `/services/oauth2/token` call
 *      can't blow Prisma's default 5s budget and leave the lock in a weird state.
 *   4. SF's rotated refresh_token (when present) is persisted; when not present (rotation off),
 *      the existing refresh_token is preserved.
 *   5. Hard failure modes (missing org, undecryptable tokens) surface as clear errors rather than
 *      silent recoveries that would mask real issues.
 */

const txMock = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  salesforceOrg: {
    delete: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
}));

const prismaMock = vi.hoisted(() => ({
  $transaction: vi.fn(),
  salesforceOrg: {
    create: vi.fn(),
    delete: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  user: {
    findFirstOrThrow: vi.fn(),
  },
  jetstreamOrganization: {
    findFirst: vi.fn(),
  },
}));

const encServiceMock = vi.hoisted(() => ({
  DUMMY_INVALID_ENCRYPTED_TOKEN: '__dummy_invalid__',
  decryptAccessToken: vi.fn(),
  encryptAccessToken: vi.fn(),
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: { JETSTREAM_SERVER_URL: 'https://jetstream.test' },
  prisma: prismaMock,
}));

vi.mock('@jetstream/audit-logs', () => ({
  AuditLogAction: {},
  AuditLogResource: {},
  createAuditLog: vi.fn(),
}));

vi.mock('../../services/salesforce-org-encryption.service', () => encServiceMock);

const {
  createOrUpdateSalesforceOrg,
  findProductionOrganizationId,
  hasOrgConnectedWithOauthClient,
  moveSalesforceOrg,
  refreshTokensWithLock,
} = await import('../salesforce-org.db');

const ORG_ID = 42;
const USER_ID = 'user-abc';
const STALE_ACCESS = 'stale-access-token';
const STALE_REFRESH = 'stale-refresh-token';
const NEW_ACCESS = 'new-access-token';
const ROTATED_REFRESH = 'rotated-refresh-token';

describe('refreshTokensWithLock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof txMock) => unknown) => callback(txMock));
    txMock.$executeRaw.mockResolvedValue(1);
    txMock.salesforceOrg.findUnique.mockResolvedValue({ id: ORG_ID, accessToken: 'encrypted-blob' });
    txMock.salesforceOrg.update.mockResolvedValue({ id: ORG_ID });
    encServiceMock.decryptAccessToken.mockResolvedValue([STALE_ACCESS, STALE_REFRESH]);
    encServiceMock.encryptAccessToken.mockResolvedValue('encrypted-new-blob');
  });

  it('opens a transaction with a 20s timeout so a slow Salesforce call cannot blow the default 5s budget', async () => {
    const callSalesforce = vi.fn().mockResolvedValue({ access_token: NEW_ACCESS, refresh_token: ROTATED_REFRESH });

    await refreshTokensWithLock({ orgId: ORG_ID, userId: USER_ID, currentAccessToken: STALE_ACCESS, callSalesforce });

    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 20_000 });
  });

  it('acquires the per-org advisory lock before reading the row', async () => {
    const callSalesforce = vi.fn().mockResolvedValue({ access_token: NEW_ACCESS, refresh_token: ROTATED_REFRESH });

    await refreshTokensWithLock({ orgId: ORG_ID, userId: USER_ID, currentAccessToken: STALE_ACCESS, callSalesforce });

    expect(txMock.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = txMock.$executeRaw.mock.calls[0];
    // Prisma tagged-template captures the SQL fragments and interpolated values separately.
    expect(strings.join('')).toContain('pg_advisory_xact_lock');
    expect(values).toEqual([ORG_ID]);

    // Lock must come before the SELECT — otherwise two workers could both read stale tokens
    // before either acquires the lock.
    const lockOrder = txMock.$executeRaw.mock.invocationCallOrder[0];
    const findOrder = txMock.salesforceOrg.findUnique.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(findOrder);
  });

  it('refreshes via Salesforce when the DB still matches the caller-supplied stale token', async () => {
    const callSalesforce = vi.fn().mockResolvedValue({ access_token: NEW_ACCESS, refresh_token: ROTATED_REFRESH });

    const result = await refreshTokensWithLock({ orgId: ORG_ID, userId: USER_ID, currentAccessToken: STALE_ACCESS, callSalesforce });

    expect(callSalesforce).toHaveBeenCalledWith(STALE_REFRESH);
    expect(encServiceMock.encryptAccessToken).toHaveBeenCalledWith({
      userId: USER_ID,
      accessToken: NEW_ACCESS,
      refreshToken: ROTATED_REFRESH,
    });
    expect(txMock.salesforceOrg.update).toHaveBeenCalledWith({ where: { id: ORG_ID }, data: { accessToken: 'encrypted-new-blob' } });
    expect(result).toEqual({ accessToken: NEW_ACCESS, refreshToken: ROTATED_REFRESH, refreshed: true });
  });

  it('skips the Salesforce call and returns the canonical tokens when another worker already rotated', async () => {
    // DB shows different tokens than what the caller had — the other worker won the race.
    encServiceMock.decryptAccessToken.mockResolvedValue(['someone-elses-new-access', 'someone-elses-new-refresh']);
    const callSalesforce = vi.fn();

    const result = await refreshTokensWithLock({
      orgId: ORG_ID,
      userId: USER_ID,
      currentAccessToken: STALE_ACCESS,
      callSalesforce,
    });

    expect(callSalesforce).not.toHaveBeenCalled();
    expect(txMock.salesforceOrg.update).not.toHaveBeenCalled();
    expect(result).toEqual({
      accessToken: 'someone-elses-new-access',
      refreshToken: 'someone-elses-new-refresh',
      refreshed: false,
    });
  });

  it('keeps the existing refresh_token when Salesforce does not rotate (rotation disabled on the Connected App)', async () => {
    const callSalesforce = vi.fn().mockResolvedValue({ access_token: NEW_ACCESS }); // no refresh_token returned

    const result = await refreshTokensWithLock({ orgId: ORG_ID, userId: USER_ID, currentAccessToken: STALE_ACCESS, callSalesforce });

    expect(encServiceMock.encryptAccessToken).toHaveBeenCalledWith({
      userId: USER_ID,
      accessToken: NEW_ACCESS,
      refreshToken: STALE_REFRESH,
    });
    expect(result.refreshToken).toBe(STALE_REFRESH);
    expect(result.refreshed).toBe(true);
  });

  it('throws NotFoundError if the org row vanished between request init and lock acquisition', async () => {
    txMock.salesforceOrg.findUnique.mockResolvedValue(null);
    const callSalesforce = vi.fn();

    await expect(
      refreshTokensWithLock({ orgId: ORG_ID, userId: USER_ID, currentAccessToken: STALE_ACCESS, callSalesforce }),
    ).rejects.toThrow('An org with the provided id does not exist');
    expect(callSalesforce).not.toHaveBeenCalled();
  });

  it('throws (rather than silently retrying with the sentinel) when the stored tokens are undecryptable', async () => {
    encServiceMock.decryptAccessToken.mockResolvedValue([
      encServiceMock.DUMMY_INVALID_ENCRYPTED_TOKEN,
      encServiceMock.DUMMY_INVALID_ENCRYPTED_TOKEN,
    ]);
    const callSalesforce = vi.fn();

    await expect(
      refreshTokensWithLock({ orgId: ORG_ID, userId: USER_ID, currentAccessToken: STALE_ACCESS, callSalesforce }),
    ).rejects.toThrow(/Stored Salesforce tokens are not decryptable/);
    expect(callSalesforce).not.toHaveBeenCalled();
  });

  it('propagates Salesforce errors and does NOT persist anything on failure', async () => {
    const callSalesforce = vi.fn().mockRejectedValue(new Error('invalid_grant'));

    await expect(
      refreshTokensWithLock({ orgId: ORG_ID, userId: USER_ID, currentAccessToken: STALE_ACCESS, callSalesforce }),
    ).rejects.toThrow('invalid_grant');
    expect(encServiceMock.encryptAccessToken).not.toHaveBeenCalled();
    expect(txMock.salesforceOrg.update).not.toHaveBeenCalled();
  });
});

describe('findProductionOrganizationId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("only considers the user's orgs that are not a sandbox, a Developer Edition org, or a trial org", async () => {
    prismaMock.salesforceOrg.findMany.mockResolvedValue([]);

    await findProductionOrganizationId(USER_ID);

    expect(prismaMock.salesforceOrg.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        distinct: ['organizationId'],
        where: {
          jetstreamUserId2: USER_ID,
          jetstreamUrl: 'https://jetstream.test',
          orgIsSandbox: false,
          orgOrganizationType: { not: 'Developer Edition' },
          orgTrialExpirationDate: null,
        },
      }),
    );
  });

  it('returns the org id when exactly one production org is connected', async () => {
    prismaMock.salesforceOrg.findMany.mockResolvedValue([{ organizationId: '00D5e000000HEcBEAW' }]);

    await expect(findProductionOrganizationId(USER_ID)).resolves.toBe('00D5e000000HEcBEAW');
  });

  it('returns null when no production org is connected', async () => {
    prismaMock.salesforceOrg.findMany.mockResolvedValue([]);

    await expect(findProductionOrganizationId(USER_ID)).resolves.toBeNull();
  });

  it('returns null rather than guessing when several production orgs are connected', async () => {
    prismaMock.salesforceOrg.findMany.mockResolvedValue([
      { organizationId: '00D5e000000HEcBEAW' },
      { organizationId: '00D7F000001aBcDUAU' },
    ]);

    await expect(findProductionOrganizationId(USER_ID)).resolves.toBeNull();
  });
});

/**
 * The foreign key on SalesforceOrg accepts any org group id, so the ownership check in moveSalesforceOrg is the only
 * thing stopping a user from filing their org under another user's group.
 */
describe('moveSalesforceOrg', () => {
  const UNIQUE_ID = '00D000000000001EAA-005000000000001AAA';
  const OWN_GROUP_ID = 'd5a1c3e7-2b4f-4a6c-8e0d-1f3b5d7a9c2e';
  const OTHER_USERS_GROUP_ID = 'a9c7e5d3-1b2f-4c4e-8a6d-0f2b4d6a8c1e';

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.salesforceOrg.findUnique.mockResolvedValue({ id: ORG_ID });
    prismaMock.salesforceOrg.update.mockResolvedValue({ id: ORG_ID });
    // Behaves like the table: only the caller's own group is found when the lookup is scoped to the caller
    prismaMock.jetstreamOrganization.findFirst.mockImplementation(async ({ where }: { where: { id: string; userId?: string } }) =>
      where.id === OWN_GROUP_ID && where.userId === USER_ID ? { id: OWN_GROUP_ID } : null,
    );
  });

  it('moves the org into a group the caller owns', async () => {
    await moveSalesforceOrg(USER_ID, UNIQUE_ID, { orgGroupId: OWN_GROUP_ID });

    expect(prismaMock.jetstreamOrganization.findFirst).toHaveBeenCalledWith({
      select: { id: true },
      where: { id: OWN_GROUP_ID, userId: USER_ID },
    });
    expect(prismaMock.salesforceOrg.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ORG_ID }, data: { jetstreamOrganizationId: OWN_GROUP_ID } }),
    );
  });

  it.each([['orgGroupId'], ['jetstreamOrganizationId']] as const)(
    "refuses to move the org into another user's group passed as %s",
    async (fieldName) => {
      await expect(moveSalesforceOrg(USER_ID, UNIQUE_ID, { [fieldName]: OTHER_USERS_GROUP_ID })).rejects.toThrow(
        'An org group does not exist with the provided input',
      );

      expect(prismaMock.salesforceOrg.update).not.toHaveBeenCalled();
    },
  );

  it('removes the org from its group without looking a group up', async () => {
    await moveSalesforceOrg(USER_ID, UNIQUE_ID, { orgGroupId: null });

    expect(prismaMock.jetstreamOrganization.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.salesforceOrg.update).toHaveBeenCalledWith(expect.objectContaining({ data: { jetstreamOrganizationId: null } }));
  });

  it('refuses an org the caller does not have', async () => {
    prismaMock.salesforceOrg.findUnique.mockResolvedValue(null);

    await expect(moveSalesforceOrg(USER_ID, UNIQUE_ID, { orgGroupId: OWN_GROUP_ID })).rejects.toThrow(
      'An org does not exist with the provided input',
    );
    expect(prismaMock.salesforceOrg.update).not.toHaveBeenCalled();
  });
});

/**
 * A refresh token only works with the Salesforce OAuth app that issued it, so the app has to be written every time
 * tokens are, on a brand new org and on a reconnect alike.
 */
describe('createOrUpdateSalesforceOrg oauthClient', () => {
  const UNIQUE_ID = '00D000000000001EAA-005000000000001AAA';
  const INSTANCE_URL = 'https://acme.my.salesforce.com';
  const newOrg = { uniqueId: UNIQUE_ID, username: 'user@acme.test', accessToken: 'v2:salt:new', instanceUrl: INSTANCE_URL };

  const existingOrg = {
    id: ORG_ID,
    uniqueId: UNIQUE_ID,
    username: 'user@acme.test',
    accessToken: 'v2:salt:old',
    instanceUrl: INSTANCE_URL,
  };

  /** `lockedOrg` is the row as it reads once the lock is held, which differs when something else wrote in between */
  function mockExistingOrg(oauthClient: string | null, lockedOrg: Record<string, unknown> = {}) {
    prismaMock.user.findFirstOrThrow.mockResolvedValue({ id: USER_ID, salesforceOrgs: [{ ...existingOrg, oauthClient }] });
    txMock.salesforceOrg.findUnique.mockResolvedValue({ ...existingOrg, oauthClient, ...lockedOrg });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (callback: (tx: typeof txMock) => unknown) => callback(txMock));
    txMock.$executeRaw.mockResolvedValue(1);
    prismaMock.user.findFirstOrThrow.mockResolvedValue({ id: USER_ID, salesforceOrgs: [] });
    prismaMock.salesforceOrg.create.mockResolvedValue({ uniqueId: UNIQUE_ID });
    txMock.salesforceOrg.update.mockResolvedValue({ uniqueId: UNIQUE_ID });
  });

  it.each([
    ['ECA', 'ECA'],
    ['CONNECTED_APP', null],
    [undefined, null],
  ] as const)('stores %s on a new org as %s', async (oauthClient, storedValue) => {
    const result = await createOrUpdateSalesforceOrg(USER_ID, { ...newOrg, oauthClient });

    expect(prismaMock.salesforceOrg.create.mock.calls[0][0].data.oauthClient).toBe(storedValue);
    expect(result).toMatchObject({ created: true, replacedCredentials: null });
  });

  it.each([
    [null, 'ECA', 'ECA'],
    ['ECA', 'CONNECTED_APP', null],
    ['ECA', undefined, null],
    ['ECA', 'ECA', 'ECA'],
  ] as const)('replaces %s with %s on a reconnected org', async (existingValue, oauthClient, storedValue) => {
    mockExistingOrg(existingValue);

    await createOrUpdateSalesforceOrg(USER_ID, { ...newOrg, oauthClient });

    expect(txMock.salesforceOrg.update.mock.calls[0][0].data.oauthClient).toBe(storedValue);
  });

  it('returns the credentials a reconnect replaced so the caller can revoke them', async () => {
    mockExistingOrg('ECA');

    const result = await createOrUpdateSalesforceOrg(USER_ID, { ...newOrg, oauthClient: 'CONNECTED_APP' });

    expect(result.created).toBe(false);
    expect(result.replacedCredentials).toEqual({ encryptedAccessToken: 'v2:salt:old', oauthClient: 'ECA', instanceUrl: INSTANCE_URL });
  });

  it('reports an org with no stored app as having been on the connected app', async () => {
    mockExistingOrg(null);

    const result = await createOrUpdateSalesforceOrg(USER_ID, { ...newOrg, oauthClient: 'ECA' });

    expect(result.replacedCredentials?.oauthClient).toBe('CONNECTED_APP');
  });

  it('keeps the stored app when an update carries no new tokens', async () => {
    mockExistingOrg('ECA');

    const result = await createOrUpdateSalesforceOrg(USER_ID, { uniqueId: UNIQUE_ID, label: 'Renamed' });

    expect(txMock.salesforceOrg.update.mock.calls[0][0].data.oauthClient).toBe('ECA');
    expect(result.replacedCredentials).toBeNull();
  });

  describe('reconnecting while a token refresh is in flight', () => {
    it('takes the same per-org lock a refresh holds before it reads or writes the tokens', async () => {
      mockExistingOrg(null);

      await createOrUpdateSalesforceOrg(USER_ID, { ...newOrg, oauthClient: 'ECA' });

      const [lockSqlParts, lockKey] = txMock.$executeRaw.mock.calls[0];
      expect(lockSqlParts.join('?')).toContain('pg_advisory_xact_lock');
      expect(lockKey).toBe(ORG_ID);
      const lockOrder = txMock.$executeRaw.mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(txMock.salesforceOrg.findUnique.mock.invocationCallOrder[0]);
      expect(lockOrder).toBeLessThan(txMock.salesforceOrg.update.mock.invocationCallOrder[0]);
      // Never the client outside of the transaction, which would not be covered by the lock
      expect(prismaMock.salesforceOrg.update).not.toHaveBeenCalled();
    });

    it('waits out a refresh that may hold the lock for up to 20s', async () => {
      mockExistingOrg(null);

      await createOrUpdateSalesforceOrg(USER_ID, { ...newOrg, oauthClient: 'ECA' });

      expect(prismaMock.$transaction.mock.calls[0][1].timeout).toBeGreaterThan(20_000);
    });

    /**
     * The refresh read `v2:salt:old`, rotated it and stored `v2:salt:rotated` while the reconnect waited for the lock.
     * The old token no longer exists in Salesforce, the rotated one is what the reconnect supersedes.
     */
    it('reports the tokens the refresh rotated as the ones that were replaced', async () => {
      mockExistingOrg(null, { accessToken: 'v2:salt:rotated' });

      const result = await createOrUpdateSalesforceOrg(USER_ID, { ...newOrg, oauthClient: 'ECA' });

      expect(result.replacedCredentials).toEqual({
        encryptedAccessToken: 'v2:salt:rotated',
        oauthClient: 'CONNECTED_APP',
        instanceUrl: INSTANCE_URL,
      });
      expect(txMock.salesforceOrg.update.mock.calls[0][0].data).toMatchObject({ accessToken: 'v2:salt:new', oauthClient: 'ECA' });
    });

    /** The other half of the interleaving: the refresh gets the lock only after the reconnect has committed */
    it('leaves the reconnected tokens alone when the refresh runs second', async () => {
      txMock.salesforceOrg.findUnique.mockResolvedValue({ id: ORG_ID, accessToken: 'v2:salt:new', oauthClient: 'ECA' });
      encServiceMock.decryptAccessToken.mockResolvedValue(['reconnected-access-token', 'reconnected-refresh-token']);
      const callSalesforce = vi.fn();

      const result = await refreshTokensWithLock({ orgId: ORG_ID, userId: USER_ID, currentAccessToken: STALE_ACCESS, callSalesforce });

      expect(callSalesforce).not.toHaveBeenCalled();
      expect(txMock.salesforceOrg.update).not.toHaveBeenCalled();
      expect(result).toEqual({ accessToken: 'reconnected-access-token', refreshToken: 'reconnected-refresh-token', refreshed: false });
    });

    it('fails the reconnect when the org was removed while it waited', async () => {
      mockExistingOrg(null);
      txMock.salesforceOrg.findUnique.mockResolvedValue(null);

      await expect(createOrUpdateSalesforceOrg(USER_ID, { ...newOrg, oauthClient: 'ECA' })).rejects.toThrow('removed');
      expect(txMock.salesforceOrg.update).not.toHaveBeenCalled();
    });
  });

  it('includes the app in what is returned to the client', async () => {
    await createOrUpdateSalesforceOrg(USER_ID, newOrg);

    expect(prismaMock.salesforceOrg.create.mock.calls[0][0].select.oauthClient).toBe(true);
  });
});

describe('hasOrgConnectedWithOauthClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("looks only at the user's own orgs on this server", async () => {
    prismaMock.salesforceOrg.findFirst.mockResolvedValue({ id: ORG_ID });

    await expect(hasOrgConnectedWithOauthClient(USER_ID, 'ECA')).resolves.toBe(true);

    expect(prismaMock.salesforceOrg.findFirst).toHaveBeenCalledWith({
      select: { id: true },
      where: { jetstreamUserId2: USER_ID, jetstreamUrl: 'https://jetstream.test', oauthClient: 'ECA' },
    });
  });

  it('is false when the user has no such org', async () => {
    prismaMock.salesforceOrg.findFirst.mockResolvedValue(null);

    await expect(hasOrgConnectedWithOauthClient(USER_ID, 'ECA')).resolves.toBe(false);
  });
});
