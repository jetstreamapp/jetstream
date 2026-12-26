import { assertStripeCustomerOwner, logger, prisma } from '@jetstream/api-config';
import { getPendingEmailChangeForUser } from '@jetstream/auth/server';
import { UserProfileSession } from '@jetstream/auth/types';
import {
  Entitlement,
  isForeignKeyConstraintError,
  isUniqueConstraintError,
  requireRow,
  upsertOnUniqueIndex,
  type DbExecutor,
} from '@jetstream/prisma';
import {
  Maybe,
  SoqlQueryFormatOptions,
  SoqlQueryFormatOptionsSchema,
  TeamMemberRole,
  TeamMemberStatusSchema,
  TeamStatusSchema,
  UserProfileUi,
  UserProfileUiSchema,
} from '@jetstream/types';
import { signFeatureFlags } from '../services/feature-flag-signing.service';
import { UserFacingError } from '../utils/error-handler';
import { resolveActiveTeamIdForUser as findActiveTeamIdForUser, resolveFeatureFlagsForUser } from './feature-flags.db';

const selectFullUserFacingProfile = (db: DbExecutor = prisma) =>
  db.orm.public.User.select('id', 'name', 'email', 'emailVerified', 'picture', 'hasPasswordSet', 'createdAt', 'updatedAt')
    .include('preferences')
    .include('identities', (identities) =>
      identities.select(
        'type',
        'email',
        'emailVerified',
        'familyName',
        'givenName',
        'name',
        'picture',
        'provider',
        'providerAccountId',
        'isPrimary',
        'username',
        'createdAt',
        'updatedAt',
      ),
    )
    .include('authFactors', (authFactors) => authFactors.select('type', 'enabled', 'createdAt', 'updatedAt'))
    .include('billingAccount', (billingAccount) => billingAccount.select('customerId'))
    .include('teamMembership', (teamMembership) =>
      teamMembership
        .where({ status: 'ACTIVE' })
        .select('role')
        .include('team', (team) => team.select('id', 'name', 'billingStatus')),
    );

const selectUserFacingProfile = () =>
  prisma.orm.public.User.select('id', 'name', 'email', 'emailVerified', 'picture')
    .include('preferences')
    .include('billingAccount', (billingAccount) => billingAccount.select('customerId'))
    .include('entitlements', (entitlements) =>
      entitlements.select('analysisTools', 'chromeExtension', 'desktop', 'googleDrive', 'recordSync', 'salesforceCanvas'),
    )
    .include('subscriptions', (subscriptions) => subscriptions.select('id', 'productId', 'subscriptionId', 'priceId', 'status'))
    .include('teamMembership', (teamMembership) =>
      teamMembership
        .where((membership) => membership.team.some({ status: 'ACTIVE' }))
        .select('role', 'status')
        .include('accessProfile', (accessProfile) => accessProfile.select('id', 'name', 'version', 'policy'))
        .include('team', (team) =>
          team
            .select('id', 'name', 'billingStatus')
            .include('entitlements', (entitlements) =>
              entitlements.select('analysisTools', 'chromeExtension', 'desktop', 'googleDrive', 'recordSync', 'salesforceCanvas'),
            ),
        ),
    );

export async function findUserWithIdentitiesById(id: string) {
  // pendingEmailChange rides along on the profile payload so the UI gets it without a second request
  // or any polling - every profile mutation already returns this shape. What counts as "pending" is
  // policy, so it is read through the canonical helper rather than restated here.
  const [user, pendingEmailChange] = await Promise.all([
    selectFullUserFacingProfile().where({ id }).firstOrThrow(),
    getPendingEmailChangeForUser(id),
  ]);

  return { ...user, pendingEmailChange };
}

export const findById = (id: string) => {
  return selectUserFacingProfile().where({ id }).firstOrThrow();
};

