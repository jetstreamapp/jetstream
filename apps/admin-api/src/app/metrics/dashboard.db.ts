import { DashboardSummary } from '@jetstream/admin/types';
import { prisma } from '@jetstream/api-config';
import { TEAM_STATUS_ACTIVE } from '@jetstream/types';
import { param } from '@prisma/orm-postgres/runtime';
import { subDays } from 'date-fns';

const ACTIVE_SUBSCRIPTION_STATUS = 'ACTIVE';

const countAll = <Total>(aggregate: { count: () => Total }) => ({ total: aggregate.count() });
const toTotal = ({ total }: { total: number }) => total;

const timestampParam = (date: Date) => param(date, { codecId: 'pg/timestamp-date@1' });

/** Same definitions as the weekly stats email (apps/cron-tasks/src/utils/stats-summary.utils.ts) so the numbers agree */
export async function getDashboardSummary(): Promise<DashboardSummary> {
  const now = new Date();
  const sevenDaysAgo = subDays(now, 7);
  const thirtyDaysAgo = subDays(now, 30);

  const [
    totalUsers,
    newUsersLast7Days,
    newUsersLast30Days,
    activeUsersLast7Days,
    activeWebSessions,
    activeWebSessionUsers,
    activeExternalSessions,
    totalTeams,
    activeTeams,
    payingUsers,
    payingTeams,
    salesforceOrgs,
  ] = await Promise.all([
    prisma.orm.public.User.aggregate(countAll).then(toTotal),
    prisma.orm.public.User.where((user) => user.createdAt.gt(sevenDaysAgo))
      .aggregate(countAll)
      .then(toTotal),
    prisma.orm.public.User.where((user) => user.createdAt.gt(thirtyDaysAgo))
      .aggregate(countAll)
      .then(toTotal),
    // Count distinct users in SQL rather than loading every matching row
    prisma
      .query(
        prisma.raw.sql`
          SELECT COUNT(DISTINCT "userId")::int AS count
          FROM "LoginActivity"
          WHERE "action" = 'LOGIN' AND "success" = true AND "createdAt" > ${timestampParam(sevenDaysAgo)} AND "userId" IS NOT NULL
        `
          .returnsRow({ count: 'pg/int4@1' })
          .build(),
      )
      .then((rows) => rows[0]?.count ?? 0),
    prisma.orm.public.sessions
      .where((session) => session.expire.gt(now))
      .aggregate(countAll)
      .then(toTotal),
    prisma
      .query(
        prisma.raw.sql`
          SELECT COUNT(DISTINCT "user_id")::int AS count
          FROM "sessions"
          WHERE "expire" > ${timestampParam(now)}
        `
          .returnsRow({ count: 'pg/int4@1' })
          .build(),
      )
      .then((rows) => rows[0]?.count ?? 0),
    prisma.orm.public.WebExtensionToken.where((token) => token.expiresAt.gt(now))
      .aggregate(countAll)
      .then(toTotal),
    prisma.orm.public.Team.aggregate(countAll).then(toTotal),
    prisma.orm.public.Team.where({ status: TEAM_STATUS_ACTIVE }).aggregate(countAll).then(toTotal),
    prisma.orm.public.BillingAccount.where((billingAccount) =>
      billingAccount.subscriptions.some((subscription) => subscription.status.eq(ACTIVE_SUBSCRIPTION_STATUS)),
    )
      .aggregate(countAll)
      .then(toTotal),
    prisma.orm.public.TeamBillingAccount.where((billingAccount) =>
      billingAccount.subscriptions.some((subscription) => subscription.status.eq(ACTIVE_SUBSCRIPTION_STATUS)),
    )
      .aggregate(countAll)
      .then(toTotal),
    prisma.orm.public.SalesforceOrg.aggregate(countAll).then(toTotal),
  ]);

  return {
    totalUsers,
    newUsersLast7Days,
    newUsersLast30Days,
    activeUsersLast7Days,
    activeWebSessions,
    activeWebSessionUsers,
    activeExternalSessions,
    totalTeams,
    activeTeams,
    payingUsers,
    payingTeams,
    salesforceOrgs,
    generatedAt: now.toISOString(),
  };
}
