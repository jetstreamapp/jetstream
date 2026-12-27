import { assertStripeCustomerOwner, prisma } from '@jetstream/api-config';
import type { DbMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserFacingError } from '../../utils/error-handler';
import {
  checkUserEntitlement,
  deleteUserAndAllRelatedData,
  findActiveTeamAccessProfile,
  findActiveTeamIdForUser,
  findIdByUserIdUserFacing,
  getBillingAccount,
  hasManualBilling,
  hasTeamMembership,
  setOrgExpirationEmailsEnabled,
  updateUser,
  upsertBillingAccount,
} from '../user.db';
import { getFilters, getIncluded } from './recorded-filters';

const loggerMock = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }));

vi.mock('@jetstream/api-config', async () => {
  const { createDbMock } = await import('./recorded-filters');
  return {
    assertStripeCustomerOwner: vi.fn(),
    logger: loggerMock,
    prisma: createDbMock(),
  };
});

vi.mock('../feature-flags.db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../feature-flags.db')>()),
  resolveFeatureFlagsForUser: vi.fn(async () => ({})),
}));

vi.mock('../../services/feature-flag-signing.service', () => ({
  signFeatureFlags: vi.fn(() => 'signature'),
}));

const prismaMock = prisma as unknown as DbMock;
const userMock = prismaMock.orm.public.User;
const userPreferenceMock = prismaMock.orm.public.UserPreference;
const teamMemberMock = prismaMock.orm.public.TeamMember;
const teamEntitlementMock = prismaMock.orm.public.TeamEntitlement;
const sessionsMock = prismaMock.orm.public.sessions;
const billingAccountMock = prismaMock.orm.public.BillingAccount;

const sqlError = (sqlState: string) => Object.assign(new Error('constraint violation'), { kind: 'sql_query', sqlState });

const sessionUser = {
  id: 'user-session-id',
  email: 'user@example.com',
  name: 'Existing User',
};

describe('updateUser security regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userMock.updateFirst.mockResolvedValue({ id: sessionUser.id });
    userPreferenceMock.createAll.mockResolvedValue([{ id: 'preference-1' }]);
  });

  it('stores SQL-looking profile names as literal values scoped to the session user', async () => {
    const name = "Staging Test' AND '1'='1' --";

    await updateUser(sessionUser as any, { name });

    expect(getFilters(userMock)[0]).toEqual({ id: sessionUser.id });
    expect(userMock.updateFirst).toHaveBeenCalledWith({ name });
  });

  it('stores path-looking profile names as literal values and never trusts body identity fields', async () => {
    const name = '../../profile';

    await updateUser(sessionUser as any, { id: 'attacker-selected-id', name } as any);

    expect(getFilters(userMock)).toEqual([{ id: sessionUser.id }, { id: sessionUser.id }]);
    expect(userMock.updateFirst).toHaveBeenCalledWith({ name });
  });

  it('logs only userId (not the full session user object) when updateUser fails', async () => {
    const error = new Error('write failed');
    userMock.updateFirst.mockRejectedValueOnce(error);

    await expect(updateUser(sessionUser as any, { name: 'New Name' })).rejects.toThrow('write failed');

    expect(loggerMock.error).toHaveBeenCalledWith({ userId: sessionUser.id, err: error }, '[DB][USER][UPDATE][ERROR]');
    const loggedPayload = loggerMock.error.mock.calls[0][0] as Record<string, unknown>;
    expect(loggedPayload).not.toHaveProperty('user');
  });
});