export const findByIdWithSubscriptions = (id: string) => {
  return prisma.orm.public.User.where({ id })
    .select('id', 'email', 'name')
    .include('entitlements', (entitlements) =>
      entitlements.select('analysisTools', 'chromeExtension', 'desktop', 'googleDrive', 'recordSync'),
    )
    .include('billingAccount', (billingAccount) => billingAccount.select('customerId', 'manualBilling'))
    .include('subscriptions', (subscriptions) =>
      subscriptions.where({ status: 'ACTIVE' }).select('id', 'customerId', 'productId', 'subscriptionId', 'priceId', 'status'),
    )
    .firstOrThrow();
};

export const findIdByUserIdUserFacing = async ({
  userId,
  omitSubscriptions = false,
}: {
  userId: string;
  omitSubscriptions?: boolean;
}): Promise<UserProfileUi> => {
  const user = await selectUserFacingProfile().where({ id: userId }).firstOrThrow();
  // teamMembership is already filtered to an ACTIVE team by selectUserFacingProfile; require an ACTIVE
  // membership too so team-scoped entitlements and flags match the rule in resolveActiveTeamIdForUser used by checkFeatureFlag.
  const hasActiveTeamMembership = user.teamMembership?.status === TeamMemberStatusSchema.enum.ACTIVE;
  const teamId = hasActiveTeamMembership ? (user.teamMembership?.team?.id ?? null) : null;
  const featureFlags = await resolveFeatureFlagsForUser({ userId: user.id, teamId });
  // prefer team entitlements only for an active membership, otherwise user entitlements
  return UserProfileUiSchema.parse({
    ...user,
    entitlements: hasActiveTeamMembership ? (user.teamMembership?.team?.entitlements ?? user.entitlements) : user.entitlements,
    subscriptions: omitSubscriptions ? [] : user.subscriptions,
    featureFlags,
    featureFlagsSignature: signFeatureFlags(user.id, featureFlags),
  });
};

/**
 * The access profile that applies to a user, or null for full access. Matches `/api/me`, which ignores the membership
 * of an inactive team, so the heartbeat fingerprint and the web surface check agree with the client.
 */
export const findActiveTeamAccessProfile = async ({ userId }: { userId: string }) => {
  const teamMembership = await prisma.orm.public.TeamMember.where({ userId })
    .where((teamMember) => teamMember.team.some({ status: 'ACTIVE' }))
    .select('teamId')
    .include('accessProfile', (accessProfile) => accessProfile.select('id', 'version', 'policy'))
    .first();
  return teamMembership?.accessProfile ?? null;
};

export { findActiveTeamIdForUser };

export const hasTeamMembership = async (userId: string): Promise<boolean> => {
  const { total } = await prisma.orm.public.TeamMember.where({ userId }).aggregate((aggregate) => ({ total: aggregate.count() }));
  return total > 0;
};

export const getBillingAccount = async (id: string) => {
  const userBillingAccount = await prisma.orm.public.User.where({ id })
    .select('id')
    .include('billingAccount', (billingAccount) => billingAccount.select('customerId', 'manualBilling'))
    .include('teamMembership', (teamMembership) =>
      teamMembership
        .select('status', 'role')
        .include('team', (team) =>
          team.select('id', 'status').include('billingAccount', (billingAccount) => billingAccount.select('customerId', 'manualBilling')),
        ),
    )
    .first();
  const teamMembership = userBillingAccount?.teamMembership;
  const hasActiveTeamMembership =
    teamMembership?.status === TeamMemberStatusSchema.enum.ACTIVE && teamMembership?.team?.status === TeamStatusSchema.enum.ACTIVE;
  if (hasActiveTeamMembership && teamMembership?.team?.billingAccount?.customerId) {
    return {
      customerId: teamMembership.team.billingAccount.customerId,
      manualBilling: teamMembership.team.billingAccount.manualBilling,
      teamId: teamMembership.team.id,
      teamRole: teamMembership.role as TeamMemberRole,
    };
  }
  if (userBillingAccount?.billingAccount?.customerId) {
    return {
      customerId: userBillingAccount.billingAccount.customerId,
      manualBilling: userBillingAccount.billingAccount.manualBilling,
      teamId: null,
      teamRole: null,
    };
  }
  return null;
};

