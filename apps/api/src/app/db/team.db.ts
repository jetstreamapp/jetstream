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
import { Prisma } from '@jetstream/prisma';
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
import { X509Certificate } from 'crypto';
import { addDays, endOfDay } from 'date-fns';
import { NotAllowedError, NotFoundError, UserFacingError } from '../utils/error-handler';

export const TEAM_INVITE_EXPIRES_DAYS = 14;

/**
 * Invitations the dashboard still lists: those that expired within the last TEAM_INVITE_EXPIRES_DAYS days are
 * shown as expired so an admin can resend them. Relative to now, so it is built per query.
 */
function listedInvitationFilter() {
  return { expiresAt: { gte: addDays(new Date(), -TEAM_INVITE_EXPIRES_DAYS) } } satisfies Prisma.TeamMemberInvitationWhereInput;
}

const INVITE_SELECT = {
  id: true,
  email: true,
  expiresAt: true,
  accessProfileId: true,
  lastSentAt: true,
  role: true,
  team: { select: { name: true } },
  token: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.TeamMemberInvitationSelect;

const SELECT_TEAM_MEMBER = {
  teamId: true,
  accessProfileId: true,
  role: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  userId: true,
  user: {
    select: {
      id: true,
      email: true,
      name: true,
      lastLoggedIn: true,
      emailVerified: true,
      passwordUpdatedAt: true,
      hasPasswordSet: true,
      identities: {
        select: {
          email: true,
          username: true,
          provider: true,
          isPrimary: true,
          type: true,
          samlConfiguration: { select: { name: true } },
          oidcConfiguration: { select: { name: true } },
        },
      },
      authFactors: {
        select: {
          enabled: true,
          type: true,
        },
      },
    },
  },
} satisfies Prisma.TeamMemberSelect;

/**
 * A function rather than a const because the invitation count is relative to now: it covers the same window as
 * the invitation list, so the counts an admin sees match the invitations they can find and cancel. Older
 * invitations still reference the profile and are moved along with the rest when it is deleted.
 */
function selectAccessProfile() {
  return {
    id: true,
    name: true,
    description: true,
    policy: true,
    isDefault: true,
    version: true,
    createdAt: true,
    updatedAt: true,
    _count: { select: { members: true, invitations: { where: listedInvitationFilter() } } },
  } satisfies Prisma.TeamAccessProfileSelect;
}

type AccessProfileWithCounts = Prisma.TeamAccessProfileGetPayload<{ select: ReturnType<typeof selectAccessProfile> }>;

function toTeamAccessProfile({ _count, ...accessProfile }: AccessProfileWithCounts): TeamAccessProfile {
  return TeamAccessProfileSchema.parse({ ...accessProfile, memberCount: _count.members, invitationCount: _count.invitations });
}

/**
 * Full team graph behind the user-facing payload. A function rather than a const because the
 * invitation list is relative to now: invitations that expired within the last
 * TEAM_INVITE_EXPIRES_DAYS days are still listed (the UI shows them as expired so an admin can
 * resend them), matching the window getTeamInvitations uses.
 */
function selectTeamWithRelated() {
  return {
    id: true,
    name: true,
    status: true,
    billingStatus: true,
    sharedOrgs: {
      select: {
        uniqueId: true,
        displayName: true,
        instanceUrl: true,
        organizationId: true,
        userId: true,
        username: true,
        jetstreamUserId2: true,
      },
    },
    billingAccount: {
      select: {
        customerId: true,
        manualBilling: true,
        licenseCountLimit: true,
        includedSeats: true,
        pendingSeatQuantity: true,
        pendingSeatEffectiveAt: true,
      },
    },
    members: {
      select: SELECT_TEAM_MEMBER,
      orderBy: { user: { name: 'asc' } },
    },
    invitations: {
      select: INVITE_SELECT,
      where: listedInvitationFilter(),
    },
    accessProfiles: {
      select: selectAccessProfile(),
      orderBy: { name: 'asc' },
    },
    loginConfig: {
      select: {
        allowedMfaMethods: true,
        allowedProviders: true,
        allowIdentityLinking: true,
        autoAddToTeam: true,
        domains: true,
        requireMfa: true,
        ssoProvider: true,
        ssoEnabled: true,
        ssoRequireMfa: true,
        ssoJitProvisioningEnabled: true,
      },
    },
    subscriptions: {
      select: {
        status: true,
      },
    },
    createdAt: true,
    updatedAt: true,
  } satisfies Prisma.TeamSelect;
}

type TeamWithRelated = Prisma.TeamGetPayload<{ select: ReturnType<typeof selectTeamWithRelated> }>;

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
    accessProfiles: team.accessProfiles.map(toTeamAccessProfile),
    seats: summarizeSeatsFromTeam(team),
  });
  if (runningUserId) {
    sortTeamMembers(userFacingTeam.members, runningUserId);
  }
  return userFacingTeam;
}

export const findById = async ({ teamId, runningUserId }: { teamId: string; runningUserId?: string }) => {
  return await prisma.team
    .findFirstOrThrow({
      select: selectTeamWithRelated(),
      where: { id: teamId },
    })
    .then((team) => toTeamUserFacing(team, runningUserId));
};

export const findByUserId = async ({ userId }: { userId: string }) => {
  return await prisma.team
    .findFirstOrThrow({
      select: selectTeamWithRelated(),
      where: {
        members: { some: { userId, role: { in: [TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING] } } },
      },
    })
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
  const count = await prisma.teamMember.count({
    where: { teamId, userId, role: { in: roles } },
  });
  return count > 0;
};