describe('updateUser preferences', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userMock.updateFirst.mockResolvedValue({ id: sessionUser.id });
    userPreferenceMock.createAll.mockResolvedValue([]);
    userPreferenceMock.updateFirst.mockResolvedValue({ id: 'preference-1' });
  });

  const getCreatedPreferences = () => userPreferenceMock.createAll.mock.calls[0][0][0];
  const getUpdatedPreferences = () => userPreferenceMock.updateFirst.mock.calls[0][0];

  it('writes only the preferences that were sent, so concurrent partial updates cannot undo each other', async () => {
    await updateUser(sessionUser as any, { preferences: { recordSyncEnabled: false } });

    expect(userMock.updateFirst).toHaveBeenCalledWith({ name: undefined });
    expect(getUpdatedPreferences()).toEqual({
      skipFrontdoorLogin: undefined,
      recordSyncEnabled: false,
      orgExpirationEmailsEnabled: undefined,
      soqlQueryFormatOptions: undefined,
    });
  });

  it('preserves an explicit org expiration email opt-out for both new and existing preferences', async () => {
    await updateUser(sessionUser as any, { preferences: { orgExpirationEmailsEnabled: false } });

    expect(getCreatedPreferences().orgExpirationEmailsEnabled).toBe(false);
    expect(getCreatedPreferences().recordSyncEnabled).toBe(false);
    expect(getUpdatedPreferences().recordSyncEnabled).toBeUndefined();
    expect(getUpdatedPreferences().orgExpirationEmailsEnabled).toBe(false);
  });

  it('fills in defaults for preferences that were not sent when creating the preferences record', async () => {
    await updateUser(sessionUser as any, { preferences: { skipFrontdoorLogin: true } });

    expect(getCreatedPreferences()).toEqual({
      userId: sessionUser.id,
      skipFrontdoorLogin: true,
      // Saving another preference must not turn record sync on for a user who never had a row
      recordSyncEnabled: false,
      orgExpirationEmailsEnabled: true,
      soqlQueryFormatOptions: expect.objectContaining({ numIndent: 1, fieldMaxLineLength: 1 }),
    });
  });
});

describe('setOrgExpirationEmailsEnabled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userPreferenceMock.createAll.mockResolvedValue([]);
    userPreferenceMock.updateFirst.mockResolvedValue({ id: 'preference-1' });
  });

  it('writes only the email preference, creating the preferences row when the user has none', async () => {
    await expect(setOrgExpirationEmailsEnabled('user-1', false)).resolves.toBe(true);

    expect(userPreferenceMock.createAll).toHaveBeenCalledWith(
      [{ userId: 'user-1', orgExpirationEmailsEnabled: false, recordSyncEnabled: false }],
      { onConflict: 'skip', conflictOn: ['userId'] },
    );
    expect(getFilters(userPreferenceMock)).toEqual([{ userId: 'user-1' }]);
    expect(userPreferenceMock.updateFirst).toHaveBeenCalledWith({ orgExpirationEmailsEnabled: false });
  });

  it('does nothing for a user that no longer exists', async () => {
    userPreferenceMock.createAll.mockRejectedValueOnce(sqlError('23503'));

    await expect(setOrgExpirationEmailsEnabled('deleted-user', false)).resolves.toBe(false);
  });

  it('propagates unrelated database failures', async () => {
    const error = new Error('Database unavailable');
    userPreferenceMock.createAll.mockRejectedValueOnce(error);
    await expect(setOrgExpirationEmailsEnabled('user-1', false)).rejects.toBe(error);
  });
});

describe('findActiveTeamAccessProfile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the profile the user is assigned in an active team', async () => {
    const accessProfile = { id: 'profile-1', version: 3, policy: { v: 1, tools: [], operations: [], surfaces: ['desktop'] } };
    teamMemberMock.first.mockResolvedValue({ accessProfile });

    await expect(findActiveTeamAccessProfile({ userId: sessionUser.id })).resolves.toEqual(accessProfile);
    // A membership of an inactive team is ignored, matching /api/me
    expect(getFilters(teamMemberMock)).toEqual([{ userId: sessionUser.id }, { team: { some: { status: 'ACTIVE' } } }]);
  });

  it('returns null for a member without a profile', async () => {
    teamMemberMock.first.mockResolvedValue({ accessProfile: null });

    await expect(findActiveTeamAccessProfile({ userId: sessionUser.id })).resolves.toBeNull();
  });

  it('returns null for a user without a membership in an active team', async () => {
    teamMemberMock.first.mockResolvedValue(null);

    await expect(findActiveTeamAccessProfile({ userId: sessionUser.id })).resolves.toBeNull();
  });
});

