import { assertStripeCustomerOwner, lockStripeCustomer, logger, prisma, StripeCustomerOwnershipError } from '@jetstream/api-config';
import {
  clearLoginConfigurationCacheItem,
  isSsoRequiredForInvitedRole,
  lockTeamLoginConfiguration,
  notifySessionsRevoked,
  resolveSamlIdentifiers,
} from '@jetstream/auth/server';
import {
  LoginConfigurationWithCallbacks,
  LoginConfigurationWithCallbacksSchema,
  OauthProviderType,
  OidcConfigurationRequest,
  SamlConfigurationRequest,
  SessionData,
  SsoProviderType,
  UserProfileSession,
} from '@jetstream/auth/types';
import {
  compactList,
  isUniqueConstraintError,
  requireAffected,
  requireRow,
  TransactionClient,
  upsertOnUniqueIndex,
} from '@jetstream/prisma';
import {
  computeNextCertNotificationDate,
  hasAllowedMfaFactor,
  isSessionAllowedByLoginConfig,
  isSsoRequiredForRole,
} from '@jetstream/shared/utils';
import {
  addMemberFromInvitation,
  assertSeatAvailable,
  findDefaultAccessProfileId,
  isBillableRole,
  isSeatConsumingMember,
  isSeatReservingInvitation,
  summarizeSeatsFromTeam,
  withTeamLock,
} from '@jetstream/team-seats';
import {
  ACCESS_PROFILE_POLICY_VERSION,
  AccessProfilePolicySchema,
  BILLABLE_ROLES,
  canTeamRoleAssignAccessProfile,
  canTeamRoleManageRole,
  DomainVerificationSchema,
  isDomainVerificationExpired,
  isOwnTeamRoleChange,
  isSameOidcClient,
  Maybe,
  TEAM_MEMBER_ROLE_ADMIN,
  TEAM_MEMBER_ROLE_BILLING,
  TEAM_MEMBER_ROLE_MEMBER,
  TEAM_MEMBER_STATUS_ACTIVE,
  TeamAccessProfile,
  TeamAccessProfileRequest,
  TeamAccessProfileSchema,
  TeamAccessProfileUpdateRequest,
  TeamEntitlementSchema,
  TeamInvitationRequest,
  TeamInvitationUpdateRequest,
  TeamInviteUserFacingSchema,
  TeamLoginConfig,
  TeamLoginConfigRequest,
  TeamLoginConfigSchema,
  TeamMember,
  TeamMemberRole,
  TeamMemberSchema,
  TeamMemberStatus,
  TeamMemberUpdateRequest,
  TeamMemberUpdateRequestSchema,
  TeamStatus,
  TeamStatusSchema,
  TeamSubscriptionSchema,
  TeamUserFacing,
  TeamUserFacingSchema,
  TeamVerificationStatusSchema,
} from '@jetstream/types';
import { and, CollectionRowOf } from '@prisma/orm-postgres/orm-client';
import { X509Certificate } from 'crypto';
import { addDays, endOfDay } from 'date-fns';
import { NotAllowedError, NotFoundError, UserFacingError } from '../utils/error-handler';

export const TEAM_INVITE_EXPIRES_DAYS = 14;

/**
 * Invitations the dashboard still lists: those that expired within the last TEAM_INVITE_EXPIRES_DAYS days are
 * shown as expired so an admin can resend them. Relative to now, so it is computed per query.
 */
function isListedInvitation<Expression>(invitation: { expiresAt: { gte: (date: Date) => Expression } }) {
  return invitation.expiresAt.gte(addDays(new Date(), -TEAM_INVITE_EXPIRES_DAYS));
}

// Fragments so that the same selection applies to a query, a write and an include. Built per call, so importing
// this module does not touch the database client.
const INVITE_COLUMNS = ['id', 'email', 'expiresAt', 'accessProfileId', 'lastSentAt', 'role', 'token', 'createdAt', 'updatedAt'] as const;

function inviteSelection() {
  return prisma.orm.public.TeamMemberInvitation.fragment((invitations) =>
    invitations.select(...INVITE_COLUMNS).include('team', (team) => team.select('name')),
  );
}

function teamMemberSelection() {
  return prisma.orm.public.TeamMember.fragment((members) =>
    members.select('teamId', 'accessProfileId', 'role', 'status', 'createdAt', 'updatedAt', 'userId').include('user', (user) =>
      user
        .select('id', 'email', 'name', 'lastLoggedIn', 'emailVerified', 'passwordUpdatedAt', 'hasPasswordSet')
        .include('identities', (identities) =>
          identities
            .select('email', 'username', 'provider', 'isPrimary', 'type')
            .include('samlConfiguration', (samlConfiguration) => samlConfiguration.select('name'))
            .include('oidcConfiguration', (oidcConfiguration) => oidcConfiguration.select('name')),
        )
        .include('authFactors', (authFactors) => authFactors.select('enabled', 'type')),
    ),
  );
}

/**
 * The invitation count is relative to now: it covers the same window as the invitation list, so the counts an
 * admin sees match the invitations they can find and cancel. Older invitations still reference the profile and
 * are moved along with the rest when it is deleted.
 */
function accessProfileSelection() {
  return prisma.orm.public.TeamAccessProfile.fragment((accessProfiles) =>
    accessProfiles
      .select('id', 'name', 'description', 'policy', 'isDefault', 'version', 'createdAt', 'updatedAt')
      .include('members', (members) => members.count())
      .include('invitations', (invitations) => invitations.where(isListedInvitation).count()),
  );
}

type AccessProfileWithCounts = CollectionRowOf<ReturnType<ReturnType<typeof accessProfileSelection>>>;

function toTeamAccessProfile({ members, invitations, ...accessProfile }: AccessProfileWithCounts): TeamAccessProfile {
  return TeamAccessProfileSchema.parse({ ...accessProfile, memberCount: members, invitationCount: invitations });
}

/**
 * Full team graph behind the user-facing payload. The invitation list is relative to now: invitations that
 * expired within the last TEAM_INVITE_EXPIRES_DAYS days are still listed (the UI shows them as expired so an
 * admin can resend them), matching the window getTeamInvitations uses.
 */
function teamWithRelatedSelection() {
  return prisma.orm.public.Team.fragment((teams) =>
    teams
      .select('id', 'name', 'status', 'billingStatus', 'createdAt', 'updatedAt')
      .include('sharedOrgs', (sharedOrgs) =>
        sharedOrgs.select('uniqueId', 'displayName', 'instanceUrl', 'organizationId', 'userId', 'username', 'jetstreamUserId2'),
      )
      .include('billingAccount', (billingAccount) =>
        billingAccount.select(
          'customerId',
          'manualBilling',
          'licenseCountLimit',
          'includedSeats',
          'pendingSeatQuantity',
          'pendingSeatEffectiveAt',
        ),
      )
      .include('members', (members) => members.with(teamMemberSelection()).orderBy((member) => member.user.name.asc()))
      .include('invitations', (invitations) => invitations.with(inviteSelection()).where(isListedInvitation))
      .include('accessProfiles', (accessProfiles) =>
        accessProfiles.with(accessProfileSelection()).orderBy((accessProfile) => accessProfile.name.asc()),
      )
      .include('loginConfig', (loginConfig) =>
        loginConfig.select(
          'allowedMfaMethods',
          'allowedProviders',
          'allowIdentityLinking',
          'autoAddToTeam',
          'domains',
          'requireMfa',
          'ssoProvider',
          'ssoEnabled',
          'ssoRequireMfa',
          'ssoJitProvisioningEnabled',
        ),
      )
      .include('subscriptions', (subscriptions) => subscriptions.select('status')),
  );
}

type TeamWithRelated = CollectionRowOf<ReturnType<ReturnType<typeof teamWithRelatedSelection>>>;

/** A `varchar` column with a length is typed as a branded string */
type PlainListItem<Item> = Item extends { __varcharLength: number } ? string : Item;

type CompactedLists<Row, Key extends keyof Row> = Omit<Row, Key> & {
  [Field in Key]: PlainListItem<NonNullable<NonNullable<Row[Field]> extends readonly (infer Item)[] ? Item : never>>[];
};

/** List columns are typed as nullable (as are their elements), while callers of these functions expect plain arrays */
function compactListColumns<Row extends object, Key extends keyof Row>(row: Row, ...keys: Key[]) {
  const compacted = { ...row };
  keys.forEach((key) => (compacted[key] = compactList(row[key] as unknown[] | null) as Row[Key]));
  return compacted as CompactedLists<Row, Key>;
}

function sortTeamMembers(members: TeamMember[], runningUserId: string) {
  members.sort((a, b) => {
    if (a.userId === runningUserId) return -1; // Move current user to the top
    if (b.userId === runningUserId) return 1; // Move current user to the top
    return a.user.name.localeCompare(b.user.name);
  });
}

/**
 * Builds the API payload from the loaded team graph. `seats` is derived here so every surface shares
 * one seat definition instead of recomputing it from members and invitations.
 */
function toTeamUserFacing(team: TeamWithRelated, runningUserId?: string): TeamUserFacing {
  const userFacingTeam = TeamUserFacingSchema.parse({
    ...team,
    loginConfig: team.loginConfig && compactListColumns(team.loginConfig, 'allowedMfaMethods', 'allowedProviders', 'domains'),
    accessProfiles: team.accessProfiles.map(toTeamAccessProfile),
    seats: summarizeSeatsFromTeam(team),
  });
  if (runningUserId) {
    sortTeamMembers(userFacingTeam.members, runningUserId);
  }
  return userFacingTeam;
}

export const findById = async ({ teamId, runningUserId }: { teamId: string; runningUserId?: string }) => {
  return await prisma.orm.public.Team.with(teamWithRelatedSelection())
    .where({ id: teamId })
    .firstOrThrow()
    .then((team) => toTeamUserFacing(team, runningUserId));
};

export const findByUserId = async ({ userId }: { userId: string }) => {
  return await prisma.orm.public.Team.with(teamWithRelatedSelection())
    .where((team) =>
      team.members.some((member) => and(member.userId.eq(userId), member.role.in([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING]))),
    )
    .firstOrThrow()
    .then((team) => toTeamUserFacing(team, userId));
};

/**
 * Checks if a user has any of the specified roles within the specified team.
 * This can be used for permission checks
 */
export const doesUserHaveSpecifiedRoles = async ({
  teamId,
  userId,
  roles,
}: {
  teamId: string;
  userId: string;
  roles: TeamMemberRole[];
}) => {
  const { total } = await prisma.orm.public.TeamMember.where({ teamId, userId })
    .where((member) => member.role.in(roles))
    .aggregate((aggregate) => ({ total: aggregate.count() }));
  return total > 0;
};

/** Current role and status of a member, used to describe what a blocked membership change was attempting. */
export const findMemberRoleAndStatus = async ({ teamId, userId }: { teamId: string; userId: string }) => {
  return prisma.orm.public.TeamMember.where({ teamId, userId }).select('role', 'status').first();
};

