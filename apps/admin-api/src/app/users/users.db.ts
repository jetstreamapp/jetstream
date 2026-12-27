import { PaginatedResult, UserDetail, UserListItem, UserListQuery, UserPlanFilter, UserWebSessionItem } from '@jetstream/admin/types';
import { prisma } from '@jetstream/api-config';
import { Contract, escapeLikePattern } from '@jetstream/prisma';
import { TEAM_MEMBER_STATUS_ACTIVE, TEAM_STATUS_ACTIVE } from '@jetstream/types';
import { and, ModelAccessor, or } from '@prisma/orm-postgres/orm-client';
import { z } from 'zod';
import { getUserFeatureFlagStatuses } from '../feature-flags/feature-flags.service';
import { NotFoundError } from '../utils/route.utils';
import {
  ENTITLEMENT_FIELDS,
  findAuditLogs,
  SUBSCRIPTION_FIELDS,
  toEntitlementFlags,
  toIsoString,
  toSubscriptionItem,
  userAuditLogWhere,
} from '../utils/serializers';

/** Subscription rows only exist for current Stripe subscriptions; INCOMPLETE ones have not been paid yet */
const PERSONAL_PLAN_SUBSCRIPTION_STATUSES = ['ACTIVE', 'TRIALING'];
const RECENT_ACTIVITY_LIMIT = 50;

type UserAccessor = ModelAccessor<Contract, 'User', 'public'>;

function isActiveTeamMembership(membership: ModelAccessor<Contract, 'TeamMember', 'public'>) {
  return and(
    membership.status.eq(TEAM_MEMBER_STATUS_ACTIVE),
    membership.team.some((team) => team.status.eq(TEAM_STATUS_ACTIVE)),
  );
}

function isPersonalPlanSubscription(subscription: ModelAccessor<Contract, 'Subscription', 'public'>) {
  return subscription.status.in(PERSONAL_PLAN_SUBSCRIPTION_STATUSES);
}

const USER_PLAN_FILTERS = {
  TEAM: (user: UserAccessor) => user.teamMembership.some(isActiveTeamMembership),
  PRO: (user: UserAccessor) => user.subscriptions.some(isPersonalPlanSubscription),
  FREE: (user: UserAccessor) => and(user.teamMembership.none(isActiveTeamMembership), user.subscriptions.none(isPersonalPlanSubscription)),
} satisfies Record<UserPlanFilter, unknown>;

function matchesUserSearch(user: UserAccessor, query: string) {
  const pattern = `%${escapeLikePattern(query)}%`;
  const conditions = [
    user.email.ilike(pattern),
    user.name.ilike(pattern),
    user.billingAccount.some((billingAccount) => billingAccount.customerId.eq(query)),
  ];
  if (z.guid().safeParse(query).success) {
    conditions.push(user.id.eq(query));
  }
  return or(...conditions);
}

function buildUserOrderBy({ sort, direction }: Pick<UserListQuery, 'sort' | 'direction'>) {
  // Users who never logged in sort after everyone else in either direction; id keeps pages stable on ties
  // The method is picked by comparison rather than by name, so request input never selects what gets called
  const isAscending = direction === 'asc';
  const primary =
    sort === 'lastLoggedIn'
      ? (user: UserAccessor) => (isAscending ? user.lastLoggedIn.asc({ nulls: 'last' }) : user.lastLoggedIn.desc({ nulls: 'last' }))
      : (user: UserAccessor) => (isAscending ? user.createdAt.asc() : user.createdAt.desc());
  return [primary, (user: UserAccessor) => user.id.asc()];
}

export async function searchUsers({ query, plan, sort, direction, page, pageSize }: UserListQuery): Promise<PaginatedResult<UserListItem>> {
  const filteredUsers = prisma.orm.public.User.with((users) => !!query && users.where((user) => matchesUserSearch(user, query))).with(
    (users) => !!plan && users.where(USER_PLAN_FILTERS[plan]),
  );

  const [users, { total }] = await Promise.all([
    filteredUsers
      .orderBy(buildUserOrderBy({ sort, direction }))
      .offset((page - 1) * pageSize)
      .limit(pageSize)
      .select('id', 'email', 'name', 'emailVerified', 'createdAt', 'lastLoggedIn', 'lockedUntil')
      .include('teamMembership', (membership) =>
        membership.select('role', 'status').include('team', (team) => team.select('id', 'name', 'status', 'billingStatus')),
      )
      .include('subscriptions', (subscriptions) => subscriptions.where(isPersonalPlanSubscription).count())
      .all(),
    filteredUsers.aggregate((aggregate) => ({ total: aggregate.count() })),
  ]);

  const items = users.map(({ id, email, name, emailVerified, createdAt, lastLoggedIn, lockedUntil, teamMembership, subscriptions }) => ({
    id,
    email,
    name,
    emailVerified,
    createdAt: createdAt.toISOString(),
    lastLoggedIn: toIsoString(lastLoggedIn),
    lockedUntil: toIsoString(lockedUntil),
    teamId: teamMembership?.team?.id ?? null,
    teamName: teamMembership?.team?.name ?? null,
    teamRole: teamMembership?.role ?? null,
    isActiveTeamMember: teamMembership?.status === TEAM_MEMBER_STATUS_ACTIVE && teamMembership.team?.status === TEAM_STATUS_ACTIVE,
    teamBillingStatus: teamMembership?.team?.billingStatus ?? null,
    hasPersonalSubscription: subscriptions > 0,
  }));

  return { items, total, page, pageSize };
}

