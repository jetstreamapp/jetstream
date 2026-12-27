import { prisma } from '@jetstream/api-config';
import { createDbMock, type DbMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getFilters } from './recorded-filters';

/**
 * Covers `refreshTokensWithLock` — the cross-worker coordination piece of the refresh-token
 * rotation fix. End-to-end exercise of the actual Postgres advisory lock semantics requires a
 * real test DB and isn't worth the CI plumbing; the lock itself is a thin Postgres call we can
 * trust. What we DO want to lock down here:
 *
 *   1. The optimistic check correctly skips the Salesforce call when the DB has already been
 *      updated by another worker (this is the whole point of the fix).
 *   2. `pg_advisory_xact_lock` is requested with the org id before any reads.
 *   3. Waiting for the lock is bounded to 20s, so requests cannot pile up behind a stalled holder.
 *   4. SF's rotated refresh_token (when present) is persisted; when not present (rotation off),
 *      the existing refresh_token is preserved.
 *   5. Hard failure modes (missing org, undecryptable tokens) surface as clear errors rather than
 *      silent recoveries that would mask real issues.
 */

const encServiceMock = vi.hoisted(() => ({
  DUMMY_INVALID_ENCRYPTED_TOKEN: '__dummy_invalid__',
  decryptAccessToken: vi.fn(),
  encryptAccessToken: vi.fn(),
}));

vi.mock('@jetstream/api-config', async () => {
  const { createDbMock } = await import('./recorded-filters');
  return {
    ENV: { JETSTREAM_SERVER_URL: 'https://jetstream.test' },
    prisma: createDbMock(),
  };
});

vi.mock('@jetstream/audit-logs', () => ({
  AuditLogAction: {},
  AuditLogResource: {},
  createAuditLog: vi.fn(),
}));

vi.mock('../../services/salesforce-org-encryption.service', () => encServiceMock);

const { findProductionOrganizationId, moveSalesforceOrg, refreshTokensWithLock } = await import('../salesforce-org.db');

const prismaMock = prisma as unknown as DbMock;
const orgMock = prismaMock.orm.public.SalesforceOrg;
const orgGroupMock = prismaMock.orm.public.JetstreamOrganization;
// A separate client for the transaction, so a statement issued outside of the lock fails the tests
const txMock = createDbMock();
const txOrgMock = txMock.orm.public.SalesforceOrg;

const ORG_ID = 42;
const USER_ID = 'user-abc';
const STALE_ACCESS = 'stale-access-token';
const STALE_REFRESH = 'stale-refresh-token';
const NEW_ACCESS = 'new-access-token';
const ROTATED_REFRESH = 'rotated-refresh-token';

describe('refreshTokensWithLock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.transaction.mockImplementation(async (callback: (tx: DbMock) => unknown) => callback(txMock));
    txOrgMock.first.mockResolvedValue({ id: ORG_ID, accessToken: 'encrypted-blob' });
    txOrgMock.updateFirst.mockResolvedValue({ id: ORG_ID });
    encServiceMock.decryptAccessToken.mockResolvedValue([STALE_ACCESS, STALE_REFRESH]);
    encServiceMock.encryptAccessToken.mockResolvedValue('encrypted-new-blob');
  });

  /** SQL text (parameters as `?`) and bound values of every raw statement, in call order */
  const getRawStatements = () =>
    txMock.raw.sql.mock.calls.map(([strings, ...values]) => ({ sql: (strings as TemplateStringsArray).join('?'), values }));

  it('bounds the wait for the lock to 20s', async () => {
    const callSalesforce = vi.fn().mockResolvedValue({ access_token: NEW_ACCESS, refresh_token: ROTATED_REFRESH });

    await refreshTokensWithLock({ orgId: ORG_ID, userId: USER_ID, currentAccessToken: STALE_ACCESS, callSalesforce });

    expect(getRawStatements()[0]).toEqual({ sql: "SET LOCAL lock_timeout = '20s'", values: [] });
    expect(txMock.execute.mock.invocationCallOrder[0]).toBeLessThan(txMock.query.mock.invocationCallOrder[0]);
  });

  it('acquires the per-org advisory lock before reading the row', async () => {
    const callSalesforce = vi.fn().mockResolvedValue({ access_token: NEW_ACCESS, refresh_token: ROTATED_REFRESH });

    await refreshTokensWithLock({ orgId: ORG_ID, userId: USER_ID, currentAccessToken: STALE_ACCESS, callSalesforce });

    expect(txMock.query).toHaveBeenCalledTimes(1);
    const lockStatement = getRawStatements()[1];
    expect(lockStatement.sql).toContain('pg_advisory_xact_lock');
    expect(lockStatement.values).toEqual([ORG_ID]);

    // Lock must come before the SELECT — otherwise two workers could both read stale tokens
    // before either acquires the lock.
    expect(txMock.query.mock.invocationCallOrder[0]).toBeLessThan(txOrgMock.first.mock.invocationCallOrder[0]);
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
    expect(getFilters(txOrgMock)).toEqual([{ id: ORG_ID }]);
    expect(txOrgMock.updateFirst).toHaveBeenCalledWith({ accessToken: 'encrypted-new-blob' });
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
    expect(txOrgMock.updateFirst).not.toHaveBeenCalled();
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
    txOrgMock.first.mockResolvedValue(null);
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
    expect(txOrgMock.updateFirst).not.toHaveBeenCalled();
  });
});