describe('findIdByUserIdUserFacing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('only reads the membership of an active team, so a profile from an inactive team cannot block desktop or extension sign in', async () => {
    userMock.firstOrThrow.mockResolvedValue({
      id: sessionUser.id,
      email: sessionUser.email,
      name: sessionUser.name,
      emailVerified: true,
      picture: null,
      preferences: null,
      entitlements: null,
      subscriptions: [],
      teamMembership: null,
    });

    const userProfile = await findIdByUserIdUserFacing({ userId: sessionUser.id });

    expect(userProfile.teamMembership).toBeNull();
    // The desktop and extension initSession surface checks read `teamMembership.accessProfile` from this
    // result, so the select is the only thing excluding an inactive team's profile (matches verifyToken)
    const teamMembershipQuery = getIncluded(userMock, 'teamMembership');
    expect(getFilters(teamMembershipQuery)).toEqual([{ team: { some: { status: 'ACTIVE' } } }]);
    expect(getIncluded(teamMembershipQuery, 'accessProfile').select).toHaveBeenCalledWith('id', 'name', 'version', 'policy');
  });
});

describe('getBillingAccount gates the team customer on active membership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function inactiveAdminWithTeamCustomer({ personalCustomerId }: { personalCustomerId: string | null }) {
    return {
      billingAccount: personalCustomerId ? { customerId: personalCustomerId, manualBilling: false } : null,
      teamMembership: {
        status: 'INACTIVE',
        role: 'ADMIN',
        team: {
          id: 'team-1',
          status: 'ACTIVE',
          billingAccount: { customerId: 'cus_team', manualBilling: false },
        },
      },
    };
  }

  it('does not resolve a DEACTIVATED admin to the team Stripe customer (no personal account -> null)', async () => {
    userMock.first.mockResolvedValue(inactiveAdminWithTeamCustomer({ personalCustomerId: null }));

    const result = await getBillingAccount('deactivated-admin-id');

    // The inactive membership no longer opens the team's billing portal.
    expect(result).toBeNull();
  });

  it('falls through to the DEACTIVATED member personal billing account instead of the team customer', async () => {
    userMock.first.mockResolvedValue(inactiveAdminWithTeamCustomer({ personalCustomerId: 'cus_personal' }));

    const result = await getBillingAccount('deactivated-admin-id');

    // Their own customer, as a plain user — never the shared team customer.
    expect(result).toEqual({ customerId: 'cus_personal', manualBilling: false, teamId: null, teamRole: null });
  });

  it('still resolves an ACTIVE admin of an ACTIVE team to the team Stripe customer', async () => {
    userMock.first.mockResolvedValue({
      billingAccount: null,
      teamMembership: {
        status: 'ACTIVE',
        role: 'ADMIN',
        team: { id: 'team-1', status: 'ACTIVE', billingAccount: { customerId: 'cus_team', manualBilling: false } },
      },
    });

    const result = await getBillingAccount('active-admin-id');

    expect(result).toEqual({ customerId: 'cus_team', manualBilling: false, teamId: 'team-1', teamRole: 'ADMIN' });
  });

  it('does not resolve the team customer when the team itself is INACTIVE', async () => {
    userMock.first.mockResolvedValue({
      billingAccount: null,
      teamMembership: {
        status: 'ACTIVE',
        role: 'ADMIN',
        team: { id: 'team-1', status: 'INACTIVE', billingAccount: { customerId: 'cus_team', manualBilling: false } },
      },
    });

    const result = await getBillingAccount('admin-of-inactive-team');

    expect(result).toBeNull();
  });
});