export const hasManualBilling = async ({ userId }: { userId: string }): Promise<boolean> => {
  const userBillingAccount = await prisma.orm.public.User.where({ id: userId })
    .select('id')
    .include('billingAccount', (billingAccount) => billingAccount.select('manualBilling'))
    .include('teamMembership', (teamMembership) =>
      teamMembership
        .where({ status: TeamMemberStatusSchema.enum.ACTIVE })
        .where((membership) => membership.team.some({ status: TeamStatusSchema.enum.ACTIVE }))
        .select('teamId')
        .include('team', (team) => team.select('id').include('billingAccount', (billingAccount) => billingAccount.select('manualBilling'))),
    )
    .first();
  if (userBillingAccount?.teamMembership?.team?.billingAccount?.manualBilling) {
    return true;
  }
  if (userBillingAccount?.billingAccount?.manualBilling) {
    return true;
  }
  return false;
};

export const isPaidUser = async ({ teamId, userId }: { teamId: Maybe<string>; userId: string }): Promise<boolean> => {
  const { total: individualSubscriptionCount } = await prisma.orm.public.Subscription.where({ userId })
    .where((subscription) => subscription.status.in(PAID_SUBSCRIPTION_STATUSES))
    .aggregate((aggregate) => ({ total: aggregate.count() }));
  if (individualSubscriptionCount > 0) {
    return true;
  }
  if (!teamId) {
    return false;
  }
  const { total: teamSubscriptionCount } = await prisma.orm.public.TeamSubscription.where({ teamId })
    .where((subscription) => subscription.status.in(PAID_SUBSCRIPTION_STATUSES))
    .aggregate((aggregate) => ({ total: aggregate.count() }));
  return teamSubscriptionCount > 0;
};

export const checkUserEntitlement = async ({
  userId,
  entitlement,
}: {
  userId: string;
  entitlement: keyof Omit<Entitlement, 'id' | 'userId' | 'createdAt' | 'updatedAt'>;
}): Promise<boolean> => {
  // prefer team entitlement if exists, otherwise check user entitlement
  const teamId = await findActiveTeamIdForUser(userId);

  if (teamId) {
    const { total } = await prisma.orm.public.TeamEntitlement.where({ teamId })
      .where((teamEntitlement) => teamEntitlement[entitlement].eq(true))
      .aggregate((aggregate) => ({ total: aggregate.count() }));
    return total > 0;
  }

  const { total } = await prisma.orm.public.Entitlement.where({ userId })
    .where((userEntitlement) => userEntitlement[entitlement].eq(true))
    .aggregate((aggregate) => ({ total: aggregate.count() }));
  return total > 0;
};

/**
 * A user with no preferences row has record sync off (the profile's default), so creating the row to
 * save some other preference must not turn sync on as a side effect.
 */
const NEW_PREFERENCE_ROW_RECORD_SYNC_ENABLED = false;