/**
 * Only use for internal use-cases, do not expose to users.
 */
export const findByUserIdWithTeamMember_UNSAFE = async ({ userId }: { userId: string }) => {
  return await prisma.orm.public.Team.select('id', 'name', 'status')
    .include('billingAccount', (billingAccount) => billingAccount.select('customerId', 'manualBilling'))
    .include('members', (members) => members.select('userId', 'role', 'status').where({ userId }))
    .where((team) => team.members.some({ userId }))
    .first();
};

export const checkTeamRole = async ({ teamId, userId, roles }: { teamId: string; userId: string; roles: TeamMemberRole[] }) => {
  return prisma.orm.public.TeamMember.where({ teamId, userId, status: TEAM_MEMBER_STATUS_ACTIVE })
    .where((member) => member.role.in(roles))
    .where((member) => member.team.some({ status: TeamStatusSchema.enum.ACTIVE }))
    .aggregate((aggregate) => ({ total: aggregate.count() }))
    .then(({ total }) => total > 0);
};

export const findActiveTeamMembershipForRoles = async ({
  teamId,
  userId,
  roles,
}: {
  teamId: string;
  userId: string;
  roles: TeamMemberRole[];
}) => {
  return prisma.orm.public.TeamMember.where({ teamId, userId, status: TEAM_MEMBER_STATUS_ACTIVE })
    .where((member) => member.role.in(roles))
    .where((member) => member.team.some({ status: TeamStatusSchema.enum.ACTIVE }))
    .select('teamId', 'role', 'status')
    .first();
};

/**
 * Lightweight lookup of the caller's active team membership (a user has at most one team).
 * Use this when a caller only needs the current role/teamId for authorization — it avoids
 * pulling the full team + subscriptions + billingAccount graph that findByUserIdWithSubscriptions
 * returns, which is wasted work when the caller is a MEMBER and the controller short-circuits.
 */
export const findActiveTeamMembershipByUserId = async ({ userId }: { userId: string }) => {
  return prisma.orm.public.TeamMember.where({ userId, status: TEAM_MEMBER_STATUS_ACTIVE })
    .where((member) => member.team.some({ status: TeamStatusSchema.enum.ACTIVE }))
    .select('teamId', 'role', 'status')
    .first();
};

export const findEntitlements = async ({ teamId }: { teamId: string }) => {
  return prisma.orm.public.TeamEntitlement.where({ teamId })
    .first()
    .then((entitlements) => TeamEntitlementSchema.parse(entitlements || {}));
};

export const findSubscriptions = async ({ teamId }: { teamId: string }) => {
  return prisma.orm.public.TeamSubscription.where({ teamId })
    .all()
    .then((records) => TeamSubscriptionSchema.array().parse(records));
};

export const findByUserIdWithSubscriptions = async ({ userId }: { userId: string }) => {
  return prisma.orm.public.Team.select('id', 'status', 'name', 'billingStatus')
    .include('billingAccount', (billingAccount) => billingAccount.select('customerId', 'manualBilling'))
    .include('subscriptions', (subscriptions) =>
      subscriptions.where({ status: 'ACTIVE' }).select('id', 'customerId', 'productId', 'subscriptionId', 'priceId', 'status'),
    )
    .include('members', (members) => members.select('role', 'status', 'userId').where({ userId }))
    .where((team) => team.members.some({ userId }))
    .first();
};

export const createTeam = async ({
  name,
  userId,
  status = 'ACTIVE',
  loginConfiguration,
}: {
  name: string;
  userId: string;
  status?: TeamStatus;
  loginConfiguration: TeamLoginConfig;
}): Promise<TeamUserFacing> => {
  // ensure user is not part of another team
  const existingTeam = await prisma.orm.public.TeamMember.where({ userId })
    .where((member) => member.team.some((memberTeam) => memberTeam.members.some({ userId })))
    .select('userId')
    .first();

  if (existingTeam) {
    throw new Error(`User with ID ${userId} is already a member of another team.`);
  }

  const team = await prisma.orm.public.Team.with(teamWithRelatedSelection())
    .create({
      name,
      status,
      createdById: userId,
      updatedById: userId,
      members: (members) =>
        members.create([
          {
            userId,
            role: TEAM_MEMBER_ROLE_ADMIN,
            status: TEAM_MEMBER_STATUS_ACTIVE,
            createdById: userId,
            updatedById: userId,
          },
        ]),
      loginConfig: (loginConfig) => loginConfig.create({ ...loginConfiguration, createdById: userId, updatedById: userId }),
      entitlements: (entitlements) =>
        entitlements.create({
          chromeExtension: false,
          googleDrive: false,
          desktop: false,
          recordSync: false,
          salesforceCanvas: false,
        }),
    })
    .then((team) => toTeamUserFacing(team));

  return team;
};

export const upsertTeamWithBillingAccount = async ({
  userId,
  billingAccountCustomerId,
  name,
  status,
  manualBilling,
  rebindCustomerForTeamId,
}: {
  userId: string;
  billingAccountCustomerId: string;
  /**
   * Defaults to email address if not specified
   */
  name?: string;
  /**
   * Desired status. A new team defaults to ACTIVE; an existing team keeps its status unless one is given, because a
   * completed checkout can be processed again at any time and must not reactivate a deactivated team.
   */
  status?: TeamStatus;
  /**
   * Enable manual billing, this means that adding users will not interact with Stripe
   */
  manualBilling?: boolean;
  /**
   * The team a completed checkout was opened for. Only then may an existing team's billing account move to
   * `billingAccountCustomerId`: checkout for a team whose Stripe customer was deleted runs against a fresh
   * customer, and a billing account left on the deleted id would keep every later sync reporting
   * CUSTOMER_IS_DELETED and the team past due for good.
   */
  rebindCustomerForTeamId?: string;
}): Promise<{ id: string; customerId: string | null }> => {
  return prisma.transaction(async (tx) => {
    await lockStripeCustomer(tx, billingAccountCustomerId);
    // ensure user is not part of another team
    const user = await tx.orm.public.User.where({ id: userId }).select('email').firstOrThrow();
    const existingTeam = await tx.orm.public.TeamMember.where({ userId })
      .where((member) => member.team.some((memberTeam) => memberTeam.members.some({ userId })))
      .select('userId', 'teamId')
      .include('team', (team) =>
        team.select('createdById').include('billingAccount', (billingAccount) => billingAccount.select('customerId')),
      )
      .first();
    // The team is a required relation
    const existingTeamDetails = existingTeam && requireRow(existingTeam.team);

    const claim = await tx.orm.public.StripeCustomerOwner.first({ customerId: billingAccountCustomerId });
    const buyerOwnsPersonalAccount = claim?.userId === userId && !claim.teamId;
    // A self-serve team's original checkout can replay without a team ID. Membership alone
    // does not authorize a stale personal checkout against a team provisioned by someone else.
    const checkoutOwnsTeam =
      claim?.teamId &&
      !claim.userId &&
      claim.teamId === existingTeam?.teamId &&
      (rebindCustomerForTeamId === claim.teamId || existingTeamDetails?.createdById === userId);
    if (claim && !buyerOwnsPersonalAccount && !checkoutOwnsTeam) {
      throw new StripeCustomerOwnershipError();
    }

    if (existingTeam) {
      const currentCustomerId = existingTeamDetails?.billingAccount?.customerId ?? null;
      // Any other customer stays off the team: e.g. a Team checkout the buyer opened before accepting an
      // invitation to this team would otherwise take over the team's billing and rewrite its seat cap.
      // A team without billing yet takes only a checkout opened for it, or one its creator replays.
      const canBindCustomer = currentCustomerId
        ? currentCustomerId === billingAccountCustomerId || rebindCustomerForTeamId === existingTeam.teamId
        : rebindCustomerForTeamId === existingTeam.teamId || existingTeamDetails?.createdById === userId;
      if (!canBindCustomer) {
        logger.error(
          { userId, teamId: existingTeam.teamId, teamCustomerId: currentCustomerId, customerId: billingAccountCustomerId },
          "[TEAM]: A Team plan was purchased on a customer other than the team's billing customer, review for a refund",
        );
        // Leave the team untouched, status included; the caller sees from `customerId` that this customer is not bound
        return { id: existingTeam.teamId, customerId: currentCustomerId };
      }
      if (currentCustomerId && currentCustomerId !== billingAccountCustomerId) {
        await assertStripeCustomerOwner(currentCustomerId, { teamId: existingTeam.teamId }, { db: tx });
      }
    }

    // Move the buyer's local subscription mirror in the same transaction as the binding.
    // A rollback keeps the original personal account, including its subscriptions.
    const personalSubscriptions = buyerOwnsPersonalAccount
      ? await tx.orm.public.Subscription.where({ userId, customerId: billingAccountCustomerId })
          .select('customerId', 'productId', 'subscriptionId', 'priceId', 'status')
          .all()
      : [];
    if (buyerOwnsPersonalAccount) {
      requireAffected(await tx.orm.public.BillingAccount.where({ userId, customerId: billingAccountCustomerId }).deleteAndCount());
      await tx.orm.public.Entitlement.where({ userId }).deleteAndCount();
    }

    let teamId: string;
    if (existingTeam) {
      teamId = existingTeam.teamId;
      requireRow(await tx.orm.public.Team.where({ id: teamId }).select('id').updateFirst({ status, updatedById: userId }));
      if (existingTeamDetails?.billingAccount) {
        requireAffected(
          await tx.orm.public.TeamBillingAccount.where({ teamId }).updateAndCount({ customerId: billingAccountCustomerId, manualBilling }),
        );
      } else {
        await tx.orm.public.TeamBillingAccount.create({ teamId, customerId: billingAccountCustomerId, manualBilling });
      }
    } else {
      const createdTeam = await tx.orm.public.Team.select('id').create({
        name: name || user.email,
        status: status ?? TeamStatusSchema.enum.ACTIVE,
        createdById: userId,
        updatedById: userId,
        members: (members) =>
          members.create([
            {
              userId,
              role: TEAM_MEMBER_ROLE_ADMIN,
              status: TEAM_MEMBER_STATUS_ACTIVE,
              createdById: userId,
              updatedById: userId,
            },
          ]),
        entitlements: (entitlements) => entitlements.create({}),
        loginConfig: (loginConfig) => loginConfig.create({ createdById: userId, updatedById: userId }),
        billingAccount: (billingAccount) => billingAccount.create({ customerId: billingAccountCustomerId, manualBilling }),
      });
      teamId = createdTeam.id;
    }
    if (personalSubscriptions.length) {
      await tx.orm.public.TeamSubscription.createAndCount(personalSubscriptions.map((item) => ({ ...item, teamId })));
    }
    return { id: teamId, customerId: billingAccountCustomerId };
  });
};

/** The roles that may manage members, invitations and billing. */
export const TEAM_MANAGER_ROLES: readonly TeamMemberRole[] = [TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING];