describe('upsertBillingAccount', () => {
  const USER_ID = 'user-1';

  const uniqueConstraintError = () => sqlError('23505');

  function existingAccount({ customerId, paidSubscriptionIds = [] }: { customerId: string; paidSubscriptionIds?: string[] }) {
    billingAccountMock.first.mockResolvedValue({
      customerId,
      subscriptions: paidSubscriptionIds.map((subscriptionId) => ({ subscriptionId })),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    billingAccountMock.first.mockResolvedValue(null);
    billingAccountMock.create.mockImplementation(async (data: { customerId: string }) => ({ customerId: data.customerId }));
    billingAccountMock.updateAndCount.mockResolvedValue(1);
  });

  it('looks the account up by user id alone and reads only the paid subscriptions recorded on it', async () => {
    await upsertBillingAccount({ userId: USER_ID, customerId: 'cus_1', canRepoint: true });

    expect(getFilters(billingAccountMock)).toEqual([{ userId: USER_ID }]);
    expect(billingAccountMock.select).toHaveBeenCalledWith('customerId');
    const subscriptionsQuery = getIncluded(billingAccountMock, 'subscriptions');
    expect(getFilters(subscriptionsQuery)).toEqual([{ status: { in: ['ACTIVE', 'TRIALING'] } }]);
    expect(subscriptionsQuery.select).toHaveBeenCalledWith('subscriptionId');
  });

  it('creates the account for a user who has none', async () => {
    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_1', canRepoint: false })).resolves.toEqual({
      customerId: 'cus_1',
    });
    expect(billingAccountMock.create).toHaveBeenCalledWith({ customerId: 'cus_1', userId: USER_ID });
  });

  it('leaves an account already on the customer alone', async () => {
    existingAccount({ customerId: 'cus_1', paidSubscriptionIds: ['sub_1'] });

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_1', canRepoint: false })).resolves.toEqual({
      customerId: 'cus_1',
    });
    expect(billingAccountMock.create).not.toHaveBeenCalled();
    expect(billingAccountMock.updateAndCount).not.toHaveBeenCalled();
  });

  // The unique violation used to abort checkout completion after the user had already been charged
  it('moves the account to a second paid customer instead of failing on the unique user id', async () => {
    existingAccount({ customerId: 'cus_old' });
    billingAccountMock.create.mockRejectedValue(uniqueConstraintError());

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_new', canRepoint: true })).resolves.toEqual({
      customerId: 'cus_new',
    });
    expect(billingAccountMock.create).not.toHaveBeenCalled();
    // The write repeats the old customer and the no-paid-subscription condition so it cannot take a paid account
    expect(getFilters(billingAccountMock).slice(1)).toEqual([
      { userId: USER_ID, customerId: 'cus_old' },
      { subscriptions: { none: { status: { in: ['ACTIVE', 'TRIALING'] } } } },
    ]);
    expect(billingAccountMock.updateAndCount).toHaveBeenCalledWith({ customerId: 'cus_new' });
  });

  it('keeps a disputed previous billing customer in place for reconciliation', async () => {
    existingAccount({ customerId: 'cus_disputed' });
    vi.mocked(assertStripeCustomerOwner).mockRejectedValueOnce(new Error('billing ownership conflict'));

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_new', canRepoint: true })).rejects.toThrow(
      'billing ownership conflict',
    );
    expect(assertStripeCustomerOwner).toHaveBeenCalledWith('cus_disputed', { userId: USER_ID });
    expect(billingAccountMock.updateAndCount).not.toHaveBeenCalled();
  });

  it('keeps the account on its customer when the new one has nothing paid for', async () => {
    existingAccount({ customerId: 'cus_old' });

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_new', canRepoint: false })).resolves.toEqual({
      customerId: 'cus_old',
    });
    expect(billingAccountMock.updateAndCount).not.toHaveBeenCalled();
    expect(loggerMock.error).not.toHaveBeenCalled();
  });

  it('keeps the account on a customer that is still paid for and flags the double charge for a refund', async () => {
    existingAccount({ customerId: 'cus_old', paidSubscriptionIds: ['sub_old'] });

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_new', canRepoint: true })).resolves.toEqual({
      customerId: 'cus_old',
    });
    expect(billingAccountMock.updateAndCount).not.toHaveBeenCalled();
    expect(loggerMock.error).toHaveBeenCalledTimes(1);
    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID, customerId: 'cus_new', billingAccountCustomerId: 'cus_old' }),
      expect.stringContaining('review for a refund'),
    );
  });

  it('reports the customer a concurrent event moved the account to', async () => {
    existingAccount({ customerId: 'cus_old' });
    billingAccountMock.updateAndCount.mockResolvedValue(0);
    billingAccountMock.firstOrThrow.mockResolvedValue({ customerId: 'cus_other' });

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_new', canRepoint: true })).resolves.toEqual({
      customerId: 'cus_other',
    });
  });

  it('flags the double charge when the current customer is paid for between the read and the write', async () => {
    billingAccountMock.first
      .mockResolvedValueOnce({ customerId: 'cus_old', subscriptions: [] })
      .mockResolvedValueOnce({ customerId: 'cus_old', subscriptions: [{ subscriptionId: 'sub_old' }] });
    billingAccountMock.updateAndCount.mockResolvedValueOnce(0);
    billingAccountMock.firstOrThrow.mockResolvedValue({ customerId: 'cus_old' });

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_new', canRepoint: true })).resolves.toEqual({
      customerId: 'cus_old',
    });
    expect(billingAccountMock.updateAndCount).toHaveBeenCalledTimes(1);
    expect(loggerMock.error).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('review for a refund'));
  });

  it('reports the customer of an account a concurrent event created first when this one may not replace it', async () => {
    billingAccountMock.first
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ userId: USER_ID })
      .mockResolvedValueOnce({ customerId: 'cus_other', subscriptions: [] });
    billingAccountMock.create.mockRejectedValue(uniqueConstraintError());

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_new', canRepoint: false })).resolves.toEqual({
      customerId: 'cus_other',
    });
    expect(billingAccountMock.updateAndCount).not.toHaveBeenCalled();
  });

  // An unpaid customer's event can win the create; the paid customer's event must still take the account
  it('moves an account a concurrent event created for an unpaid customer to the paid one', async () => {
    billingAccountMock.first
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ userId: USER_ID })
      .mockResolvedValueOnce({ customerId: 'cus_unpaid', subscriptions: [] });
    billingAccountMock.create.mockRejectedValue(uniqueConstraintError());

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_paid', canRepoint: true })).resolves.toEqual({
      customerId: 'cus_paid',
    });
    expect(getFilters(billingAccountMock)).toContainEqual({ userId: USER_ID, customerId: 'cus_unpaid' });
    expect(billingAccountMock.updateAndCount).toHaveBeenCalledWith({ customerId: 'cus_paid' });
  });

  it('flags the double charge when another paid customer claims the account between the read and the write', async () => {
    existingAccount({ customerId: 'cus_unpaid' });
    billingAccountMock.updateAndCount.mockResolvedValueOnce(0);
    billingAccountMock.firstOrThrow.mockResolvedValue({ customerId: 'cus_other_paid' });

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_new', canRepoint: true })).resolves.toEqual({
      customerId: 'cus_other_paid',
    });
    expect(loggerMock.error).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: 'cus_new', billingAccountCustomerId: 'cus_other_paid' }),
      expect.stringContaining('review for a refund'),
    );
  });

  // `customerId` is unique too, so the same error means another user's account holds this customer
  it('rethrows a unique violation when no account exists for the user instead of retrying forever', async () => {
    billingAccountMock.create.mockRejectedValue(uniqueConstraintError());

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_taken', canRepoint: true })).rejects.toMatchObject({
      sqlState: '23505',
    });
    expect(billingAccountMock.first).toHaveBeenCalledTimes(2);
  });

  it('rethrows any other database error', async () => {
    billingAccountMock.create.mockRejectedValue(new Error('connection lost'));

    await expect(upsertBillingAccount({ userId: USER_ID, customerId: 'cus_1', canRepoint: true })).rejects.toThrow('connection lost');
  });
});