/** Current role and status of a member, used to describe what a blocked membership change was attempting. */
export const findMemberRoleAndStatus = async ({ teamId, userId }: { teamId: string; userId: string }) => {
  return prisma.teamMember.findUnique({
    select: { role: true, status: true },
    where: { teamId_userId: { teamId, userId } },
  });
};

/**
 * Only use for internal use-cases, do not expose to users.
 */
export const findByUserIdWithTeamMember_UNSAFE = async ({ userId }: { userId: string }) => {
  return await prisma.team.findFirst({
    select: {
      id: true,
      name: true,
      status: true,
      billingAccount: {
        select: { customerId: true, manualBilling: true },
      },
      members: {
        select: {
          userId: true,
          role: true,
          status: true,
        },
        where: { userId },
      },
    },
    where: {
      members: { some: { userId } },
    },
  });
};

export const checkTeamRole = async ({ teamId, userId, roles }: { teamId: string; userId: string; roles: TeamMemberRole[] }) => {
  return prisma.teamMember
    .count({
      where: {
        teamId,
        userId,
        team: { status: TeamStatusSchema.enum.ACTIVE },
        role: { in: roles },
        status: TEAM_MEMBER_STATUS_ACTIVE,
      },
    })
    .then((count) => count > 0);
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
  return prisma.teamMember.findFirst({
    select: { teamId: true, role: true, status: true },
    where: {
      teamId,
      userId,
      team: { status: TeamStatusSchema.enum.ACTIVE },
      role: { in: roles },
      status: TEAM_MEMBER_STATUS_ACTIVE,
    },
  });
};

/**
 * Lightweight lookup of the caller's active team membership (a user has at most one team).
 * Use this when a caller only needs the current role/teamId for authorization — it avoids
 * pulling the full team + subscriptions + billingAccount graph that findByUserIdWithSubscriptions
 * returns, which is wasted work when the caller is a MEMBER and the controller short-circuits.
 */
export const findActiveTeamMembershipByUserId = async ({ userId }: { userId: string }) => {
  return prisma.teamMember.findFirst({
    select: { teamId: true, role: true, status: true },
    where: {
      userId,
      status: TEAM_MEMBER_STATUS_ACTIVE,
      team: { status: TeamStatusSchema.enum.ACTIVE },
    },
  });
};

export const findEntitlements = async ({ teamId }: { teamId: string }) => {
  return prisma.teamEntitlement
    .findFirst({
      where: { teamId },
    })
    .then((entitlements) => TeamEntitlementSchema.parse(entitlements || {}));
};

export const findSubscriptions = async ({ teamId }: { teamId: string }) => {
  return prisma.teamSubscription
    .findMany({
      where: { teamId },
    })
    .then((records) => TeamSubscriptionSchema.array().parse(records));
};