// Middleware may have authorized the request before another administrator changed
// this membership. Read the actor after acquiring the same lock as membership writers.
async function requireTeamRole(
  tx: TransactionClient,
  teamId: string,
  runningUserId: string,
  allowedRoles: readonly TeamMemberRole[],
): Promise<TeamMemberRole> {
  const actor = await tx.orm.public.TeamMember.where({ teamId, userId: runningUserId, status: TEAM_MEMBER_STATUS_ACTIVE })
    .where((member) => member.team.some({ status: TeamStatusSchema.enum.ACTIVE }))
    .select('role')
    .first();
  const role = actor?.role as TeamMemberRole | undefined;
  if (!role || !allowedRoles.includes(role)) {
    throw new NotAllowedError('Forbidden');
  }
  return role;
}

/** Takes the team row lock, then re-reads the actor's role under it. Every team write that only needs a role check starts here. */
export function withTeamRoleLock<T>(
  teamId: string,
  runningUserId: string,
  allowedRoles: readonly TeamMemberRole[],
  operation: (tx: TransactionClient, actorRole: TeamMemberRole) => Promise<T>,
) {
  return withTeamLock(teamId, async (tx) => {
    const actorRole = await requireTeamRole(tx, teamId, runningUserId, allowedRoles);
    return operation(tx, actorRole);
  });
}

function withTeamAdminLock<T>(teamId: string, runningUserId: string, operation: (tx: TransactionClient) => Promise<T>) {
  return withTeamRoleLock(teamId, runningUserId, [TEAM_MEMBER_ROLE_ADMIN], operation);
}

async function withLoginConfigurationLock<T>(teamId: string, userId: string, operation: (tx: TransactionClient) => Promise<T>) {
  const result = await withTeamAdminLock(teamId, userId, async (tx) => {
    await lockTeamLoginConfiguration(tx, teamId);
    return operation(tx);
  });
  clearLoginConfigurationCacheItem(teamId);
  return result;
}

export const updateTeam = async ({
  teamId,
  runningUserId,
  payload,
}: {
  teamId: string;
  runningUserId: string;
  payload: { name: string };
}) => {
  return withTeamRoleLock(teamId, runningUserId, TEAM_MANAGER_ROLES, async (tx) => {
    const team = requireRow(
      await tx.orm.public.Team.with(teamWithRelatedSelection())
        .where({ id: teamId })
        .updateFirst({ name: payload.name, updatedById: runningUserId }),
    );
    return toTeamUserFacing(team, runningUserId);
  });
};

type SsoProviderState = { ssoProvider: string; samlConfiguration: unknown; oidcConfiguration: unknown };

/** Why the selected SSO provider cannot be used, or null when it has a configuration to log in with. */
function getSsoProviderProblem({ ssoProvider, samlConfiguration, oidcConfiguration }: SsoProviderState): string | null {
  if (ssoProvider === 'NONE') {
    return 'Cannot enable SSO without first configuring an SSO provider (SAML or OIDC)';
  }
  if (ssoProvider === 'SAML' && !samlConfiguration) {
    return 'Cannot enable SSO: SAML is selected as the provider but no SAML configuration exists';
  }
  if (ssoProvider === 'OIDC' && !oidcConfiguration) {
    return 'Cannot enable SSO: OIDC is selected as the provider but no OIDC configuration exists';
  }
  return null;
}

export const updateLoginConfiguration = async ({
  teamId,
  runningUserId,
  loginConfiguration,
}: {
  teamId: string;
  runningUserId: string;
  loginConfiguration: TeamLoginConfigRequest;
}) => {
  const { loginConfigId, previousLoginConfig } = await withLoginConfigurationLock(teamId, runningUserId, async (tx) => {
    // Capture previous config values for audit log diff
    const previousLoginConfigRecord = await tx.orm.public.LoginConfiguration.where({ teamId })
      .select(
        'requireMfa',
        'allowIdentityLinking',
        'autoAddToTeam',
        'allowedMfaMethods',
        'allowedProviders',
        'ssoRequireMfa',
        'ssoEnabled',
        'ssoProvider',
      )
      .include('samlConfiguration', (samlConfiguration) => samlConfiguration.select('id'))
      .include('oidcConfiguration', (oidcConfiguration) => oidcConfiguration.select('id'))
      .first();
    const previousLoginConfig =
      previousLoginConfigRecord && compactListColumns(previousLoginConfigRecord, 'allowedMfaMethods', 'allowedProviders');

    // SSO counts as a login provider, so an empty provider list is only valid when SSO is active
    if (loginConfiguration.allowedProviders.length === 0) {
      const ssoIsActive = !!previousLoginConfig?.ssoEnabled && !getSsoProviderProblem(previousLoginConfig);
      if (!ssoIsActive) {
        throw new UserFacingError('At least one login provider must be selected when SSO is not enabled.');
      }
    }

    const data = {
      allowedMfaMethods: loginConfiguration.allowedMfaMethods,
      allowedProviders: loginConfiguration.allowedProviders,
      allowIdentityLinking: loginConfiguration.allowIdentityLinking,
      requireMfa: loginConfiguration.requireMfa,
      ssoRequireMfa: loginConfiguration.ssoRequireMfa,
      updatedById: runningUserId,
    };
    const { id: loginConfigId } = await upsertOnUniqueIndex({
      insert: () =>
        tx.orm.public.LoginConfiguration.select('id').createAll([{ ...data, teamId, createdById: runningUserId }], {
          onConflict: 'skip',
          conflictOn: ['teamId'],
        }),
      update: () => tx.orm.public.LoginConfiguration.where({ teamId }).select('id').updateFirst(data),
    });
    return { loginConfigId, previousLoginConfig };
  });

  const updatedTeam = await findById({ teamId, runningUserId });
  return { team: updatedTeam, loginConfigId, previousLoginConfig };
};

export async function revokeSessionThatViolateLoginConfiguration({
  teamId,
  userIds: onlyUserIds,
  skipUserIds,
  exceptSessionId,
}: {
  teamId: string;
  /** Limits the check to these members, otherwise every member of the team is checked */
  userIds?: string[];
  skipUserIds?: string[];
  /** Browser session to leave signed in. The user's other sessions and device tokens are still checked */
  exceptSessionId?: string;
}): Promise<number> {
  const team = await prisma.orm.public.Team.where({ id: teamId })
    .select('id')
    .include('loginConfig', (loginConfig) =>
      loginConfig.select(
        'allowedMfaMethods',
        'allowedProviders',
        'requireMfa',
        'ssoRequireMfa',
        'ssoEnabled',
        'ssoProvider',
        'ssoBypassEnabled',
        'ssoBypassEnabledRoles',
      ),
    )
    .include('members', (members) =>
      members
        .select('userId', 'role')
        .include('user', (user) => user.select('id').include('authFactors', (authFactors) => authFactors.select('type', 'enabled')))
        .with((query) => onlyUserIds && query.where((member) => member.userId.in(onlyUserIds)))
        .with((query) => (skipUserIds?.length ? query.where((member) => member.userId.notIn(skipUserIds)) : undefined)),
    )
    .firstOrThrow();

  if (!team.loginConfig) {
    return 0;
  }

  const loginConfig = compactListColumns(team.loginConfig, 'allowedMfaMethods', 'allowedProviders', 'ssoBypassEnabledRoles');
  const { members } = team;

  const userIds = members.map(({ userId }) => userId);
  if (userIds.length === 0) {
    return 0;
  }

  const [sessions, externalTokens] = await Promise.all([
    prisma.orm.public.sessions
      .where((session) => session.userId.in(userIds))
      .all()
      .then((rows) =>
        rows.map((session) => ({
          ...session,
          sess: session.sess as unknown as SessionData,
        })),
      ),
    prisma.orm.public.WebExtensionToken.where((token) => token.userId.in(userIds))
      .select('id', 'userId', 'tokenHash', 'provider', 'emailMfaVerified')
      .all(),
  ]);

  const membersByUserId = new Map(
    members.map((member) => [
      member.userId,
      { role: member.role, hasAllowedFactor: hasAllowedMfaFactor(loginConfig, requireRow(member.user).authFactors) },
    ]),
  );
  const violatesPolicy = (userId: string | null, session: { provider?: unknown; emailMfaVerified?: boolean }) => {
    const member = userId ? membersByUserId.get(userId) : undefined;
    return (
      !member ||
      !isSessionAllowedByLoginConfig(loginConfig, {
        ...member,
        provider: session.provider,
        emailMfaVerified: session.emailMfaVerified,
      })
    );
  };

  const sessionsToRevoke = new Set<string>();
  sessions.forEach((session) => {
    if (session.sid !== exceptSessionId && violatesPolicy(session.userId, session.sess)) {
      sessionsToRevoke.add(session.sid);
    }
  });

  const tokensToRevoke = externalTokens.filter((token) => violatesPolicy(token.userId, token));

  if (sessionsToRevoke.size > 0) {
    logger.info(`Revoking ${sessionsToRevoke.size} sessions for team ${teamId} that violate login configuration`);
    await prisma.orm.public.sessions.where((session) => session.sid.in(Array.from(sessionsToRevoke))).deleteAndCount();
    sessionsToRevoke.forEach((sessionId) => notifySessionsRevoked({ type: 'session', sessionId }));
  }

  let revokedTokenCount = 0;
  if (tokensToRevoke.length > 0) {
    // A concurrent sign-in upserts a new token under the same id. Match the version we evaluated
    // and notify only devices returned by the conditional delete.
    const candidates = JSON.stringify(tokensToRevoke.map(({ id, tokenHash }) => ({ id, hash: tokenHash })));
    const deleted = await prisma.query(
      prisma.raw.sql`
        DELETE FROM "web_extension_token" AS token
        USING jsonb_to_recordset(${candidates}::jsonb) AS candidate(id uuid, hash text)
        WHERE token.id = candidate.id AND token."tokenHash" = candidate.hash
        RETURNING token."userId", token."deviceId"
      `
        .returnsRow({ userId: 'pg/uuid@1', deviceId: 'pg/text@1' })
        .build(),
    );
    revokedTokenCount = deleted.length;
    logger.info(`Revoked ${revokedTokenCount} external tokens for team ${teamId} that violate login configuration`);
    deleted.forEach(({ userId, deviceId }) => notifySessionsRevoked({ type: 'device', userId, deviceId }));
  }

  if (loginConfig.requireMfa || (loginConfig.ssoEnabled && loginConfig.ssoRequireMfa)) {
    const userIdsMissingMfa = userIds.filter((id) => !membersByUserId.get(id)?.hasAllowedFactor);
    if (userIdsMissingMfa.length > 0) {
      await prisma.orm.public.RememberedDevice.where((device) => device.userId.in(userIdsMissingMfa)).deleteAndCount();
    }
  }

  return sessionsToRevoke.size + revokedTokenCount;
}