describe('checkUserEntitlement and hasManualBilling require ACTIVE team status', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('checkUserEntitlement filters team membership by ACTIVE status and ACTIVE team status', async () => {
    teamMemberMock.first.mockResolvedValue({ teamId: 'team-1' });
    teamEntitlementMock.aggregate.mockResolvedValue({ total: 1 });

    await expect(checkUserEntitlement({ userId: sessionUser.id, entitlement: 'desktop' })).resolves.toBe(true);
    expect(getFilters(teamMemberMock)).toEqual([{ userId: sessionUser.id, status: 'ACTIVE' }, { team: { some: { status: 'ACTIVE' } } }]);
    expect(getFilters(teamEntitlementMock)).toEqual([{ teamId: 'team-1' }, { desktop: { eq: true } }]);
  });

  it('hasManualBilling filters team membership by ACTIVE status and ACTIVE team status', async () => {
    userMock.first.mockResolvedValue({ billingAccount: null, teamMembership: null });

    await expect(hasManualBilling({ userId: sessionUser.id })).resolves.toBe(false);
    expect(getFilters(userMock)).toEqual([{ id: sessionUser.id }]);
    expect(getIncluded(userMock, 'billingAccount').select).toHaveBeenCalledWith('manualBilling');
    const teamMembershipQuery = getIncluded(userMock, 'teamMembership');
    expect(getFilters(teamMembershipQuery)).toEqual([{ status: 'ACTIVE' }, { team: { some: { status: 'ACTIVE' } } }]);
    expect(getIncluded(getIncluded(teamMembershipQuery, 'team'), 'billingAccount').select).toHaveBeenCalledWith('manualBilling');
  });
});