export const findByUserIdWithSubscriptions = async ({ userId }: { userId: string }) => {
  return prisma.team.findFirst({
    select: {
      id: true,
      status: true,
      name: true,
      billingStatus: true,
      billingAccount: {
        select: { customerId: true, manualBilling: true },
      },
      subscriptions: {
        where: { status: 'ACTIVE' },
        select: {
          id: true,
          customerId: true,
          productId: true,
          subscriptionId: true,
          priceId: true,
          status: true,
        },
      },
      members: {
        select: { role: true, status: true, userId: true },
        where: { userId },
      },
    },
    where: {
      members: { some: { userId } },
    },
  });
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
  const existingTeam = await prisma.teamMember.findFirst({
    select: { userId: true },
    where: { userId, team: { members: { some: { userId } } } },
  });

  if (existingTeam) {
    throw new Error(`User with ID ${userId} is already a member of another team.`);
  }

  const team = await prisma.team
    .create({
      select: selectTeamWithRelated(),
      data: {
        name,
        status,
        createdByUser: { connect: { id: userId } },
        updatedByUser: { connect: { id: userId } },
        members: {
          create: {
            userId,
            role: TEAM_MEMBER_ROLE_ADMIN,
            status: TEAM_MEMBER_STATUS_ACTIVE,
            createdById: userId,
            updatedById: userId,
          },
        },
        loginConfig: {
          create: { ...loginConfiguration, createdById: userId, updatedById: userId },
        },
        entitlements: {
          create: {
            chromeExtension: false,
            googleDrive: false,
            desktop: false,
            recordSync: false,
            salesforceCanvas: false,
          },
        },
      },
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
  return prisma.$transaction(async (tx) => {
    await lockStripeCustomer(tx, billingAccountCustomerId);
    // ensure user is not part of another team
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
    const existingTeam = await tx.teamMember.findFirst({
      select: { userId: true, teamId: true, team: { select: { createdById: true, billingAccount: { select: { customerId: true } } } } },
      where: { userId, team: { members: { some: { userId } } } },
    });

    const claim = await tx.stripeCustomerOwner.findUnique({ where: { customerId: billingAccountCustomerId } });
    const buyerOwnsPersonalAccount = claim?.userId === userId && !claim.teamId;
    // A self-serve team's original checkout can replay without a team ID. Membership alone
    // does not authorize a stale personal checkout against a team provisioned by someone else.
    const checkoutOwnsTeam =
      claim?.teamId &&
      !claim.userId &&
      claim.teamId === existingTeam?.teamId &&
      (rebindCustomerForTeamId === claim.teamId || existingTeam.team.createdById === userId);
    if (claim && !buyerOwnsPersonalAccount && !checkoutOwnsTeam) {
      throw new StripeCustomerOwnershipError();
    }

    if (existingTeam) {
      const currentCustomerId = existingTeam.team.billingAccount?.customerId ?? null;
      // Any other customer stays off the team: e.g. a Team checkout the buyer opened before accepting an
      // invitation to this team would otherwise take over the team's billing and rewrite its seat cap.
      // A team without billing yet takes only a checkout opened for it, or one its creator replays.
      const canBindCustomer = currentCustomerId
        ? currentCustomerId === billingAccountCustomerId || rebindCustomerForTeamId === existingTeam.teamId
        : rebindCustomerForTeamId === existingTeam.teamId || existingTeam.team.createdById === userId;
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
      ? await tx.subscription.findMany({
          select: { customerId: true, productId: true, subscriptionId: true, priceId: true, status: true },
          where: { userId, customerId: billingAccountCustomerId },
        })
      : [];
    if (buyerOwnsPersonalAccount) {
      await tx.billingAccount.delete({ where: { userId, customerId: billingAccountCustomerId } });
      await tx.entitlement.deleteMany({ where: { userId } });
    }

    const team = existingTeam
      ? await tx.team.update({
          select: { id: true },
          data: {
            status,
            billingAccount: existingTeam.team.billingAccount
              ? { update: { customerId: billingAccountCustomerId, manualBilling } }
              : { create: { customerId: billingAccountCustomerId, manualBilling } },
            updatedById: userId,
          },
          where: { id: existingTeam.teamId },
        })
      : await tx.team.create({
          select: { id: true },
          data: {
            name: name || user.email,
            status: status ?? TeamStatusSchema.enum.ACTIVE,
            createdByUser: { connect: { id: userId } },
            updatedByUser: { connect: { id: userId } },
            members: {
              create: {
                userId,
                role: TEAM_MEMBER_ROLE_ADMIN,
                status: TEAM_MEMBER_STATUS_ACTIVE,
                createdById: userId,
                updatedById: userId,
              },
            },
            entitlements: {
              create: {},
            },
            loginConfig: {
              create: {
                createdById: userId,
                updatedById: userId,
              },
            },
            billingAccount: {
              create: {
                customerId: billingAccountCustomerId,
                manualBilling,
              },
            },
          },
        });
    if (personalSubscriptions.length) {
      await tx.teamSubscription.createMany({ data: personalSubscriptions.map((item) => ({ ...item, teamId: team.id })) });
    }
    return { id: team.id, customerId: billingAccountCustomerId };
  });
};

/** The roles that may manage members, invitations and billing. */
export const TEAM_MANAGER_ROLES: readonly TeamMemberRole[] = [TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING];

// Middleware may have authorized the request before another administrator changed
// this membership. Read the actor after acquiring the same lock as membership writers.
async function requireTeamRole(
  tx: Prisma.TransactionClient,
  teamId: string,
  runningUserId: string,
  allowedRoles: readonly TeamMemberRole[],
): Promise<TeamMemberRole> {
  const actor = await tx.teamMember.findUnique({
    where: {
      teamId_userId: { teamId, userId: runningUserId },
      status: TEAM_MEMBER_STATUS_ACTIVE,
      team: { status: TeamStatusSchema.enum.ACTIVE },
    },
    select: { role: true },
  });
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
  operation: (tx: Prisma.TransactionClient, actorRole: TeamMemberRole) => Promise<T>,
) {
  return withTeamLock(teamId, async (tx) => {
    const actorRole = await requireTeamRole(tx, teamId, runningUserId, allowedRoles);
    return operation(tx, actorRole);
  });
}

function withTeamAdminLock<T>(teamId: string, runningUserId: string, operation: (tx: Prisma.TransactionClient) => Promise<T>) {
  return withTeamRoleLock(teamId, runningUserId, [TEAM_MEMBER_ROLE_ADMIN], operation);
}

async function withLoginConfigurationLock<T>(teamId: string, userId: string, operation: (tx: Prisma.TransactionClient) => Promise<T>) {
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
    return await tx.team
      .update({
        select: selectTeamWithRelated(),
        where: { id: teamId },
        data: { name: payload.name, updatedById: runningUserId },
      })
      .then((team) => toTeamUserFacing(team, runningUserId));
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
    const previousLoginConfig = await tx.loginConfiguration.findUnique({
      where: { teamId },
      select: {
        requireMfa: true,
        allowIdentityLinking: true,
        autoAddToTeam: true,
        allowedMfaMethods: true,
        allowedProviders: true,
        ssoRequireMfa: true,
        ssoEnabled: true,
        ssoProvider: true,
        samlConfiguration: { select: { id: true } },
        oidcConfiguration: { select: { id: true } },
      },
    });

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
    const { id: loginConfigId } = await tx.loginConfiguration.upsert({
      select: { id: true },
      where: { teamId },
      create: { ...data, teamId, createdById: runningUserId },
      update: data,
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
  isSsoMfaNewlyRequired = false,
}: {
  teamId: string;
  /** Limits the check to these members, otherwise every member of the team is checked */
  userIds?: string[];
  skipUserIds?: string[];
  /** Browser session to leave signed in. The user's other sessions and device tokens are still checked */
  exceptSessionId?: string;
  /**
   * The team just started requiring MFA for SSO. Until now an SSO login was never asked for a second factor, so a
   * factor on the user's account says nothing about their current SSO sessions and does not keep them signed in.
   */
  isSsoMfaNewlyRequired?: boolean;
}): Promise<number> {
  const team = await prisma.team.findFirstOrThrow({
    select: {
      loginConfig: {
        select: {
          allowedMfaMethods: true,
          allowedProviders: true,
          requireMfa: true,
          ssoRequireMfa: true,
          ssoEnabled: true,
          ssoProvider: true,
          ssoBypassEnabled: true,
          ssoBypassEnabledRoles: true,
        },
      },
      members: {
        select: {
          userId: true,
          role: true,
          user: {
            select: {
              authFactors: { select: { type: true, enabled: true } },
            },
          },
        },
        where: { userId: { in: onlyUserIds, notIn: skipUserIds || [] } },
      },
    },
    where: { id: teamId },
  });

  if (!team.loginConfig) {
    return 0;
  }

  const { loginConfig, members } = team;

  const userIds = members.map(({ userId }) => userId);
  if (userIds.length === 0) {
    return 0;
  }

  const [sessions, externalTokens] = await Promise.all([
    prisma.sessions.findMany({ where: { userId: { in: userIds } } }).then((rows) =>
      rows.map((session) => ({
        ...session,
        sess: session.sess as unknown as SessionData,
      })),
    ),
    prisma.webExtensionToken.findMany({
      select: { id: true, userId: true, tokenHash: true, provider: true, emailMfaVerified: true },
      where: { userId: { in: userIds } },
    }),
  ]);

  const membersByUserId = new Map(
    members.map((member) => [
      member.userId,
      { role: member.role, hasAllowedFactor: hasAllowedMfaFactor(loginConfig, member.user.authFactors) },
    ]),
  );
  const violatesPolicy = (userId: string | null, session: { provider?: unknown; emailMfaVerified?: boolean }) => {
    const member = userId ? membersByUserId.get(userId) : undefined;
    const isSsoSession = typeof session.provider === 'string' && session.provider.toUpperCase() === loginConfig.ssoProvider;
    return (
      !member ||
      !isSessionAllowedByLoginConfig(loginConfig, {
        ...member,
        hasAllowedFactor: member.hasAllowedFactor && !(isSsoMfaNewlyRequired && isSsoSession),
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
    await prisma.sessions.deleteMany({ where: { sid: { in: Array.from(sessionsToRevoke) } } });
    sessionsToRevoke.forEach((sessionId) => notifySessionsRevoked({ type: 'session', sessionId }));
  }

  let revokedTokenCount = 0;
  if (tokensToRevoke.length > 0) {
    // A concurrent sign-in upserts a new token under the same id. Match the version we evaluated
    // and notify only devices returned by the conditional delete.
    const deleted = await prisma.$queryRaw<Array<{ userId: string; deviceId: string }>>`
      DELETE FROM "web_extension_token" AS token
      USING unnest(${tokensToRevoke.map(({ id }) => id)}::uuid[], ${tokensToRevoke.map(({ tokenHash }) => tokenHash)}::text[]) AS candidate(id, hash)
      WHERE token.id = candidate.id AND token."tokenHash" = candidate.hash
      RETURNING token."userId", token."deviceId"
    `;
    revokedTokenCount = deleted.length;
    logger.info(`Revoked ${revokedTokenCount} external tokens for team ${teamId} that violate login configuration`);
    deleted.forEach(({ userId, deviceId }) => notifySessionsRevoked({ type: 'device', userId, deviceId }));
  }

  if (loginConfig.requireMfa || (loginConfig.ssoEnabled && loginConfig.ssoRequireMfa)) {
    const userIdsMissingMfa = userIds.filter((id) => !membersByUserId.get(id)?.hasAllowedFactor);
    if (userIdsMissingMfa.length > 0) {
      await prisma.rememberedDevice.deleteMany({ where: { userId: { in: userIdsMissingMfa } } });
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
  tx: Prisma.TransactionClient,
  { teamId, userId, nextRole, nextStatus }: { teamId: string; userId: string; nextRole?: Maybe<string>; nextStatus?: Maybe<string> },
): Promise<void> {
  const current = await tx.teamMember.findUnique({
    select: { role: true, status: true },
    where: { teamId_userId: { teamId, userId } },
  });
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

  const otherActiveAdmins = await tx.teamMember.count({
    where: { teamId, role: TEAM_MEMBER_ROLE_ADMIN, status: TEAM_MEMBER_STATUS_ACTIVE, userId: { not: userId } },
  });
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
  tx: Prisma.TransactionClient,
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
    const current = await tx.teamMember.findUniqueOrThrow({
      select: { role: true, status: true, accessProfileId: true, user: { select: { email: true } } },
      where: { teamId_userId: { teamId, userId } },
    });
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
    const updated = await tx.teamMember.update({
      select: SELECT_TEAM_MEMBER,
      where: { teamId_userId: { teamId, userId } },
      data: { ...TeamMemberUpdateRequestSchema.parse(data), updatedById: runningUserId },
    });
    // From the locked read, so the audit log describes what this write actually replaced
    return {
      updatedTeamMember: updated,
      previousMember: { role: current.role, accessProfileId: current.accessProfileId, email: current.user.email },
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
    const current = await tx.teamMember.findUniqueOrThrow({
      select: SELECT_TEAM_MEMBER,
      where: { teamId_userId: { teamId, userId } },
    });
    await authorizeTeamChange(tx, teamId, runningUserId, current.role, { role });
    if (isOwnTeamRoleChange({ actorUserId: runningUserId, targetUserId: userId, currentRole: current.role, requestedRole: role })) {
      throw new NotAllowedError('You cannot change your own role');
    }
    const previousMember = { role: current.role, status: current.status, email: current.user.email };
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
    const updated = await tx.teamMember.update({
      select: SELECT_TEAM_MEMBER,
      where: { teamId_userId: { teamId, userId } },
      data: { status, role: nextRole, updatedById: runningUserId },
    });
    return { teamMember: TeamMemberSchema.parse(updated), previousMember };
  });
}

async function assertAccessProfileBelongsToTeam(
  tx: Prisma.TransactionClient,
  { teamId, accessProfileId }: { teamId: string; accessProfileId: string },
): Promise<void> {
  const accessProfile = await tx.teamAccessProfile.findFirst({ select: { id: true }, where: { id: accessProfileId, teamId } });
  if (!accessProfile) {
    throw new NotFoundError('The selected access profile does not exist. Refresh and try again.');
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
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
        await tx.teamAccessProfile.updateMany({
          where: { teamId, isDefault: true },
          data: { isDefault: false, version: { increment: 1 } },
        });
      }
      const accessProfile = await tx.teamAccessProfile.create({
        select: selectAccessProfile(),
        data: { ...toAccessProfileData(request), teamId, createdById: runningUserId, updatedById: runningUserId },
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
      const previousAccessProfile = await tx.teamAccessProfile.findFirst({ select: selectAccessProfile(), where: { id, teamId } });
      if (!previousAccessProfile) {
        throw new NotFoundError('Access profile not found');
      }
      // The save replaces the whole profile, so one that started from an older version would undo the newer change
      if (request.version !== undefined && request.version !== previousAccessProfile.version) {
        throw new NotAllowedError('This access profile was modified by another admin. Refresh and try again.');
      }
      if (request.isDefault) {
        await tx.teamAccessProfile.updateMany({
          where: { teamId, isDefault: true, id: { not: id } },
          data: { isDefault: false, version: { increment: 1 } },
        });
      }
      const accessProfile = await tx.teamAccessProfile.update({
        select: selectAccessProfile(),
        where: { id },
        // The version lets clients that cached the policy notice the change on their next heartbeat or verify
        data: { ...toAccessProfileData(request), version: { increment: 1 }, updatedById: runningUserId },
      });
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
    const existing = await tx.teamAccessProfile.findFirst({ select: selectAccessProfile(), where: { id, teamId } });
    if (!existing) {
      throw new NotFoundError('Access profile not found');
    }
    const isInUse = existing._count.members > 0 || existing._count.invitations > 0;
    if (isInUse && reassignToAccessProfileId === undefined) {
      throw new UserFacingError('This access profile is still assigned. Choose which profile its members and invitations should move to.');
    }
    if (reassignToAccessProfileId === id) {
      throw new UserFacingError('Members cannot be moved to the profile that is being deleted.');
    }
    if (reassignToAccessProfileId) {
      await assertAccessProfileBelongsToTeam(tx, { teamId, accessProfileId: reassignToAccessProfileId });
    }

    const reassignedMembers = await tx.teamMember.findMany({ select: { userId: true }, where: { teamId, accessProfileId: id } });
    const nextAccessProfileId = reassignToAccessProfileId ?? null;
    if (reassignedMembers.length) {
      await tx.teamMember.updateMany({
        where: { teamId, accessProfileId: id },
        data: { accessProfileId: nextAccessProfileId, updatedById: runningUserId },
      });
    }
    const { count: reassignedInvitationCount } = await tx.teamMemberInvitation.updateMany({
      where: { teamId, accessProfileId: id },
      data: { accessProfileId: nextAccessProfileId, updatedById: runningUserId },
    });
    await tx.teamAccessProfile.delete({ where: { id } });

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
  return await prisma.teamBillingAccount.upsert({
    create: { teamId, customerId },
    update: {},
    where: { teamId },
  });
}

/** The subset of `customerIds` that bill a team, whatever the customer's Stripe metadata says */
export async function findTeamBillingCustomerIds(customerIds: string[]): Promise<Set<string>> {
  const billingAccounts = await prisma.teamBillingAccount.findMany({
    where: { customerId: { in: customerIds } },
    select: { customerId: true },
  });
  return new Set(billingAccounts.map(({ customerId }) => customerId));
}

export async function getTeamInvitations({ teamId }: { teamId: string }) {
  return await prisma.teamMemberInvitation
    .findMany({
      select: INVITE_SELECT,
      where: { teamId, ...listedInvitationFilter() },
    })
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
  tx: Prisma.TransactionClient,
  { teamId, excludeInvitationId }: { teamId: string; excludeInvitationId?: string },
): Promise<void> {
  const pendingSeatlessInvitationCount = await tx.teamMemberInvitation.count({
    where: {
      teamId,
      role: { notIn: Array.from(BILLABLE_ROLES) },
      expiresAt: { gte: new Date() },
      ...(excludeInvitationId ? { id: { not: excludeInvitationId } } : {}),
    },
  });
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
    const existingTeamMemberCount = await tx.teamMember.count({
      where: { user: { email } },
    });

    if (existingTeamMemberCount > 0) {
      throw new UserFacingError(`User with email ${email} is already a member of another team.`);
    }

    const existingInvitationCount = await tx.teamMemberInvitation.count({
      where: { teamId, email, expiresAt: { gte: endOfDay(new Date()) } },
    });

    if (existingInvitationCount > 0) {
      throw new UserFacingError(
        `An invitation for ${email} already exists for this team. Revoke the existing invitation before creating a new one.`,
      );
    }

    // Clear stale invitations for this email before counting so the one being replaced does not hold
    // a seat against its own replacement; the delete rolls back with the transaction when no seat is free.
    await tx.teamMemberInvitation.deleteMany({
      where: { teamId, email },
    });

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

    return tx.teamMemberInvitation.create({
      select: INVITE_SELECT,
      data: {
        teamId,
        email,
        createdById: runningUserId,
        updatedById: runningUserId,
        role,
        expiresAt: addDays(new Date(), TEAM_INVITE_EXPIRES_DAYS),
        accessProfileId,
        lastSentAt: new Date(),
      },
    });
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
    const existingInvitation = await tx.teamMemberInvitation.findFirst({
      select: { email: true, role: true, accessProfileId: true, expiresAt: true },
      where: { id, teamId },
    });
    if (!existingInvitation) {
      throw new NotFoundError(`No existing invitation found with id ${id}.`);
    }
    // Someone who joined a team in the meantime (e.g. through SSO) must not be sent an invitation that
    // reserves a second seat for them
    const inviteeMembership = await tx.teamMember.findFirst({
      select: { teamId: true },
      where: { user: { email: existingInvitation.email } },
    });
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
    const result = await tx.teamMemberInvitation.updateMany({
      where: { id, teamId, role: expectedRole },
      data: {
        // Only write role/profile if the caller provided an explicit value; otherwise leave them untouched.
        ...(request.role ? { role: request.role } : {}),
        ...(request.accessProfileId !== undefined ? { accessProfileId: request.accessProfileId } : {}),
        expiresAt: addDays(new Date(), TEAM_INVITE_EXPIRES_DAYS),
        lastSentAt: new Date(),
        updatedById: runningUserId,
      },
    });

    if (result.count === 0) {
      const stillExists = await tx.teamMemberInvitation.findFirst({ select: { id: true }, where: { teamId, id } });
      if (!stillExists) {
        throw new NotFoundError(`No existing invitation found with id ${id}.`);
      }
      throw new NotAllowedError('This invitation was modified by another admin. Refresh and try again.');
    }

    // Read-back after the compare-and-set. Using findFirst (not findFirstOrThrow) so a concurrent
    // cancelInvitation that deletes the row between our successful UPDATE and this SELECT does not
    // surface as a 500 — it becomes the same "modified concurrently" 403 as the role-mismatch path.
    const updated = await tx.teamMemberInvitation.findFirst({ select: INVITE_SELECT, where: { id } });
    if (!updated) {
      throw new NotAllowedError('This invitation was modified by another admin. Refresh and try again.');
    }
    return { ...updated, previousAccessProfileId: existingInvitation.accessProfileId };
  });
}

export async function findTeamInvitationById({ id, teamId }: { id: string; teamId: string }) {
  const existingInvitation = await prisma.teamMemberInvitation.findFirst({
    select: { id: true, email: true, role: true, accessProfileId: true, expiresAt: true, lastSentAt: true },
    where: { teamId, id },
  });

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
  const user = await prisma.user.findUniqueOrThrow({
    select: {
      id: true,
      email: true,
      hasPasswordSet: true,
      authFactors: {
        select: {
          enabled: true,
          type: true,
        },
        where: { enabled: true, type: { not: 'email' } },
      },
      identities: {
        select: {
          provider: true,
        },
      },
    },
    where: { id: userProfileSession.id },
  });
  const existingInvitation = await prisma.teamMemberInvitation.findFirst({
    select: {
      ...INVITE_SELECT,
      team: {
        select: {
          id: true,
          name: true,
          loginConfig: {
            select: {
              allowedMfaMethods: true,
              allowedProviders: true,
              allowIdentityLinking: true,
              autoAddToTeam: true,
              domains: true,
              requireMfa: true,
              ssoRequireMfa: true,
              ssoProvider: true,
              ssoEnabled: true,
              ssoJitProvisioningEnabled: true,
              ssoBypassEnabled: true,
              ssoBypassEnabledRoles: true,
            },
          },
        },
      },
    },
    where: { teamId, email: user.email, token, expiresAt: { gte: new Date() } },
  });

  if (!existingInvitation) {
    throw new NotFoundError(`Invitation Not Found.`);
  }

  const loginConfig = existingInvitation.team.loginConfig;
  return {
    ...existingInvitation,
    user,
    team: {
      ...existingInvitation.team,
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
  tx: Prisma.TransactionClient,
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
    const result = await tx.teamMemberInvitation.deleteMany({
      where: { id, teamId, role: expectedRole },
    });

    if (result.count === 0) {
      const stillExists = await tx.teamMemberInvitation.findFirst({ select: { id: true }, where: { teamId, id } });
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
  const loginConfig = await prisma.loginConfiguration.findUnique({
    where: { teamId },
    select: {
      ssoEnabled: true,
      ssoProvider: true,
      samlConfiguration: { select: { id: true, idpCertificateExpiresAt: true } },
    },
  });

  const samlConfiguration = loginConfig?.samlConfiguration;
  if (!loginConfig?.ssoEnabled || loginConfig.ssoProvider !== 'SAML' || !samlConfiguration?.idpCertificateExpiresAt) {
    return null;
  }

  return { configId: samlConfiguration.id, expiresAt: samlConfiguration.idpCertificateExpiresAt };
}

export async function getSsoConfiguration(teamId: string): Promise<LoginConfigurationWithCallbacks> {
  const loginConfig = await prisma.loginConfiguration.findUnique({
    where: { teamId },
    select: {
      id: true,
      ssoProvider: true,
      ssoEnabled: true,
      ssoJitProvisioningEnabled: true,
      ssoBypassEnabled: true,
      ssoBypassEnabledRoles: true,
      ssoRequireMfa: true,
      samlConfiguration: true,
      oidcConfiguration: true,
    },
  });

  if (!loginConfig) {
    throw new NotFoundError('Login configuration not found');
  }

  const { callbackUrls } = resolveSamlIdentifiers(teamId);

  return LoginConfigurationWithCallbacksSchema.parse({
    ...loginConfig,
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
    const loginConfig = await tx.loginConfiguration.findUnique({
      where: { teamId },
      select: {
        id: true,
        ssoEnabled: true,
        ssoProvider: true,
        samlConfiguration: true,
      },
    });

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
      await tx.samlConfiguration.update({
        where: { loginConfigId: loginConfig.id },
        data: { ...samlData, idpCertificateExpiresAt, ...notificationSchedule },
      });
    } else {
      // Create new
      await tx.samlConfiguration.create({
        data: {
          ...samlData,
          idpCertificateExpiresAt,
          ...notificationSchedule,
          loginConfigId: loginConfig.id,
        },
      });
    }

    // Update LoginConfiguration to set SAML as the provider
    await tx.loginConfiguration.update({
      where: { id: loginConfig.id },
      data: {
        ssoProvider: 'SAML',
        updatedById: userId,
      },
    });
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
    const loginConfig = await tx.loginConfiguration.findUnique({
      where: { teamId },
      select: {
        id: true,
        ssoEnabled: true,
        ssoProvider: true,
        oidcConfiguration: true,
      },
    });

    if (!loginConfig) {
      throw new NotFoundError('Login configuration not found');
    }

    const previousOidcConfig = loginConfig.oidcConfiguration;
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
      await tx.oidcConfiguration.update({
        where: { loginConfigId: loginConfig.id },
        data: oidcData,
      });
    } else {
      if (!oidcData.clientSecret) {
        throw new UserFacingError('Client secret is required for new OIDC configuration');
      }
      // Create new
      await tx.oidcConfiguration.create({
        data: {
          ...oidcData,
          clientSecret: oidcData.clientSecret,
          loginConfigId: loginConfig.id,
        },
      });
    }

    // Update LoginConfiguration to set OIDC as the provider
    await tx.loginConfiguration.update({
      where: { id: loginConfig.id },
      data: {
        ssoProvider: 'OIDC',
        updatedById: userId,
      },
    });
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
    const loginConfig = await tx.loginConfiguration.findUnique({
      where: { teamId },
      select: {
        id: true,
        ssoProvider: true,
        ssoEnabled: true,
        ssoJitProvisioningEnabled: true,
        ssoBypassEnabled: true,
        ssoBypassEnabledRoles: true,
        ssoRequireMfa: true,
        allowedProviders: true,
        samlConfiguration: { select: { id: true } },
        oidcConfiguration: { select: { id: true } },
      },
    });

    if (!loginConfig) {
      throw new NotFoundError('Login configuration not found');
    }

    const previousSettings = {
      ssoEnabled: loginConfig.ssoEnabled,
      ssoJitProvisioningEnabled: loginConfig.ssoJitProvisioningEnabled,
      ssoBypassEnabled: loginConfig.ssoBypassEnabled,
      ssoBypassEnabledRoles: loginConfig.ssoBypassEnabledRoles as string[],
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

    await tx.loginConfiguration.update({
      where: { id: loginConfig.id },
      data: {
        ssoEnabled: data.ssoEnabled,
        ssoJitProvisioningEnabled: data.ssoJitProvisioningEnabled,
        ssoBypassEnabled: data.ssoBypassEnabled,
        ssoBypassEnabledRoles: data.ssoBypassEnabledRoles,
        updatedById: userId,
      },
    });
    return { previousSettings };
  });

  return { previousSettings, result: await getSsoConfiguration(teamId) };
}

export async function deleteSamlConfiguration(teamId: string, userId: string) {
  return withLoginConfigurationLock(teamId, userId, async (tx) => {
    const loginConfig = await tx.loginConfiguration.findUnique({
      where: { teamId },
      select: {
        id: true,
        ssoEnabled: true,
        ssoProvider: true,
        allowedProviders: true,
        samlConfiguration: {
          select: { id: true, idpEntityId: true, idpCertificateExpiresAt: true },
        },
      },
    });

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
    const { count: affectedIdentitiesCount } = await tx.authIdentity.deleteMany({
      where: { samlConfigurationId: deletedConfig.id },
    });

    await tx.samlConfiguration.delete({
      where: { id: deletedConfig.id },
    });

    if (isActiveProvider) {
      await tx.loginConfiguration.update({
        where: { id: loginConfig.id },
        data: {
          ssoProvider: 'NONE',
          ssoEnabled: false,
          updatedById: userId,
        },
      });
    }

    return { deletedConfig, affectedIdentitiesCount, isActiveSsoProviderChanged: isActiveProvider && loginConfig.ssoEnabled };
  });
}

export async function deleteOidcConfiguration(teamId: string, userId: string) {
  return withLoginConfigurationLock(teamId, userId, async (tx) => {
    const loginConfig = await tx.loginConfiguration.findUnique({
      where: { teamId },
      select: {
        id: true,
        ssoEnabled: true,
        ssoProvider: true,
        allowedProviders: true,
        oidcConfiguration: {
          select: { id: true, issuer: true, clientId: true },
        },
      },
    });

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
    const { count: affectedIdentitiesCount } = await tx.authIdentity.deleteMany({
      where: { oidcConfigurationId: deletedConfig.id },
    });

    await tx.oidcConfiguration.delete({
      where: { id: deletedConfig.id },
    });

    if (isActiveProvider) {
      await tx.loginConfiguration.update({
        where: { id: loginConfig.id },
        data: {
          ssoProvider: 'NONE',
          ssoEnabled: false,
          updatedById: userId,
        },
      });
    }

    return { deletedConfig, affectedIdentitiesCount, isActiveSsoProviderChanged: isActiveProvider && loginConfig.ssoEnabled };
  });
}

export const hasVerifiedDomain = async (teamId: string) => {
  return prisma.domainVerification
    .count({ where: { teamId, status: TeamVerificationStatusSchema.enum.VERIFIED } })
    .then((count) => count > 0);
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
      const existing = await tx.domainVerification.findUnique({ where: { domain } });

      if (existing && existing.teamId === teamId) {
        // Demoting a VERIFIED domain would leave it listed in LoginConfiguration.domains while no longer verified
        if (existing.status === TeamVerificationStatusSchema.enum.VERIFIED) {
          return existing;
        }
        // The status predicate makes the re-issue conditional on the claim still being PENDING when the write
        // lands. A concurrent verify can commit VERIFIED (and list the domain in LoginConfiguration.domains) after
        // the read above; an unconditional update would then write PENDING back over it.
        const reissued = await tx.domainVerification.updateMany({
          where: { id: existing.id, teamId, status: pendingStatus },
          data: { verificationCode, status: pendingStatus, verifiedAt: null, expiresAt },
        });
        const current = await tx.domainVerification.findUnique({ where: { id: existing.id, teamId } });
        if (!current || (reissued.count === 0 && current.status !== TeamVerificationStatusSchema.enum.VERIFIED)) {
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
        const released = await tx.domainVerification.deleteMany({
          where: { id: existing.id, status: pendingStatus, expiresAt: { lte: now } },
        });
        if (released.count === 0) {
          throw new UserFacingError(DOMAIN_CLAIM_UNAVAILABLE_MESSAGE);
        }
      }

      return tx.domainVerification.create({
        data: { teamId, domain, verificationCode, status: pendingStatus, expiresAt },
      });
    }).then((item) => DomainVerificationSchema.parse(item));
  } catch (ex) {
    if (isUniqueConstraintError(ex)) {
      throw new UserFacingError(DOMAIN_CLAIM_UNAVAILABLE_MESSAGE);
    }
    throw ex;
  }
};

export const getDomainVerification = async (teamId: string, domainId: string) => {
  const verification = await prisma.domainVerification.findUnique({
    where: { id: domainId, teamId },
  });

  if (!verification) {
    return null;
  }

  return DomainVerificationSchema.parse(verification);
};

export const verifyDomainVerification = async (teamId: string, domainId: string, userId: string, verifiedCode: string) => {
  return withLoginConfigurationLock(teamId, userId, async (tx) => {
    const existing = await tx.domainVerification.findUnique({ where: { id: domainId, teamId } });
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

    const verification = await tx.domainVerification.update({
      where: { id: domainId, teamId },
      data: { status: 'VERIFIED', verifiedAt: new Date() },
    });

    // Update login configuration with verified domains
    const domains = await tx.domainVerification
      .findMany({
        where: { teamId, status: TeamVerificationStatusSchema.enum.VERIFIED },
      })
      .then((items) => items.map((item) => item.domain));

    await tx.loginConfiguration.update({
      where: { teamId },
      data: { domains },
    });
    return verification;
  }).then((items) => DomainVerificationSchema.parse(items));
};

/** SSO sign in only accepts addresses on a verified domain, so without one these roles have no way to sign in */
async function isAnyRoleDependentOnSso(tx: Prisma.TransactionClient, teamId: string) {
  const loginConfig = await tx.loginConfiguration.findUnique({
    select: { ssoEnabled: true, ssoProvider: true, ssoBypassEnabled: true, ssoBypassEnabledRoles: true, allowedProviders: true },
    where: { teamId },
  });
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
    const record = await tx.domainVerification.findUnique({
      where: { id: domainId, teamId },
    });

    if (!record) {
      throw new NotFoundError('Domain verification record not found');
    }

    await tx.domainVerification.delete({
      where: { id: domainId, teamId },
    });

    // Update login configuration with verified domains
    const domains = await tx.domainVerification
      .findMany({
        where: { teamId, status: TeamVerificationStatusSchema.enum.VERIFIED },
      })
      .then((items) => items.map((item) => item.domain));

    const isLastVerifiedDomain = record.status === TeamVerificationStatusSchema.enum.VERIFIED && domains.length === 0;
    if (isLastVerifiedDomain && (await isAnyRoleDependentOnSso(tx, teamId))) {
      throw new UserFacingError(
        'Cannot delete the last verified domain because team members need it to sign in with SSO. Verify another domain or turn off SSO first.',
      );
    }

    await tx.loginConfiguration.update({
      where: { teamId },
      data: { domains },
    });

    return DomainVerificationSchema.parse(record);
  });
};

/**
 * Look up the userId associated with a session. Used for audit logging before session deletion.
 */
export const getSessionUserId = async (sessionId: string): Promise<string | null> => {
  const session = await prisma.sessions.findUnique({
    where: { sid: sessionId },
    select: { userId: true },
  });
  return session?.userId ?? null;
};

export const getDomainVerifications = async (teamId: string) => {
  return prisma.domainVerification
    .findMany({
      where: { teamId },
      orderBy: { createdAt: 'desc' },
    })
    .then((items) => DomainVerificationSchema.array().parse(items));
};