/**
 * Enforce the invariant that a team always retains at least one active ADMIN.
 *
 * Throws `NotAllowedError` when a member update would strip the last active admin of active-admin
 * status, leaving the team with zero active admins. `nextRole`/`nextStatus` are the values the
 * update will set; whichever is omitted is left unchanged (e.g. a role-only update keeps the
 * current status).
 *
 * The target's CURRENT state is read inside this transaction (not from a snapshot taken before the
 * transaction opened) so the decision is consistent with the OTHER-admins count — closing a TOCTOU
 * where a concurrent status change between a pre-read and the transaction could be missed. Must run
 * while holding the team row lock (`withTeamLock`) so two concurrent "deactivate a different
 * admin" requests are serialized instead of each observing one remaining admin and both proceeding.
 */
async function assertTeamRetainsActiveAdmin(
  tx: TransactionClient,
  { teamId, userId, nextRole, nextStatus }: { teamId: string; userId: string; nextRole?: Maybe<string>; nextStatus?: Maybe<string> },
): Promise<void> {
  const current = await tx.orm.public.TeamMember.where({ teamId, userId }).select('role', 'status').first();
  if (!current) {
    return; // member not found — the update itself will surface the error
  }

  const isCurrentlyActiveAdmin = current.role === TEAM_MEMBER_ROLE_ADMIN && current.status === TEAM_MEMBER_STATUS_ACTIVE;
  const effectiveRole = nextRole ?? current.role;
  const effectiveStatus = nextStatus ?? current.status;
  const willBeActiveAdmin = effectiveRole === TEAM_MEMBER_ROLE_ADMIN && effectiveStatus === TEAM_MEMBER_STATUS_ACTIVE;

  // Only a transition OUT of active-admin can remove the team's last admin. Demoting/deactivating a
  // member who is not currently an active admin cannot reduce the active-admin count.
  if (!isCurrentlyActiveAdmin || willBeActiveAdmin) {
    return;
  }

  const { total: otherActiveAdmins } = await tx.orm.public.TeamMember.where({
    teamId,
    role: TEAM_MEMBER_ROLE_ADMIN,
    status: TEAM_MEMBER_STATUS_ACTIVE,
  })
    .where((member) => member.userId.neq(userId))
    .aggregate((aggregate) => ({ total: aggregate.count() }));
  if (otherActiveAdmins === 0) {
    throw new NotAllowedError('A team must have at least one active administrator');
  }
}

/**
 * The authoritative permission check for a member or invitation write, made under the team row lock next
 * to the write it authorizes. Re-reads the actor's own role (the controller's copy came from the session
 * and is not serialized with membership writes), then checks that this role may manage the target's
 * current role, may assign the requested role, and may assign an access profile if the request carries one.
 */
async function authorizeTeamChange(
  tx: TransactionClient,
  teamId: string,
  runningUserId: string,
  targetRole: string,
  request: { role?: Maybe<string>; accessProfileId?: string | null } = {},
) {
  const role = await requireTeamRole(tx, teamId, runningUserId, TEAM_MANAGER_ROLES);
  if (
    !canTeamRoleManageRole(role, targetRole) ||
    (request.role && !canTeamRoleManageRole(role, request.role)) ||
    !canTeamRoleAssignAccessProfile(role, request.accessProfileId)
  ) {
    throw new NotAllowedError('Forbidden');
  }
}

export async function updateTeamMemberRole({
  teamId,
  userId,
  runningUserId,
  data,
}: {
  teamId: string;
  userId: string;
  runningUserId: string;
  data: TeamMemberUpdateRequest;
}): Promise<{
  teamMember: TeamMember;
  previousMember: { role: string; accessProfileId: string | null; email: string };
}> {
  // The team row lock serializes every membership write for the team, so the seat count and the
  // last-admin guard both observe a consistent state. The member is read under the lock so a status
  // change committed just before cannot let a seat be taken unchecked. This function only changes
  // role; status is left unchanged (nextStatus omitted), so the guard derives the effective status
  // from its own read.
  const { updatedTeamMember, previousMember } = await withTeamLock(teamId, async (tx) => {
    const current = await tx.orm.public.TeamMember.where({ teamId, userId })
      .select('role', 'status', 'accessProfileId')
      .include('user', (user) => user.select('email'))
      .firstOrThrow();
    await authorizeTeamChange(tx, teamId, runningUserId, current.role, data);
    if (isOwnTeamRoleChange({ actorUserId: runningUserId, targetUserId: userId, currentRole: current.role, requestedRole: data.role })) {
      throw new NotAllowedError('You cannot change your own role');
    }
    // Only a member who is not already using a seat needs one (e.g. BILLING → MEMBER). MEMBER → ADMIN
    // and access-profile-only updates are seat-neutral and never hit the check.
    const nextRole = data.role ?? current.role;
    const needsSeat = isSeatConsumingMember({ role: nextRole, status: current.status }) && !isSeatConsumingMember(current);
    if (needsSeat) {
      await assertSeatAvailable(tx, { teamId, kind: 'ADD', role: nextRole });
    }
    await assertTeamRetainsActiveAdmin(tx, { teamId, userId, nextRole: data.role });
    if (data.accessProfileId) {
      await assertAccessProfileBelongsToTeam(tx, { teamId, accessProfileId: data.accessProfileId });
    }
    const updated = requireRow(
      await tx.orm.public.TeamMember.with(teamMemberSelection())
        .where({ teamId, userId })
        .updateFirst({ ...TeamMemberUpdateRequestSchema.parse(data), updatedById: runningUserId }),
    );
    // From the locked read, so the audit log describes what this write actually replaced
    return {
      updatedTeamMember: updated,
      previousMember: { role: current.role, accessProfileId: current.accessProfileId, email: requireRow(current.user).email },
    };
  });

  return { teamMember: TeamMemberSchema.parse(updatedTeamMember), previousMember };
}

/**
 * This function requires a status update and optionally a role update
 * These are combined because a user may want to re-activate a user and change their role at the same time (e.g. set to billing role)
 * This helps avoid taking a seat the admin did not intend to use
 */
export async function updateTeamMemberStatusAndRole({
  teamId,
  userId,
  runningUserId,
  status,
  role,
}: {
  teamId: string;
  userId: string;
  runningUserId: string;
  status: TeamMemberStatus;
  role?: Maybe<TeamMemberRole>;
}): Promise<{
  teamMember: TeamMember;
  previousMember: { role: string; status: string; email: string };
}> {
  return withTeamLock(teamId, async (tx) => {
    const current = await tx.orm.public.TeamMember.with(teamMemberSelection()).where({ teamId, userId }).firstOrThrow();
    await authorizeTeamChange(tx, teamId, runningUserId, current.role, { role });
    if (isOwnTeamRoleChange({ actorUserId: runningUserId, targetUserId: userId, currentRole: current.role, requestedRole: role })) {
      throw new NotAllowedError('You cannot change your own role');
    }
    const previousMember = { role: current.role, status: current.status, email: requireRow(current.user).email };
    const nextRole = role ?? (current.role as TeamMemberRole);
    if (current.status === status && nextRole === current.role) {
      return { teamMember: TeamMemberSchema.parse(current), previousMember };
    }
    // Reactivating into a billable role takes a seat; deactivation and moves into BILLING never do, and
    // a member who already holds a seat keeps it (e.g. ACTIVE MEMBER → ACTIVE ADMIN).
    const needsSeat = isSeatConsumingMember({ role: nextRole, status }) && !isSeatConsumingMember(current);
    if (needsSeat) {
      await assertSeatAvailable(tx, { teamId, kind: 'ADD', role: nextRole });
    }
    // Both role and status are set explicitly here, so the guard's effective end-state is fully
    // determined by the request (no dependency on the member's pre-transaction state).
    await assertTeamRetainsActiveAdmin(tx, { teamId, userId, nextRole, nextStatus: status });
    const updated = requireRow(
      await tx.orm.public.TeamMember.with(teamMemberSelection())
        .where({ teamId, userId })
        .updateFirst({ status, role: nextRole, updatedById: runningUserId }),
    );
    return { teamMember: TeamMemberSchema.parse(updated), previousMember };
  });
}

async function assertAccessProfileBelongsToTeam(
  tx: TransactionClient,
  { teamId, accessProfileId }: { teamId: string; accessProfileId: string },
): Promise<void> {
  const accessProfile = await tx.orm.public.TeamAccessProfile.where({ id: accessProfileId, teamId }).select('id').first();
  if (!accessProfile) {
    throw new NotFoundError('The selected access profile does not exist. Refresh and try again.');
  }
}

function toAccessProfileData({ name, description, isDefault, policy }: TeamAccessProfileRequest) {
  return {
    name,
    description,
    isDefault,
    policy: AccessProfilePolicySchema.parse({ v: ACCESS_PROFILE_POLICY_VERSION, ...policy }),
  };
}

export async function createAccessProfile({
  teamId,
  runningUserId,
  request,
}: {
  teamId: string;
  runningUserId: string;
  request: TeamAccessProfileRequest;
}): Promise<TeamAccessProfile> {
  try {
    // The team lock serializes default changes so two admins saving a default at once cannot leave two defaults
    return await withTeamAdminLock(teamId, runningUserId, async (tx) => {
      if (request.isDefault) {
        // The version changes too, so an editor still open on the previous default cannot make it the default again
        await tx.orm.public.TeamAccessProfile.where({ teamId, isDefault: true }).updateAndCount(({ version }, { fns }) => ({
          isDefault: false,
          version: fns.raw`${version} + 1`.returns('pg/int4@1'),
        }));
      }
      const accessProfile = await tx.orm.public.TeamAccessProfile.with(accessProfileSelection()).create({
        ...toAccessProfileData(request),
        teamId,
        createdById: runningUserId,
        updatedById: runningUserId,
      });
      return toTeamAccessProfile(accessProfile);
    });
  } catch (ex) {
    if (isUniqueConstraintError(ex)) {
      throw new UserFacingError(`An access profile named "${request.name}" already exists.`);
    }
    throw ex;
  }
}

export async function updateAccessProfile({
  teamId,
  id,
  runningUserId,
  request,
}: {
  teamId: string;
  id: string;
  runningUserId: string;
  request: TeamAccessProfileUpdateRequest;
}): Promise<{ previousAccessProfile: TeamAccessProfile; accessProfile: TeamAccessProfile }> {
  try {
    return await withTeamAdminLock(teamId, runningUserId, async (tx) => {
      const previousAccessProfile = await tx.orm.public.TeamAccessProfile.with(accessProfileSelection()).where({ id, teamId }).first();
      if (!previousAccessProfile) {
        throw new NotFoundError('Access profile not found');
      }
      // The save replaces the whole profile, so one that started from an older version would undo the newer change
      if (request.version !== undefined && request.version !== previousAccessProfile.version) {
        throw new NotAllowedError('This access profile was modified by another admin. Refresh and try again.');
      }
      if (request.isDefault) {
        await tx.orm.public.TeamAccessProfile.where({ teamId, isDefault: true })
          .where((accessProfile) => accessProfile.id.neq(id))
          .updateAndCount(({ version }, { fns }) => ({ isDefault: false, version: fns.raw`${version} + 1`.returns('pg/int4@1') }));
      }
      // The version lets clients that cached the policy notice the change on their next heartbeat or verify
      const accessProfile = requireRow(
        await tx.orm.public.TeamAccessProfile.with(accessProfileSelection())
          .where({ id })
          .updateFirst(({ version }, { fns }) => ({
            ...toAccessProfileData(request),
            version: fns.raw`${version} + 1`.returns('pg/int4@1'),
            updatedById: runningUserId,
          })),
      );
      return { previousAccessProfile: toTeamAccessProfile(previousAccessProfile), accessProfile: toTeamAccessProfile(accessProfile) };
    });
  } catch (ex) {
    if (isUniqueConstraintError(ex)) {
      throw new UserFacingError(`An access profile named "${request.name}" already exists.`);
    }
    throw ex;
  }
}