const SessionJsonSchema = z
  .object({
    provider: z.string().nullish(),
    ipAddress: z.string().nullish(),
    userAgent: z.string().nullish(),
    loginTime: z.number().nullish(),
  })
  .loose();

/** Session rows hold express-session JSON; only the descriptive fields are returned, never the sid or tokens */
async function getWebSessions(userId: string): Promise<UserWebSessionItem[]> {
  const sessions = await prisma.orm.public.sessions
    .where({ userId })
    .where((session) => session.expire.gt(new Date()))
    .orderBy((session) => session.createdAt.desc())
    .select('sess', 'expire', 'createdAt')
    .all();
  return sessions.map(({ sess, expire, createdAt }) => {
    const parsed = SessionJsonSchema.safeParse(sess);
    const session = parsed.success ? parsed.data : {};
    return {
      createdAt: toIsoString(createdAt),
      expiresAt: expire.toISOString(),
      provider: session.provider ?? null,
      ipAddress: session.ipAddress ?? null,
      userAgent: session.userAgent ?? null,
      loginTime: session.loginTime ? new Date(session.loginTime).toISOString() : null,
    };
  });
}

export async function getUserDetail(userId: string): Promise<UserDetail> {
  const user = await prisma.orm.public.User.where({ id: userId })
    .select(
      'id',
      'email',
      'name',
      'emailVerified',
      'createdAt',
      'updatedAt',
      'lastLoggedIn',
      'lockedUntil',
      'failedLoginAttempts',
      'forcePasswordReset',
      'hasPasswordSet',
    )
    .include('identities', (identities) => identities.select('provider', 'email', 'isPrimary', 'createdAt'))
    // `secret` is deliberately not selected
    .include('authFactors', (authFactors) => authFactors.select('type', 'enabled'))
    .include('teamMembership', (membership) => membership.select('role', 'status').include('team', (team) => team.select('id', 'name')))
    .include('billingAccount', (billingAccount) => billingAccount.select('customerId', 'manualBilling'))
    .include('subscriptions', (subscriptions) =>
      subscriptions.select(...SUBSCRIPTION_FIELDS).orderBy((subscription) => subscription.createdAt.desc()),
    )
    .include('entitlements', (entitlements) => entitlements.select(...ENTITLEMENT_FIELDS))
    // tokenHash is deliberately not selected
    .include('webExtensionTokens', (tokens) =>
      tokens
        .where((token) => token.expiresAt.gt(new Date()))
        .orderBy((token) => token.createdAt.desc())
        .select('id', 'source', 'platform', 'appVersion', 'ipAddress', 'createdAt', 'expiresAt'),
    )
    .include('loginActivity', (loginActivity) =>
      loginActivity
        .orderBy((activity) => activity.createdAt.desc())
        .limit(RECENT_ACTIVITY_LIMIT)
        .select('id', 'action', 'method', 'success', 'errorMessage', 'ipAddress', 'userAgent', 'createdAt'),
    )
    .include('salesforceOrgs', (salesforceOrgs) => salesforceOrgs.count())
    .first();

  if (!user) {
    throw new NotFoundError(`User ${userId} not found`);
  }

  const [webSessions, featureFlags, auditLogs] = await Promise.all([
    getWebSessions(userId),
    getUserFeatureFlagStatuses(userId),
    findAuditLogs(userAuditLogWhere(userId, user.billingAccount?.customerId), RECENT_ACTIVITY_LIMIT),
  ]);
  const { teamMembership } = user;

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    emailVerified: user.emailVerified,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
    lastLoggedIn: toIsoString(user.lastLoggedIn),
    lockedUntil: toIsoString(user.lockedUntil),
    failedLoginAttempts: user.failedLoginAttempts,
    forcePasswordReset: user.forcePasswordReset,
    hasPasswordSet: user.hasPasswordSet,
    identities: user.identities.map(({ provider, email, isPrimary, createdAt }) => ({
      provider,
      email: email ?? null,
      isPrimary,
      createdAt: createdAt.toISOString(),
    })),
    authFactors: user.authFactors,
    teamMembership: teamMembership?.team
      ? { teamId: teamMembership.team.id, teamName: teamMembership.team.name, role: teamMembership.role, status: teamMembership.status }
      : null,
    billingAccount: user.billingAccount,
    subscriptions: user.subscriptions.map(toSubscriptionItem),
    entitlements: toEntitlementFlags(user.entitlements),
    featureFlags,
    salesforceOrgCount: user.salesforceOrgs,
    webSessions,
    externalSessions: user.webExtensionTokens.map(({ id, source, platform, appVersion, ipAddress, createdAt, expiresAt }) => ({
      id,
      source,
      platform: platform ?? null,
      appVersion: appVersion ?? null,
      ipAddress: ipAddress ?? null,
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    })),
    loginActivity: user.loginActivity.map(({ id, action, method, success, errorMessage, ipAddress, userAgent, createdAt }) => ({
      id,
      action,
      method: method ?? null,
      success,
      errorMessage: errorMessage ?? null,
      ipAddress: ipAddress ?? null,
      userAgent: userAgent ?? null,
      createdAt: createdAt.toISOString(),
    })),
    auditLogs,
  };
}