describe('deleteUserAndAllRelatedData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userMock.firstOrThrow.mockResolvedValue({ id: sessionUser.id });
    userMock.deleteFirst.mockResolvedValue({ id: sessionUser.id });
    sessionsMock.deleteAndCount.mockResolvedValue(1);
  });

  it('locks the user row and throws UserFacingError if any TeamMember row exists', async () => {
    teamMemberMock.aggregate.mockResolvedValue({ total: 1 });

    await expect(deleteUserAndAllRelatedData(sessionUser.id)).rejects.toBeInstanceOf(UserFacingError);

    expect(prismaMock.transaction).toHaveBeenCalledTimes(1);
    expect(userMock.forUpdate).toHaveBeenCalledTimes(1);
    expect(userMock.firstOrThrow).toHaveBeenCalledTimes(1);
    expect(userMock.firstOrThrow.mock.invocationCallOrder[0]).toBeLessThan(teamMemberMock.aggregate.mock.invocationCallOrder[0]);
    expect(getFilters(teamMemberMock)).toEqual([{ userId: sessionUser.id }]);
    expect(userMock.deleteFirst).not.toHaveBeenCalled();
    expect(sessionsMock.deleteAndCount).not.toHaveBeenCalled();
  });

  it('deletes the user and sessions inside the transaction when no TeamMember row exists', async () => {
    teamMemberMock.aggregate.mockResolvedValue({ total: 0 });

    await deleteUserAndAllRelatedData(sessionUser.id);

    expect(prismaMock.transaction).toHaveBeenCalledTimes(1);
    expect(userMock.deleteFirst).toHaveBeenCalledTimes(1);
    expect(getFilters(userMock)).toEqual([{ id: sessionUser.id }, { id: sessionUser.id }]);
    expect(getFilters(sessionsMock)).toEqual([{ userId: sessionUser.id }]);
    expect(sessionsMock.deleteAndCount).toHaveBeenCalledTimes(1);
  });

  it('hasTeamMembership and findActiveTeamIdForUser query Postgres authoritatively', async () => {
    teamMemberMock.aggregate.mockResolvedValue({ total: 1 });
    teamMemberMock.first.mockResolvedValue({ teamId: 'team-1' });

    await expect(hasTeamMembership(sessionUser.id)).resolves.toBe(true);
    await expect(findActiveTeamIdForUser(sessionUser.id)).resolves.toBe('team-1');
    expect(getFilters(teamMemberMock).slice(1)).toEqual([
      { userId: sessionUser.id, status: 'ACTIVE' },
      { team: { some: { status: 'ACTIVE' } } },
    ]);
  });
});