/**
 * Deletes a profile. Members and invitations that use it must be moved somewhere explicit first, because
 * silently falling back to full access would widen what they can do. `reassignToAccessProfileId` of null
 * moves them to full access; it is required only when the profile is in use.
 *
 * Runs under the team row lock so an invitation accepted at the same time cannot copy the profile id
 * after the reassignment and before the delete.
 */
export async function deleteAccessProfile({
  teamId,
  id,
  runningUserId,
  reassignToAccessProfileId,
}: {
  teamId: string;
  id: string;
  runningUserId: string;
  reassignToAccessProfileId?: string | null;
}): Promise<{ deletedAccessProfile: TeamAccessProfile; reassignedUserIds: string[]; reassignedInvitationCount: number }> {
  return withTeamAdminLock(teamId, runningUserId, async (tx) => {
    const existing = await tx.orm.public.TeamAccessProfile.with(accessProfileSelection()).where({ id, teamId }).first();
    if (!existing) {
      throw new NotFoundError('Access profile not found');
    }
    const isInUse = existing.members > 0 || existing.invitations > 0;
    if (isInUse && reassignToAccessProfileId === undefined) {
      throw new UserFacingError('This access profile is still assigned. Choose which profile its members and invitations should move to.');
    }
    if (reassignToAccessProfileId === id) {
      throw new UserFacingError('Members cannot be moved to the profile that is being deleted.');
    }
    if (reassignToAccessProfileId) {
      await assertAccessProfileBelongsToTeam(tx, { teamId, accessProfileId: reassignToAccessProfileId });
    }

    const reassignedMembers = await tx.orm.public.TeamMember.where({ teamId, accessProfileId: id }).select('userId').all();
    const nextAccessProfileId = reassignToAccessProfileId ?? null;
    if (reassignedMembers.length) {
      await tx.orm.public.TeamMember.where({ teamId, accessProfileId: id }).updateAndCount({
        accessProfileId: nextAccessProfileId,
        updatedById: runningUserId,
      });
    }
    const reassignedInvitationCount = await tx.orm.public.TeamMemberInvitation.where({ teamId, accessProfileId: id }).updateAndCount({
      accessProfileId: nextAccessProfileId,
      updatedById: runningUserId,
    });
    requireRow(await tx.orm.public.TeamAccessProfile.where({ id }).deleteFirst());

    return {
      deletedAccessProfile: toTeamAccessProfile(existing),
      reassignedUserIds: reassignedMembers.map(({ userId }) => userId),
      reassignedInvitationCount,
    };
  });
}

/**
 * Returns the team's billing account, creating it for `customerId` when the team has none. An existing
 * account keeps its customer, so callers must compare `customerId` before trusting the account: moving a
 * team to another customer happens only in `upsertTeamWithBillingAccount`, for a checkout opened for that team.
 */
export async function createBillingAccountIfNotExists({ teamId, customerId }: { teamId: string; customerId: string }) {
  return await upsertOnUniqueIndex({
    insert: () => prisma.orm.public.TeamBillingAccount.createAll([{ teamId, customerId }], { onConflict: 'skip', conflictOn: ['teamId'] }),
    // Nothing to change on an existing account, only return it
    update: () => prisma.orm.public.TeamBillingAccount.where({ teamId }).first(),
  });
}

/** The subset of `customerIds` that bill a team, whatever the customer's Stripe metadata says */
export async function findTeamBillingCustomerIds(customerIds: string[]): Promise<Set<string>> {
  const billingAccounts = await prisma.orm.public.TeamBillingAccount.where((billingAccount) => billingAccount.customerId.in(customerIds))
    .select('customerId')
    .all();
  return new Set(billingAccounts.map(({ customerId }) => customerId));
}

export async function getTeamInvitations({ teamId }: { teamId: string }) {
  return await prisma.orm.public.TeamMemberInvitation.with(inviteSelection())
    .where({ teamId })
    .where(isListedInvitation)
    .all()
    .then((invites) => TeamInviteUserFacingSchema.array().parse(invites));
}

/**
 * Billable invitations are bounded by the team's seats. Invitations for roles that take no seat (BILLING) are not, so
 * they get a fixed cap of their own; far more than a team needs, and enough to stop an unbounded pile of pending
 * invitations (each one an email to an arbitrary address and a live token).
 */
export const MAX_PENDING_SEATLESS_TEAM_INVITATIONS = 25;

/** Must run under the team seat lock, so two concurrent invitations cannot both take the last slot */
async function assertSeatlessInvitationCapacity(
  tx: TransactionClient,
  { teamId, excludeInvitationId }: { teamId: string; excludeInvitationId?: string },
): Promise<void> {
  const { total: pendingSeatlessInvitationCount } = await tx.orm.public.TeamMemberInvitation.where({ teamId })
    .where((invitation) => invitation.role.notIn(Array.from(BILLABLE_ROLES)))
    .where((invitation) => invitation.expiresAt.gte(new Date()))
    .with((query) => excludeInvitationId && query.where((invitation) => invitation.id.neq(excludeInvitationId)))
    .aggregate((aggregate) => ({ total: aggregate.count() }));
  if (pendingSeatlessInvitationCount >= MAX_PENDING_SEATLESS_TEAM_INVITATIONS) {
    throw new UserFacingError(
      `Your team has reached the limit of ${MAX_PENDING_SEATLESS_TEAM_INVITATIONS} pending invitations for roles that do not use a seat. Revoke an invitation that is no longer needed, or wait for one to be accepted.`,
    );
  }
}

export async function createTeamInvitation({
  teamId,
  runningUserId,
  request,
}: {
  teamId: string;
  runningUserId: string;
  request: TeamInvitationRequest;
}) {
  const { email, role } = request;

  // Everything runs under the team row lock so two concurrent invites cannot both take the last seat.
  return withTeamLock(teamId, async (tx) => {
    await authorizeTeamChange(tx, teamId, runningUserId, role, request);
    // User is already part of a different team (for now we don't support this use-case)
    const { total: existingTeamMemberCount } = await tx.orm.public.TeamMember.where((member) => member.user.some({ email })).aggregate(
      (aggregate) => ({ total: aggregate.count() }),
    );

    if (existingTeamMemberCount > 0) {
      throw new UserFacingError(`User with email ${email} is already a member of another team.`);
    }

    const { total: existingInvitationCount } = await tx.orm.public.TeamMemberInvitation.where({ teamId, email })
      .where((invitation) => invitation.expiresAt.gte(endOfDay(new Date())))
      .aggregate((aggregate) => ({ total: aggregate.count() }));

    if (existingInvitationCount > 0) {
      throw new UserFacingError(
        `An invitation for ${email} already exists for this team. Revoke the existing invitation before creating a new one.`,
      );
    }

    // Clear stale invitations for this email before counting so the one being replaced does not hold
    // a seat against its own replacement; the delete rolls back with the transaction when no seat is free.
    await tx.orm.public.TeamMemberInvitation.where({ teamId, email }).deleteAndCount();

    if (isBillableRole(role)) {
      await assertSeatAvailable(tx, { teamId, kind: 'ADD', role });
    } else {
      await assertSeatlessInvitationCapacity(tx, { teamId });
    }

    // An omitted profile falls back to the team default, an explicit null is full access
    let accessProfileId: string | null;
    if (request.accessProfileId === undefined) {
      accessProfileId = await findDefaultAccessProfileId(tx, teamId);
    } else {
      accessProfileId = request.accessProfileId;
    }
    if (accessProfileId) {
      await assertAccessProfileBelongsToTeam(tx, { teamId, accessProfileId });
    }

    const invitation = await tx.orm.public.TeamMemberInvitation.with(inviteSelection()).create({
      teamId,
      email,
      createdById: runningUserId,
      updatedById: runningUserId,
      role,
      expiresAt: addDays(new Date(), TEAM_INVITE_EXPIRES_DAYS),
      accessProfileId,
      lastSentAt: new Date(),
    });
    return { ...invitation, team: requireRow(invitation.team) };
  });
}

export async function updateTeamInvitation({
  id,
  teamId,
  expectedRole,
  request,
  runningUserId,
}: {
  id: string;
  teamId: string;
  /**
   * Role snapshot from the controller's authorization check. The UPDATE is gated on this value
   * so a concurrent role elevation between auth and write cannot be stamped by a caller who was
   * authorized against the stale role.
   */
  expectedRole: string;
  request: TeamInvitationUpdateRequest;
  runningUserId: string;
}) {
  return withTeamLock(teamId, async (tx) => {
    await authorizeTeamChange(tx, teamId, runningUserId, expectedRole, request);
    const existingInvitation = await tx.orm.public.TeamMemberInvitation.where({ id, teamId })
      .select('email', 'role', 'accessProfileId', 'expiresAt')
      .first();
    if (!existingInvitation) {
      throw new NotFoundError(`No existing invitation found with id ${id}.`);
    }
    // Someone who joined a team in the meantime (e.g. through SSO) must not be sent an invitation that
    // reserves a second seat for them
    const inviteeMembership = await tx.orm.public.TeamMember.where((member) => member.user.some({ email: existingInvitation.email }))
      .select('teamId')
      .first();
    if (inviteeMembership) {
      throw new UserFacingError(
        `User with email ${existingInvitation.email} is already a member of a team. Revoke this invitation instead.`,
      );
    }

    // Resending an expired invitation, or moving one into a billable role, reserves a seat again; an
    // unexpired billable invitation already holds its seat and is simply extended.
    const nextRole = request.role ?? existingInvitation.role;
    if (isBillableRole(nextRole) && !isSeatReservingInvitation(existingInvitation)) {
      await assertSeatAvailable(tx, { teamId, kind: 'ADD', role: nextRole });
    }
    // Likewise for the seatless cap: only an invitation that becomes pending-and-seatless with this update is new to
    // the count; extending one that already is leaves the count unchanged.
    const isAlreadyPendingSeatless = !isBillableRole(existingInvitation.role) && existingInvitation.expiresAt.getTime() >= Date.now();
    if (!isBillableRole(nextRole) && !isAlreadyPendingSeatless) {
      await assertSeatlessInvitationCapacity(tx, { teamId, excludeInvitationId: id });
    }
    if (request.accessProfileId) {
      await assertAccessProfileBelongsToTeam(tx, { teamId, accessProfileId: request.accessProfileId });
    }

    // Atomic compare-and-set on role: if another admin changed the role since the controller read,
    // count will be 0 and we abort rather than applying a write authorized against a stale value.
    const updatedCount = await tx.orm.public.TeamMemberInvitation.where({ id, teamId, role: expectedRole }).updateAndCount({
      // Only write role/profile if the caller provided an explicit value; otherwise leave them untouched.
      ...(request.role ? { role: request.role } : {}),
      ...(request.accessProfileId !== undefined ? { accessProfileId: request.accessProfileId } : {}),
      expiresAt: addDays(new Date(), TEAM_INVITE_EXPIRES_DAYS),
      lastSentAt: new Date(),
      updatedById: runningUserId,
    });

    if (updatedCount === 0) {
      const stillExists = await tx.orm.public.TeamMemberInvitation.where({ teamId, id }).select('id').first();
      if (!stillExists) {
        throw new NotFoundError(`No existing invitation found with id ${id}.`);
      }
      throw new NotAllowedError('This invitation was modified by another admin. Refresh and try again.');
    }

    // Read-back after the compare-and-set. Using first (not firstOrThrow) so a concurrent
    // cancelInvitation that deletes the row between our successful UPDATE and this SELECT does not
    // surface as a 500 — it becomes the same "modified concurrently" 403 as the role-mismatch path.
    const updated = await tx.orm.public.TeamMemberInvitation.with(inviteSelection()).where({ id }).first();
    if (!updated) {
      throw new NotAllowedError('This invitation was modified by another admin. Refresh and try again.');
    }
    return { ...updated, team: requireRow(updated.team), previousAccessProfileId: existingInvitation.accessProfileId };
  });
}