export async function updateUser(
  user: UserProfileSession,
  data: {
    name?: string;
    preferences?: {
      skipFrontdoorLogin?: boolean;
      recordSyncEnabled?: boolean;
      orgExpirationEmailsEnabled?: boolean;
      soqlQueryFormatOptions?: SoqlQueryFormatOptions;
    };
  },
) {
  try {
    // PATCH update - only the fields that were sent are written, in one transaction, so partial updates made at the
    // same time (e.g. from two devices) cannot undo each other. Prisma skips `undefined` fields.
    const preferenceChanges = {
      skipFrontdoorLogin: data.preferences?.skipFrontdoorLogin,
      recordSyncEnabled: data.preferences?.recordSyncEnabled,
      orgExpirationEmailsEnabled: data.preferences?.orgExpirationEmailsEnabled,
      soqlQueryFormatOptions: data.preferences?.soqlQueryFormatOptions,
    };

    const updatedUser = await prisma.transaction(async (tx) => {
      requireRow(await tx.orm.public.User.where({ id: user.id }).select('id').updateFirst({ name: data.name }));
      await upsertOnUniqueIndex({
        insert: () =>
          tx.orm.public.UserPreference.select('id').createAll(
            [
              {
                userId: user.id,
                skipFrontdoorLogin: preferenceChanges.skipFrontdoorLogin ?? false,
                recordSyncEnabled: preferenceChanges.recordSyncEnabled ?? NEW_PREFERENCE_ROW_RECORD_SYNC_ENABLED,
                orgExpirationEmailsEnabled: preferenceChanges.orgExpirationEmailsEnabled ?? true,
                soqlQueryFormatOptions: preferenceChanges.soqlQueryFormatOptions ?? SoqlQueryFormatOptionsSchema.parse({}),
              },
            ],
            { onConflict: 'skip', conflictOn: ['userId'] },
          ),
        update: () => tx.orm.public.UserPreference.where({ userId: user.id }).select('id').updateFirst(preferenceChanges),
      });
      return selectFullUserFacingProfile(tx).where({ id: user.id }).firstOrThrow();
    });
    return updatedUser;
  } catch (ex) {
    logger.error({ userId: user.id, err: ex }, '[DB][USER][UPDATE][ERROR]');
    throw ex;
  }
}

/**
 * For the emailed unsubscribe links, where there is no session. Returns false when the user no longer
 * exists so the caller can respond the same way either way.
 */
export async function setOrgExpirationEmailsEnabled(userId: string, orgExpirationEmailsEnabled: boolean): Promise<boolean> {
  try {
    await upsertOnUniqueIndex({
      insert: () =>
        prisma.orm.public.UserPreference.select('id').createAll(
          [{ userId, orgExpirationEmailsEnabled, recordSyncEnabled: NEW_PREFERENCE_ROW_RECORD_SYNC_ENABLED }],
          { onConflict: 'skip', conflictOn: ['userId'] },
        ),
      update: () => prisma.orm.public.UserPreference.where({ userId }).select('id').updateFirst({ orgExpirationEmailsEnabled }),
    });
    return true;
  } catch (error) {
    // The only foreign key on UserPreference is the account, which may have been deleted.
    if (isForeignKeyConstraintError(error)) {
      return false;
    }
    throw error;
  }
}

export async function deleteUserAndAllRelatedData(userId: string): Promise<void> {
  await prisma.transaction(async (tx) => {
    // Locks the account for the rest of the transaction, and fails when it does not exist
    await tx.orm.public.User.where({ id: userId }).select('id').forUpdate().firstOrThrow();
    const { total: teamMembershipCount } = await tx.orm.public.TeamMember.where({ userId }).aggregate((aggregate) => ({
      total: aggregate.count(),
    }));
    if (teamMembershipCount > 0) {
      throw new UserFacingError('You cannot delete your account while you are a member of a team. Contact support for assistance.');
    }
    // This cascades to delete all related data
    requireRow(await tx.orm.public.User.where({ id: userId }).select('id').deleteFirst());
    // `sessions.userId` is generated from the session's `user.id`
    await tx.orm.public.sessions.where({ userId }).deleteAndCount();
  });
}

export async function findBillingAccountByCustomerId({ customerId }: { customerId: string }) {
  const billingAccount = await prisma.orm.public.BillingAccount.where({ customerId }).first();
  return billingAccount;
}

/** Subscription rows (stored upper-cased from Stripe) that mean the customer is still being paid for */
const PAID_SUBSCRIPTION_STATUSES = ['ACTIVE', 'TRIALING'];