describe('findProductionOrganizationId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("only considers the user's orgs that are not a sandbox, a Developer Edition org, or a trial org", async () => {
    orgMock.all.mockResolvedValue([]);

    await findProductionOrganizationId(USER_ID);

    expect(orgMock.distinct).toHaveBeenCalledWith('organizationId');
    expect(getFilters(orgMock)).toEqual([
      { jetstreamUserId2: USER_ID, jetstreamUrl: 'https://jetstream.test' },
      { orgIsSandbox: false },
      { orgOrganizationType: { neq: 'Developer Edition' } },
      { orgTrialExpirationDate: { isNull: undefined } },
    ]);
  });

  it('returns the org id when exactly one production org is connected', async () => {
    orgMock.all.mockResolvedValue([{ organizationId: '00D5e000000HEcBEAW' }]);

    await expect(findProductionOrganizationId(USER_ID)).resolves.toBe('00D5e000000HEcBEAW');
  });

  it('returns null when no production org is connected', async () => {
    orgMock.all.mockResolvedValue([]);

    await expect(findProductionOrganizationId(USER_ID)).resolves.toBeNull();
  });

  it('returns null rather than guessing when several production orgs are connected', async () => {
    orgMock.all.mockResolvedValue([{ organizationId: '00D5e000000HEcBEAW' }, { organizationId: '00D7F000001aBcDUAU' }]);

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
    orgMock.first.mockResolvedValue({ id: ORG_ID });
    orgMock.updateFirst.mockResolvedValue({ id: ORG_ID, orgTrialExpirationDate: null });
    // Behaves like the table: only the caller's own group is found when the lookup is scoped to the caller
    orgGroupMock.first.mockImplementation(async () => {
      const where = getFilters(orgGroupMock).at(-1) as { id: string; userId?: string };
      return where.id === OWN_GROUP_ID && where.userId === USER_ID ? { id: OWN_GROUP_ID } : null;
    });
  });

  it('moves the org into a group the caller owns', async () => {
    await moveSalesforceOrg(USER_ID, UNIQUE_ID, { orgGroupId: OWN_GROUP_ID });

    expect(getFilters(orgGroupMock)).toEqual([{ id: OWN_GROUP_ID, userId: USER_ID }]);
    expect(getFilters(orgMock).at(-1)).toEqual({ id: ORG_ID });
    expect(orgMock.updateFirst).toHaveBeenCalledWith({ jetstreamOrganizationId: OWN_GROUP_ID });
  });

  it.each([['orgGroupId'], ['jetstreamOrganizationId']] as const)(
    "refuses to move the org into another user's group passed as %s",
    async (fieldName) => {
      await expect(moveSalesforceOrg(USER_ID, UNIQUE_ID, { [fieldName]: OTHER_USERS_GROUP_ID })).rejects.toThrow(
        'An org group does not exist with the provided input',
      );

      expect(orgMock.updateFirst).not.toHaveBeenCalled();
    },
  );

  it('removes the org from its group without looking a group up', async () => {
    await moveSalesforceOrg(USER_ID, UNIQUE_ID, { orgGroupId: null });

    expect(orgGroupMock.first).not.toHaveBeenCalled();
    expect(orgMock.updateFirst).toHaveBeenCalledWith({ jetstreamOrganizationId: null });
  });

  it('refuses an org the caller does not have', async () => {
    orgMock.first.mockResolvedValue(null);

    await expect(moveSalesforceOrg(USER_ID, UNIQUE_ID, { orgGroupId: OWN_GROUP_ID })).rejects.toThrow(
      'An org does not exist with the provided input',
    );
    expect(orgMock.updateFirst).not.toHaveBeenCalled();
  });
});