export async function findTeamInvitationById({ id, teamId }: { id: string; teamId: string }) {
  const existingInvitation = await prisma.orm.public.TeamMemberInvitation.where({ teamId, id })
    .select('id', 'email', 'role', 'accessProfileId', 'expiresAt', 'lastSentAt')
    .first();

  if (!existingInvitation) {
    throw new NotFoundError(`No existing invitation found with id ${id}.`);
  }

  return existingInvitation;
}

export async function verifyTeamInvitation({
  user: userProfileSession,
  teamId,
  token,
}: {
  user: UserProfileSession;
  teamId: string;
  token: string;
}) {
  const user = await prisma.orm.public.User.where({ id: userProfileSession.id })
    .select('id', 'email', 'hasPasswordSet')
    .include('authFactors', (authFactors) =>
      authFactors
        .where({ enabled: true })
        .where((authFactor) => authFactor.type.neq('email'))
        .select('enabled', 'type'),
    )
    .include('identities', (identities) => identities.select('provider'))
    .firstOrThrow();
  const existingInvitation = await prisma.orm.public.TeamMemberInvitation.select(...INVITE_COLUMNS)
    .include('team', (team) =>
      team
        .select('id', 'name')
        .include('loginConfig', (loginConfig) =>
          loginConfig.select(
            'allowedMfaMethods',
            'allowedProviders',
            'allowIdentityLinking',
            'autoAddToTeam',
            'domains',
            'requireMfa',
            'ssoRequireMfa',
            'ssoProvider',
            'ssoEnabled',
            'ssoJitProvisioningEnabled',
            'ssoBypassEnabled',
            'ssoBypassEnabledRoles',
          ),
        ),
    )
    .where({ teamId, email: user.email, token })
    .where((invitation) => invitation.expiresAt.gte(new Date()))
    .first();

  if (!existingInvitation) {
    throw new NotFoundError(`Invitation Not Found.`);
  }

  // The team is a required relation
  const team = requireRow(existingInvitation.team);
  const loginConfig =
    team.loginConfig && compactListColumns(team.loginConfig, 'allowedMfaMethods', 'allowedProviders', 'domains', 'ssoBypassEnabledRoles');
  return {
    ...existingInvitation,
    user,
    team: {
      ...team,
      loginConfig: {
        // TeamLoginConfigSchema strips the SSO fields, but they decide whether SSO is a valid login method and
        // whether the invitee may join without it. The fallbacks only apply without a login configuration, where
        // SSO is off anyway, and are strict so a missing value never lets someone skip SSO.
        ...TeamLoginConfigSchema.parse(loginConfig || {}),
        ssoEnabled: loginConfig?.ssoEnabled ?? false,
        ssoProvider: loginConfig?.ssoProvider ?? 'NONE',
        ssoRequireMfa: loginConfig?.ssoRequireMfa ?? false,
        ssoBypassEnabled: loginConfig?.ssoBypassEnabled ?? false,
        ssoBypassEnabledRoles: loginConfig?.ssoBypassEnabledRoles ?? [],
        domains: loginConfig?.domains ?? [],
      },
    },
  };
}

/**
 * The SSO check made before the lock used the invitation's role at that time. An admin can re-role the invitation
 * in between, so repeat it against the role that is actually about to be granted, using the current login policy.
 */
async function assertSsoNotRequiredForInvitedRole(
  tx: TransactionClient,
  { teamId, role, sessionProvider }: { teamId: string; role: string; sessionProvider: string },
) {
  if (await isSsoRequiredForInvitedRole(tx, { teamId, role, sessionProvider })) {
    throw new UserFacingError(
      'The invitation changed and this team now requires single sign-on (SSO). Please review the enrollment requirements and try again.',
    );
  }
}

/**
 * Accepting from the dashboard. Login-time acceptance and SSO provisioning live in
 * `@jetstream/auth/server`; every path delegates to `addMemberFromInvitation` so the seat check
 * cannot be skipped by one of them.
 */
export async function acceptTeamInvitation({
  user,
  teamId,
  token,
  currentSessionProvider,
}: {
  user: UserProfileSession;
  teamId: string;
  token: string;
  currentSessionProvider: OauthProviderType | SsoProviderType | 'credentials';
}): Promise<{
  email: string;
  role: string;
  accessProfileId: string | null;
}> {
  const existingInvitation = await verifyTeamInvitation({ user, teamId, token });

  const { role, accessProfileId } = await withTeamLock(teamId, (tx) =>
    addMemberFromInvitation(tx, {
      teamId,
      userId: user.id,
      invitation: existingInvitation,
      assertAcceptable: (lockedTx, { role: currentRole }) =>
        assertSsoNotRequiredForInvitedRole(lockedTx, { teamId, role: currentRole, sessionProvider: currentSessionProvider }),
    }),
  );

  return {
    email: existingInvitation.email,
    role,
    accessProfileId,
  };
}

export async function revokeTeamInvitation({
  id,
  teamId,
  runningUserId,
  expectedRole,
}: {
  id: string;
  teamId: string;
  runningUserId: string;
  /**
   * Role snapshot from the controller's authorization check; the DELETE is gated on this value
   * to prevent a concurrent role elevation from turning an authorized delete into an unauthorized one.
   */
  expectedRole: string;
}) {
  // Under the team row lock so an accept that already re-read this invitation (dashboard, signup or SSO)
  // finishes converting it before it can disappear mid-transaction
  await withTeamLock(teamId, async (tx) => {
    await authorizeTeamChange(tx, teamId, runningUserId, expectedRole);
    const deletedCount = await tx.orm.public.TeamMemberInvitation.where({ id, teamId, role: expectedRole }).deleteAndCount();

    if (deletedCount === 0) {
      const stillExists = await tx.orm.public.TeamMemberInvitation.where({ teamId, id }).select('id').first();
      if (!stillExists) {
        throw new NotFoundError(`No existing invitation found with id ${id}.`);
      }
      throw new NotAllowedError('This invitation was modified by another admin. Refresh and try again.');
    }
  });
}

/**
 * SSO Configuration CRUD Functions
 */

/**
 * Minimal lookup used by the in-app expiration banner. Returns null when the team has no SAML
 * configuration, does not log in with SAML, or the certificate expiration could not be parsed.
 */
export async function getSamlCertificateExpiration(teamId: string): Promise<{ configId: string; expiresAt: Date } | null> {
  const loginConfig = await prisma.orm.public.LoginConfiguration.where({ teamId })
    .select('ssoEnabled', 'ssoProvider')
    .include('samlConfiguration', (saml) => saml.select('id', 'idpCertificateExpiresAt'))
    .first();

  const samlConfiguration = loginConfig?.samlConfiguration;
  if (!loginConfig?.ssoEnabled || loginConfig.ssoProvider !== 'SAML' || !samlConfiguration?.idpCertificateExpiresAt) {
    return null;
  }

  return { configId: samlConfiguration.id, expiresAt: samlConfiguration.idpCertificateExpiresAt };
}

export async function getSsoConfiguration(teamId: string): Promise<LoginConfigurationWithCallbacks> {
  const loginConfig = await prisma.orm.public.LoginConfiguration.where({ teamId })
    .select('id', 'ssoProvider', 'ssoEnabled', 'ssoJitProvisioningEnabled', 'ssoBypassEnabled', 'ssoBypassEnabledRoles', 'ssoRequireMfa')
    .include('samlConfiguration')
    .include('oidcConfiguration')
    .first();

  if (!loginConfig) {
    throw new NotFoundError('Login configuration not found');
  }

  const { callbackUrls } = resolveSamlIdentifiers(teamId);

  return LoginConfigurationWithCallbacksSchema.parse({
    ...compactListColumns(loginConfig, 'ssoBypassEnabledRoles'),
    oidcConfiguration: loginConfig.oidcConfiguration && compactListColumns(loginConfig.oidcConfiguration, 'scopes'),
    // Add callback URLs for configuration
    callbackUrls,
  });
}

/**
 * Parse the expiration date from a base64-encoded X.509 certificate (no PEM headers).
 * Returns null if parsing fails so a bad cert doesn't block saving the config.
 */
function parseCertificateExpiresAt(certBase64: string): Date | null {
  try {
    const lines = certBase64.match(/.{1,64}/g) || [];
    const pem = `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----`;
    const cert = new X509Certificate(pem);
    return new Date(cert.validTo);
  } catch {
    return null;
  }
}

/**
 * Seed the reminder schedule for a newly saved certificate.
 *
 * Every threshold is already in the past for a certificate that has expired, so
 * `computeNextCertNotificationDate` returns null — correct when the cron advances an exhausted
 * schedule (null takes the configuration out of its query for good), but wrong as a seed, where it
 * would silently opt the team out of ever being told. Falling back to "due on the next run" gives an
 * expired certificate the same single catch-up notification the backfill migration gives
 * pre-existing configurations; the cron then advances it to null, so it still only sends once.
 */
function resolveCertNotificationSeed(expiresAt: Date, now = new Date()): Date {
  return computeNextCertNotificationDate(expiresAt, now) ?? now;
}