/**
 * Points the user's billing account at `customerId`, creating it when there is none, and returns the customer that
 * holds the account afterwards. A caller compares it with `customerId` to learn whether this customer was bound.
 *
 * A user has one billing account (`userId` is unique), so it is looked up by `userId` alone. Looking it up by the
 * (userId, customerId) pair sent a checkout completing on a second customer into a create that hit that constraint,
 * so the user was charged and the webhook retried forever with nothing recorded.
 *
 * The account only moves to another customer when `canRepoint` (that customer's subscription is being paid for) and
 * the current customer has no paid subscription recorded. `subscription.customerId` follows the account
 * (ON UPDATE CASCADE) and the next sync deletes the rows that are not current, so an event from an abandoned customer
 * must not take the account, and two paid customers is a double charge for a human to refund rather than an account
 * that flips between them on every event.
 */
export async function upsertBillingAccount({
  userId,
  customerId,
  canRepoint,
}: {
  userId: string;
  customerId: string;
  canRepoint: boolean;
}): Promise<{ customerId: string }> {
  const billingAccount = await prisma.orm.public.BillingAccount.where({ userId })
    .select('customerId')
    .include('subscriptions', (subscriptions) =>
      subscriptions.where((subscription) => subscription.status.in(PAID_SUBSCRIPTION_STATUSES)).select('subscriptionId'),
    )
    .first();

  if (!billingAccount) {
    try {
      return await prisma.orm.public.BillingAccount.select('customerId').create({ customerId, userId });
    } catch (ex) {
      // A concurrent event for the same user created it first, possibly for an unpaid customer this one may replace.
      // The same error comes from another user's account already holding this customer, which must fail, not retry.
      if (isUniqueConstraintError(ex) && (await prisma.orm.public.BillingAccount.where({ userId }).select('userId').first())) {
        return await upsertBillingAccount({ userId, customerId, canRepoint });
      }
      throw ex;
    }
  }

  if (billingAccount.customerId === customerId) {
    return { customerId };
  }

  if (!canRepoint) {
    logger.warn(
      { userId, customerId, billingAccountCustomerId: billingAccount.customerId },
      '[BILLING]: Not moving the billing account to a customer without a paid subscription',
    );
    return { customerId: billingAccount.customerId };
  }

  if (billingAccount.subscriptions.length > 0) {
    logger.error(
      {
        userId,
        customerId,
        billingAccountCustomerId: billingAccount.customerId,
        billingAccountSubscriptionIds: billingAccount.subscriptions.map(({ subscriptionId }) => subscriptionId),
      },
      '[BILLING]: A user is paying on two Stripe customers, the billing account stays on the first, review for a refund',
    );
    return { customerId: billingAccount.customerId };
  }

  // A legacy overlap requires reconciliation before either side can move on to a new customer.
  await assertStripeCustomerOwner(billingAccount.customerId, { userId });
  // Both conditions are repeated inside the write so a concurrent event that moved the account, or recorded a
  // payment on the current customer, is not overwritten
  const count = await prisma.orm.public.BillingAccount.where({ userId, customerId: billingAccount.customerId })
    .where((account) => account.subscriptions.none((subscription) => subscription.status.in(PAID_SUBSCRIPTION_STATUSES)))
    .updateAndCount({ customerId });
  if (count === 0) {
    const currentAccount = await prisma.orm.public.BillingAccount.where({ userId }).select('customerId').firstOrThrow();
    if (currentAccount.customerId !== billingAccount.customerId) {
      // Only a paid customer can move the account, so losing to a different one means both were paid for
      if (currentAccount.customerId !== customerId) {
        logger.error(
          { userId, customerId, billingAccountCustomerId: currentAccount.customerId },
          '[BILLING]: A user is paying on two Stripe customers, another claimed the billing account first, review for a refund',
        );
      }
      return currentAccount;
    }
    // Still on the same customer, so a payment was recorded on it meanwhile; re-running reports the double charge
    return await upsertBillingAccount({ userId, customerId, canRepoint });
  }
  logger.info(
    { userId, customerId, previousCustomerId: billingAccount.customerId },
    '[BILLING]: Moved the billing account to the customer being paid for',
  );
  return { customerId };
}
