import { PaginatedResult, PaginatedSearchQuery, TeamDetail, TeamListItem } from '@jetstream/admin/types';
import { prisma } from '@jetstream/api-config';
import { compactList, Contract, escapeLikePattern, requireRow } from '@jetstream/prisma';
import { BILLABLE_ROLES, TEAM_MEMBER_STATUS_ACTIVE } from '@jetstream/types';
import { ModelAccessor, or } from '@prisma/orm-postgres/orm-client';
import { z } from 'zod';
import { getTeamFeatureFlagStatuses } from '../feature-flags/feature-flags.service';
import { NotFoundError } from '../utils/route.utils';
import {
  ENTITLEMENT_FIELDS,
  findAuditLogs,
  SUBSCRIPTION_FIELDS,
  teamAuditLogWhere,
  toEntitlementFlags,
  toIsoString,
  toSubscriptionItem,
} from '../utils/serializers';

function matchesTeamSearch(team: ModelAccessor<Contract, 'Team', 'public'>, query: string) {
  const pattern = `%${escapeLikePattern(query)}%`;
  const conditions = [
    team.name.ilike(pattern),
    team.members.some((member) => member.user.some((user) => user.email.ilike(pattern))),
    team.billingAccount.some((billingAccount) => billingAccount.customerId.eq(query)),
  ];
  if (z.guid().safeParse(query).success) {
    conditions.push(team.id.eq(query));
  }
  return or(...conditions);
}

export async function searchTeams({ query, page, pageSize }: PaginatedSearchQuery): Promise<PaginatedResult<TeamListItem>> {
  const filteredTeams = prisma.orm.public.Team.with((teams) => !!query && teams.where((team) => matchesTeamSearch(team, query)));
  const [teams, { total }] = await Promise.all([
    filteredTeams
      .orderBy([(team) => team.createdAt.desc(), (team) => team.id.asc()])
      .offset((page - 1) * pageSize)
      .limit(pageSize)
      .select('id', 'name', 'status', 'billingStatus', 'createdAt')
      .include('billingAccount', (billingAccount) => billingAccount.select('customerId', 'manualBilling', 'licenseCountLimit'))
      .include('members', (members) => members.count())
      .all(),
    filteredTeams.aggregate((aggregate) => ({ total: aggregate.count() })),
  ]);

  const items = teams.map(({ id, name, status, billingStatus, createdAt, billingAccount, members }) => ({
    id,
    name,
    status,
    billingStatus,
    createdAt: createdAt.toISOString(),
    memberCount: members,
    customerId: billingAccount?.customerId ?? null,
    manualBilling: billingAccount?.manualBilling ?? false,
    licenseCountLimit: billingAccount?.licenseCountLimit ?? null,
  }));

  return { items, total, page, pageSize };
}

export async function getTeamDetail(teamId: string): Promise<TeamDetail> {
  const team = await prisma.orm.public.Team.where({ id: teamId })
    .select('id', 'name', 'status', 'billingStatus', 'createdAt', 'updatedAt')
    .include('billingAccount', (billingAccount) =>
      billingAccount.select(
        'customerId',
        'manualBilling',
        'licenseCountLimit',
        'seatQuantity',
        'includedSeats',
        'seatPeriodEnd',
        'pendingSeatQuantity',
        'pendingSeatEffectiveAt',
      ),
    )
    .include('subscriptions', (subscriptions) =>
      subscriptions.select(...SUBSCRIPTION_FIELDS).orderBy((subscription) => subscription.createdAt.desc()),
    )
    .include('entitlements', (entitlements) => entitlements.select(...ENTITLEMENT_FIELDS))
    .include('members', (members) =>
      members
        .orderBy((member) => member.createdAt.asc())
        .select('role', 'status', 'createdAt')
        .include('user', (user) => user.select('id', 'email', 'name', 'lastLoggedIn')),
    )
    .include('invitations', (invitations) =>
      invitations
        .orderBy((invitation) => invitation.createdAt.desc())
        .select('id', 'email', 'role', 'expiresAt', 'lastSentAt', 'createdAt'),
    )
    .include('loginConfig', (loginConfig) => loginConfig.select('domains', 'requireMfa', 'ssoProvider', 'ssoEnabled', 'autoAddToTeam'))
    // verificationCode is deliberately not selected
    .include('domainVerifications', (domainVerifications) =>
      domainVerifications
        .orderBy((domainVerification) => domainVerification.createdAt.asc())
        .select('id', 'domain', 'status', 'verifiedAt', 'createdAt'),
    )
    .first();

  if (!team) {
    throw new NotFoundError(`Team ${teamId} not found`);
  }

  const featureFlags = await getTeamFeatureFlagStatuses(teamId);
  const now = new Date();
  const { billingAccount, members, invitations, loginConfig } = team;

  return {
    id: team.id,
    name: team.name,
    status: team.status,
    billingStatus: team.billingStatus,
    createdAt: team.createdAt.toISOString(),
    updatedAt: team.updatedAt.toISOString(),
    billingAccount: billingAccount
      ? {
          ...billingAccount,
          seatPeriodEnd: toIsoString(billingAccount.seatPeriodEnd),
          pendingSeatEffectiveAt: toIsoString(billingAccount.pendingSeatEffectiveAt),
        }
      : null,
    subscriptions: team.subscriptions.map(toSubscriptionItem),
    entitlements: toEntitlementFlags(team.entitlements),
    featureFlags,
    seats: {
      used: members.filter(({ role, status }) => status === TEAM_MEMBER_STATUS_ACTIVE && BILLABLE_ROLES.has(role)).length,
      reserved: invitations.filter(({ role, expiresAt }) => BILLABLE_ROLES.has(role) && expiresAt >= now).length,
      limit: billingAccount?.licenseCountLimit ?? null,
    },
    members: members.map(({ role, status, createdAt, user }) => {
      const { id, email, name, lastLoggedIn } = requireRow(user, 'User');
      return { userId: id, email, name, role, status, lastLoggedIn: toIsoString(lastLoggedIn), createdAt: createdAt.toISOString() };
    }),
    invitations: invitations.map(({ id, email, role, expiresAt, lastSentAt, createdAt }) => ({
      id,
      email,
      role,
      expiresAt: expiresAt.toISOString(),
      lastSentAt: lastSentAt.toISOString(),
      createdAt: createdAt.toISOString(),
    })),
    loginConfig: loginConfig ? { ...loginConfig, domains: compactList(loginConfig.domains) } : null,
    domains: team.domainVerifications.map(({ id, domain, status, verifiedAt, createdAt }) => ({
      id,
      domain,
      status,
      verifiedAt: toIsoString(verifiedAt),
      createdAt: createdAt.toISOString(),
    })),
    auditLogs: await findAuditLogs(teamAuditLogWhere(teamId, billingAccount?.customerId)),
  };
}