export async function createOrUpdateSamlConfiguration(teamId: string, userId: string, data: SamlConfigurationRequest) {
  const { isNew, previousSamlConfig, isActiveSsoProviderChanged } = await withLoginConfigurationLock(teamId, userId, async (tx) => {
    const loginConfig = await tx.orm.public.LoginConfiguration.where({ teamId })
      .select('id', 'ssoEnabled', 'ssoProvider')
      .include('samlConfiguration')
      .first();

    if (!loginConfig) {
      throw new NotFoundError('Login configuration not found');
    }

    const previousSamlConfig = loginConfig.samlConfiguration;
    const isNew = !previousSamlConfig;

    // Generate SP entity ID and ACS URL
    const { acsUrl, spEntityId: entityId } = resolveSamlIdentifiers(teamId);

    const samlData = {
      name: data.name,
      entityId,
      acsUrl,
      idpEntityId: data.idpEntityId,
      idpSsoUrl: data.idpSsoUrl,
      idpCertificate: data.idpCertificate,
      idpMetadataXml: data.idpMetadataXml,
      idpMetadataUrl: data.idpMetadataUrl ?? null,
      nameIdFormat: data.nameIdFormat || 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified',
      signRequests: data.signRequests ?? false,
      wantAssertionsSigned: data.wantAssertionsSigned ?? true,
      spCertificate: data.spCertificate,
      spPrivateKey: data.spPrivateKey,
      attributeMapping: data.attributeMapping,
    };

    if (samlData.idpCertificate) {
      // Strip headers and whitespace from certificate if present
      samlData.idpCertificate = samlData.idpCertificate
        .replace(/-----BEGIN CERTIFICATE-----/g, '')
        .replace(/-----END CERTIFICATE-----/g, '')
        .replace(/\s/g, '');
    }

    const idpCertificateExpiresAt = samlData.idpCertificate ? parseCertificateExpiresAt(samlData.idpCertificate) : null;

    // A new expiration date restarts the reminder schedule, so an admin who renews after the 7-day
    // warning still gets the full 30/14/7/3 sequence against the new date. Keying off the expiration
    // rather than the certificate value is deliberate: an unchanged expiration means the remaining
    // reminders are already scheduled for the right days, and re-seeding would both replay reminders
    // after any unrelated edit (renaming the config, tweaking attribute mapping) and risk re-sending a
    // threshold that already fired earlier the same day.
    const certificateExpirationChanged = previousSamlConfig?.idpCertificateExpiresAt?.getTime() !== idpCertificateExpiresAt?.getTime();
    const notificationSchedule = certificateExpirationChanged
      ? {
          nextCertNotificationDate: idpCertificateExpiresAt ? resolveCertNotificationSeed(idpCertificateExpiresAt) : null,
          lastCertNotificationAt: null,
        }
      : {};

    if (!isNew) {
      // Update existing
      requireRow(
        await tx.orm.public.SamlConfiguration.where({ loginConfigId: loginConfig.id }).updateFirst({
          ...samlData,
          idpCertificateExpiresAt,
          ...notificationSchedule,
        }),
      );
    } else {
      // Create new
      await tx.orm.public.SamlConfiguration.create({
        ...samlData,
        idpCertificateExpiresAt,
        ...notificationSchedule,
        loginConfigId: loginConfig.id,
      });
    }

    // Update LoginConfiguration to set SAML as the provider
    requireRow(
      await tx.orm.public.LoginConfiguration.where({ id: loginConfig.id }).updateFirst({ ssoProvider: 'SAML', updatedById: userId }),
    );
    return { isNew, previousSamlConfig, isActiveSsoProviderChanged: loginConfig.ssoEnabled && loginConfig.ssoProvider !== 'SAML' };
  });

  return { isNew, previous: previousSamlConfig, isActiveSsoProviderChanged, result: await getSsoConfiguration(teamId) };
}

export async function createOrUpdateOidcConfiguration(
  teamId: string,
  userId: string,
  // authorizationEndpoint, tokenEndpoint, and jwksUri are non-nullable columns resolved from OIDC
  // discovery by the controller, so they are required here even though they are optional on the wire request.
  data: OidcConfigurationRequest & { authorizationEndpoint: string; tokenEndpoint: string; jwksUri: string },
) {
  const { isNew, previousOidcConfig, isActiveSsoProviderChanged } = await withLoginConfigurationLock(teamId, userId, async (tx) => {
    const loginConfig = await tx.orm.public.LoginConfiguration.where({ teamId })
      .select('id', 'ssoEnabled', 'ssoProvider')
      .include('oidcConfiguration')
      .first();

    if (!loginConfig) {
      throw new NotFoundError('Login configuration not found');
    }

    const previousOidcConfig = loginConfig.oidcConfiguration && compactListColumns(loginConfig.oidcConfiguration, 'scopes');
    const isNew = !previousOidcConfig;
    // The controller checked the issuer before discovery. Re-check under the lock
    // and leave the current secret untouched if another admin rotated it meanwhile.
    if (!data.clientSecret && previousOidcConfig && !isSameOidcClient(previousOidcConfig, data)) {
      throw new UserFacingError('Client Secret is required when changing the Issuer or Client ID.');
    }

    const oidcData = {
      name: data.name,
      issuer: data.issuer,
      clientId: data.clientId,
      clientSecret: data.clientSecret ?? undefined,
      authorizationEndpoint: data.authorizationEndpoint,
      tokenEndpoint: data.tokenEndpoint,
      userinfoEndpoint: data.userinfoEndpoint,
      jwksUri: data.jwksUri,
      endSessionEndpoint: data.endSessionEndpoint,
      scopes: data.scopes || ['openid', 'email', 'profile'],
      responseType: 'code',
      attributeMapping: data.attributeMapping,
    };

    if (!isNew) {
      // Update existing
      requireRow(await tx.orm.public.OidcConfiguration.where({ loginConfigId: loginConfig.id }).updateFirst(oidcData));
    } else {
      if (!oidcData.clientSecret) {
        throw new UserFacingError('Client secret is required for new OIDC configuration');
      }
      // Create new
      await tx.orm.public.OidcConfiguration.create({
        ...oidcData,
        clientSecret: oidcData.clientSecret,
        loginConfigId: loginConfig.id,
      });
    }

    // Update LoginConfiguration to set OIDC as the provider
    requireRow(
      await tx.orm.public.LoginConfiguration.where({ id: loginConfig.id }).updateFirst({ ssoProvider: 'OIDC', updatedById: userId }),
    );
    return { isNew, previousOidcConfig, isActiveSsoProviderChanged: loginConfig.ssoEnabled && loginConfig.ssoProvider !== 'OIDC' };
  });

  return { isNew, previous: previousOidcConfig, isActiveSsoProviderChanged, result: await getSsoConfiguration(teamId) };
}

export async function updateSsoSettings(
  teamId: string,
  userId: string,
  data: {
    ssoEnabled: boolean;
    ssoJitProvisioningEnabled: boolean;
    ssoBypassEnabled: boolean;
    ssoBypassEnabledRoles: TeamMemberRole[];
  },
) {
  const { previousSettings } = await withLoginConfigurationLock(teamId, userId, async (tx) => {
    const loginConfigRecord = await tx.orm.public.LoginConfiguration.where({ teamId })
      .select(
        'id',
        'ssoProvider',
        'ssoEnabled',
        'ssoJitProvisioningEnabled',
        'ssoBypassEnabled',
        'ssoBypassEnabledRoles',
        'ssoRequireMfa',
        'allowedProviders',
      )
      .include('samlConfiguration', (samlConfiguration) => samlConfiguration.select('id'))
      .include('oidcConfiguration', (oidcConfiguration) => oidcConfiguration.select('id'))
      .first();

    if (!loginConfigRecord) {
      throw new NotFoundError('Login configuration not found');
    }

    const loginConfig = compactListColumns(loginConfigRecord, 'ssoBypassEnabledRoles', 'allowedProviders');
    const previousSettings = {
      ssoEnabled: loginConfig.ssoEnabled,
      ssoJitProvisioningEnabled: loginConfig.ssoJitProvisioningEnabled,
      ssoBypassEnabled: loginConfig.ssoBypassEnabled,
      ssoBypassEnabledRoles: loginConfig.ssoBypassEnabledRoles,
      ssoRequireMfa: loginConfig.ssoRequireMfa,
    };

    // Validate that a provider configuration exists before allowing SSO to be enabled
    const ssoProviderProblem = data.ssoEnabled ? getSsoProviderProblem(loginConfig) : null;
    if (ssoProviderProblem) {
      throw new UserFacingError(ssoProviderProblem);
    }

    // Prevent disabling SSO when it is the only allowed login provider, otherwise the team would be locked out
    if (!data.ssoEnabled && loginConfig.allowedProviders.length === 0) {
      throw new UserFacingError('Cannot disable SSO because it is the only allowed login provider. Enable another login provider first.');
    }

    requireRow(
      await tx.orm.public.LoginConfiguration.where({ id: loginConfig.id }).updateFirst({
        ssoEnabled: data.ssoEnabled,
        ssoJitProvisioningEnabled: data.ssoJitProvisioningEnabled,
        ssoBypassEnabled: data.ssoBypassEnabled,
        ssoBypassEnabledRoles: data.ssoBypassEnabledRoles,
        updatedById: userId,
      }),
    );
    return { previousSettings };
  });

  return { previousSettings, result: await getSsoConfiguration(teamId) };
}

export async function deleteSamlConfiguration(teamId: string, userId: string) {
  return withLoginConfigurationLock(teamId, userId, async (tx) => {
    const loginConfigRecord = await tx.orm.public.LoginConfiguration.where({ teamId })
      .select('id', 'ssoEnabled', 'ssoProvider', 'allowedProviders')
      .include('samlConfiguration', (configuration) => configuration.select('id', 'idpEntityId', 'idpCertificateExpiresAt'))
      .first();
    const loginConfig = loginConfigRecord && compactListColumns(loginConfigRecord, 'allowedProviders');

    if (!loginConfig) {
      throw new NotFoundError('Login configuration not found');
    }

    const deletedConfig = loginConfig.samlConfiguration;
    if (!deletedConfig) {
      throw new NotFoundError('SAML configuration not found');
    }

    // SAML and OIDC configurations can coexist - only deleting the active provider changes the team's SSO state
    const isActiveProvider = loginConfig.ssoProvider === 'SAML';

    // Prevent deleting the SSO configuration when it is the only allowed login provider, otherwise the team would be locked out
    if (isActiveProvider && loginConfig.ssoEnabled && loginConfig.allowedProviders.length === 0) {
      throw new UserFacingError(
        'Cannot delete the SSO configuration because SSO is the only allowed login provider. Enable another login provider first.',
      );
    }

    // Identities cascade-delete with the configuration, but are deleted explicitly so the audit log can report how many were removed
    const affectedIdentitiesCount = await tx.orm.public.AuthIdentity.where({ samlConfigurationId: deletedConfig.id }).deleteAndCount();

    requireRow(await tx.orm.public.SamlConfiguration.where({ id: deletedConfig.id }).deleteFirst());

    if (isActiveProvider) {
      requireRow(
        await tx.orm.public.LoginConfiguration.where({ id: loginConfig.id }).updateFirst({
          ssoProvider: 'NONE',
          ssoEnabled: false,
          updatedById: userId,
        }),
      );
    }

    return { deletedConfig, affectedIdentitiesCount, isActiveSsoProviderChanged: isActiveProvider && loginConfig.ssoEnabled };
  });
}

export async function deleteOidcConfiguration(teamId: string, userId: string) {
  return withLoginConfigurationLock(teamId, userId, async (tx) => {
    const loginConfigRecord = await tx.orm.public.LoginConfiguration.where({ teamId })
      .select('id', 'ssoEnabled', 'ssoProvider', 'allowedProviders')
      .include('oidcConfiguration', (configuration) => configuration.select('id', 'issuer', 'clientId'))
      .first();
    const loginConfig = loginConfigRecord && compactListColumns(loginConfigRecord, 'allowedProviders');

    if (!loginConfig) {
      throw new NotFoundError('Login configuration not found');
    }

    const deletedConfig = loginConfig.oidcConfiguration;
    if (!deletedConfig) {
      throw new NotFoundError('OIDC configuration not found');
    }

    // SAML and OIDC configurations can coexist - only deleting the active provider changes the team's SSO state
    const isActiveProvider = loginConfig.ssoProvider === 'OIDC';

    // Prevent deleting the SSO configuration when it is the only allowed login provider, otherwise the team would be locked out
    if (isActiveProvider && loginConfig.ssoEnabled && loginConfig.allowedProviders.length === 0) {
      throw new UserFacingError(
        'Cannot delete the SSO configuration because SSO is the only allowed login provider. Enable another login provider first.',
      );
    }

    // Identities cascade-delete with the configuration, but are deleted explicitly so the audit log can report how many were removed
    const affectedIdentitiesCount = await tx.orm.public.AuthIdentity.where({ oidcConfigurationId: deletedConfig.id }).deleteAndCount();

    requireRow(await tx.orm.public.OidcConfiguration.where({ id: deletedConfig.id }).deleteFirst());

    if (isActiveProvider) {
      requireRow(
        await tx.orm.public.LoginConfiguration.where({ id: loginConfig.id }).updateFirst({
          ssoProvider: 'NONE',
          ssoEnabled: false,
          updatedById: userId,
        }),
      );
    }

    return { deletedConfig, affectedIdentitiesCount, isActiveSsoProviderChanged: isActiveProvider && loginConfig.ssoEnabled };
  });
}

export const hasVerifiedDomain = async (teamId: string) => {
  return prisma.orm.public.DomainVerification.where({ teamId, status: TeamVerificationStatusSchema.enum.VERIFIED })
    .aggregate((aggregate) => ({ total: aggregate.count() }))
    .then(({ total }) => total > 0);
};

export const DOMAIN_VERIFICATION_EXPIRES_DAYS = 7;
// Deliberately the same for every reason a domain cannot be claimed, so the response does not reveal
// whether some other team currently holds it.
const DOMAIN_CLAIM_UNAVAILABLE_MESSAGE = 'This domain cannot be claimed right now. If you own this domain, please contact support.';
const DOMAIN_VERIFICATION_EXPIRED_MESSAGE =
  'This domain verification request has expired. Delete it and add the domain again to receive a new verification code.';

/**
 * Creates (or re-issues) a PENDING claim for `domain`. A VERIFIED domain, or a PENDING claim still
 * inside its window, is exclusive to the team that holds it. A PENDING claim another team let expire
 * is released and replaced in the same transaction.
 */
export const saveDomainVerification = async (teamId: string, domain: string, verificationCode: string, userId: string) => {
  const now = new Date();
  const expiresAt = addDays(now, DOMAIN_VERIFICATION_EXPIRES_DAYS);
  const pendingStatus = TeamVerificationStatusSchema.enum.PENDING;

  try {
    return await withTeamAdminLock(teamId, userId, async (tx) => {
      const existing = await tx.orm.public.DomainVerification.where({ domain }).first();

      if (existing && existing.teamId === teamId) {
        // Demoting a VERIFIED domain would leave it listed in LoginConfiguration.domains while no longer verified
        if (existing.status === TeamVerificationStatusSchema.enum.VERIFIED) {
          return existing;
        }
        // The status predicate makes the re-issue conditional on the claim still being PENDING when the write
        // lands. A concurrent verify can commit VERIFIED (and list the domain in LoginConfiguration.domains) after
        // the read above; an unconditional update would then write PENDING back over it.
        const reissuedCount = await tx.orm.public.DomainVerification.where({
          id: existing.id,
          teamId,
          status: pendingStatus,
        }).updateAndCount({ verificationCode, status: pendingStatus, verifiedAt: null, expiresAt });
        const current = await tx.orm.public.DomainVerification.where({ id: existing.id, teamId }).first();
        if (!current || (reissuedCount === 0 && current.status !== TeamVerificationStatusSchema.enum.VERIFIED)) {
          // deleted, or changed in some other way, while this request was in flight
          throw new UserFacingError('This domain changed while it was being saved. Refresh and try again.');
        }
        return current;
      }

      if (existing) {
        if (!isDomainVerificationExpired(existing, now)) {
          throw new UserFacingError(DOMAIN_CLAIM_UNAVAILABLE_MESSAGE);
        }
        // The predicate repeats the expiry check so a claim that was verified or re-issued since the
        // read above is left alone; the unique constraint catches two takeovers racing on the insert.
        const releasedCount = await tx.orm.public.DomainVerification.where({ id: existing.id, status: pendingStatus })
          .where((verification) => verification.expiresAt.lte(now))
          .deleteAndCount();
        if (releasedCount === 0) {
          throw new UserFacingError(DOMAIN_CLAIM_UNAVAILABLE_MESSAGE);
        }
      }

      return tx.orm.public.DomainVerification.create({ teamId, domain, verificationCode, status: pendingStatus, expiresAt });
    }).then((item) => DomainVerificationSchema.parse(item));
  } catch (ex) {
    if (isUniqueConstraintError(ex)) {
      throw new UserFacingError(DOMAIN_CLAIM_UNAVAILABLE_MESSAGE);
    }
    throw ex;
  }
};

export const getDomainVerification = async (teamId: string, domainId: string) => {
  const verification = await prisma.orm.public.DomainVerification.where({ id: domainId, teamId }).first();

  if (!verification) {
    return null;
  }

  return DomainVerificationSchema.parse(verification);
};

export const verifyDomainVerification = async (teamId: string, domainId: string, userId: string, verifiedCode: string) => {
  return withLoginConfigurationLock(teamId, userId, async (tx) => {
    const existing = await tx.orm.public.DomainVerification.where({ id: domainId, teamId }).first();
    if (!existing) {
      throw new NotFoundError('Domain verification request not found');
    }
    // An expired claim no longer reserves the domain, so it cannot be promoted; a fresh claim mints a new code
    if (isDomainVerificationExpired(existing)) {
      throw new UserFacingError(DOMAIN_VERIFICATION_EXPIRED_MESSAGE);
    }
    // The caller proved control of the domain before taking the lock. A re-issue in the meantime replaced the
    // code in place, so that proof is for a challenge that no longer exists.
    if (existing.verificationCode !== verifiedCode) {
      throw new UserFacingError(
        'This domain was issued a new verification code while it was being verified. Publish the new code and try again.',
      );
    }

    const verification = requireRow(
      await tx.orm.public.DomainVerification.where({ id: domainId, teamId }).updateFirst({ status: 'VERIFIED', verifiedAt: new Date() }),
    );

    // Update login configuration with verified domains
    const domains = await tx.orm.public.DomainVerification.where({ teamId, status: TeamVerificationStatusSchema.enum.VERIFIED })
      .all()
      .then((items) => items.map((item) => item.domain));

    requireRow(await tx.orm.public.LoginConfiguration.where({ teamId }).updateFirst({ domains }));
    return verification;
  }).then((items) => DomainVerificationSchema.parse(items));
};

/** SSO sign in only accepts addresses on a verified domain, so without one these roles have no way to sign in */
async function isAnyRoleDependentOnSso(tx: TransactionClient, teamId: string) {
  const loginConfigRecord = await tx.orm.public.LoginConfiguration.where({ teamId })
    .select('ssoEnabled', 'ssoProvider', 'ssoBypassEnabled', 'ssoBypassEnabledRoles', 'allowedProviders')
    .first();
  const loginConfig = loginConfigRecord && compactListColumns(loginConfigRecord, 'ssoBypassEnabledRoles', 'allowedProviders');
  if (!loginConfig?.ssoEnabled || loginConfig.ssoProvider === 'NONE') {
    return false;
  }
  return (
    loginConfig.allowedProviders.length === 0 ||
    [TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING, TEAM_MEMBER_ROLE_MEMBER].some((role) => isSsoRequiredForRole(loginConfig, role))
  );
}

export const deleteDomainVerification = async (teamId: string, domainId: string, userId: string) => {
  return withLoginConfigurationLock(teamId, userId, async (tx) => {
    const record = await tx.orm.public.DomainVerification.where({ id: domainId, teamId }).first();

    if (!record) {
      throw new NotFoundError('Domain verification record not found');
    }

    requireRow(await tx.orm.public.DomainVerification.where({ id: domainId, teamId }).deleteFirst());

    // Update login configuration with verified domains
    const domains = await tx.orm.public.DomainVerification.where({ teamId, status: TeamVerificationStatusSchema.enum.VERIFIED })
      .all()
      .then((items) => items.map((item) => item.domain));

    const isLastVerifiedDomain = record.status === TeamVerificationStatusSchema.enum.VERIFIED && domains.length === 0;
    if (isLastVerifiedDomain && (await isAnyRoleDependentOnSso(tx, teamId))) {
      throw new UserFacingError(
        'Cannot delete the last verified domain because team members need it to sign in with SSO. Verify another domain or turn off SSO first.',
      );
    }

    requireRow(await tx.orm.public.LoginConfiguration.where({ teamId }).updateFirst({ domains }));

    return DomainVerificationSchema.parse(record);
  });
};

/**
 * Look up the userId associated with a session. Used for audit logging before session deletion.
 */
export const getSessionUserId = async (sessionId: string): Promise<string | null> => {
  const session = await prisma.orm.public.sessions.where({ sid: sessionId }).select('userId').first();
  return session?.userId ?? null;
};

export const getDomainVerifications = async (teamId: string) => {
  return prisma.orm.public.DomainVerification.where({ teamId })
    .orderBy((verification) => verification.createdAt.desc())
    .all()
    .then((items) => DomainVerificationSchema.array().parse(items));
};
