import { sendStatsSummaryEmail } from '@jetstream/email';
import { DbClient } from '@jetstream/prisma';
import { and } from '@prisma/orm-postgres/orm-client';
import { param } from '@prisma/orm-postgres/runtime';
import { startOfYear, subDays } from 'date-fns';
import { ENV } from '../config/env-config';
import { logger } from '../config/logger.config';
import { formatLocation, lookupIpAddresses, maxPairwiseDistanceKm } from './geo-ip.utils';
import { SECURITY_CHECKS, SecurityCheckRow } from './security-anomaly.utils';

const countAll = <Total>(aggregate: { count: () => Total }) => ({ total: aggregate.count() });
const toTotal = ({ total }: { total: number }) => total;

export async function gatherAndSendStatsSummary(prisma: DbClient): Promise<void> {
  const adminNotificationEmail = ENV.ADMIN_NOTIFICATION_EMAIL;
  if (!adminNotificationEmail) {
    throw new Error('adminNotificationEmail is not configured');
  }

  const now = new Date();
  const sevenDaysAgo = subDays(now, 7);
  const thirtyDaysAgo = subDays(now, 30);
  const ytdStart = startOfYear(now);

  logger.info('Gathering platform stats...');

  // --- Platform stats (run in parallel) ---
  const [
    activeSessions,
    activeSessionUsers,
    newUsersLast7d,
    newUsersLast30d,
    newUsersYtd,
    salesforceOrgsTotal,
    salesforceOrgsNew7d,
    salesforceOrgsNew30d,
    payingIndividualUsers,
    payingTeams,
    passwordResetRequests7d,
    activeUserIds,
  ] = await Promise.all([
    prisma.orm.public.sessions
      .where((session) => session.expire.gt(now))
      .aggregate(countAll)
      .then(toTotal),
    prisma
      .query(
        prisma.raw.sql`
          SELECT COUNT(DISTINCT "user_id")::int AS "count"
          FROM "sessions"
          WHERE "expire" > ${param(now, { codecId: 'pg/timestamp-date@1' })}
        `
          .returnsRow({ count: 'pg/int4@1' })
          .build(),
      )
      .then((rows) => rows[0]?.count ?? 0),
    prisma.orm.public.User.where((user) => user.createdAt.gt(sevenDaysAgo))
      .aggregate(countAll)
      .then(toTotal),
    prisma.orm.public.User.where((user) => user.createdAt.gt(thirtyDaysAgo))
      .aggregate(countAll)
      .then(toTotal),
    prisma.orm.public.User.where((user) => user.createdAt.gt(ytdStart))
      .aggregate(countAll)
      .then(toTotal),
    prisma.orm.public.SalesforceOrg.aggregate(countAll).then(toTotal),
    prisma.orm.public.SalesforceOrg.where((org) => org.createdAt.gt(sevenDaysAgo))
      .aggregate(countAll)
      .then(toTotal),
    prisma.orm.public.SalesforceOrg.where((org) => org.createdAt.gt(thirtyDaysAgo))
      .aggregate(countAll)
      .then(toTotal),
    prisma.orm.public.BillingAccount.where((account) => account.subscriptions.some({ status: 'ACTIVE' }))
      .aggregate(countAll)
      .then(toTotal),
    prisma.orm.public.TeamBillingAccount.where((account) => account.subscriptions.some({ status: 'ACTIVE' }))
      .aggregate(countAll)
      .then(toTotal),
    prisma.orm.public.LoginActivity.where({ action: 'PASSWORD_RESET_REQUEST' })
      .where((activity) => activity.createdAt.gt(sevenDaysAgo))
      .aggregate(countAll)
      .then(toTotal),
    // One row per user to count unique active users
    prisma.orm.public.LoginActivity.where({ action: 'LOGIN', success: true })
      .where((activity) => and(activity.createdAt.gt(sevenDaysAgo), activity.userId.isNotNull()))
      .groupBy('userId')
      .aggregate(countAll),
  ]);

  const stats = {
    activeSessions,
    activeSessionUsers,
    newUsersLast7d,
    newUsersLast30d,
    newUsersYtd,
    activeUsersLast7d: activeUserIds.length,
    salesforceOrgsTotal,
    salesforceOrgsNew7d,
    salesforceOrgsNew30d,
    payingIndividualUsers,
    payingTeams,
    passwordResetRequests7d,
  };

  logger.info(stats, 'Platform stats gathered');

  // --- Security checks (run in parallel) ---
  logger.info('Running security checks...');

  const checkResults = await Promise.all(
    SECURITY_CHECKS.map(async (check) => {
      try {
        const rows = await check.query(prisma);
        return { check, rows, failed: false };
      } catch (error) {
        logger.error({ err: error, checkTitle: check.title }, 'Security check failed');
        return { check, rows: [] as SecurityCheckRow[], failed: true };
      }
    }),
  );

  // --- Geo-IP enrichment ---
  const allIps = new Set<string>();
  for (const { rows } of checkResults) {
    for (const row of rows) {
      if (row.ipAddress && typeof row.ipAddress === 'string') {
        allIps.add(row.ipAddress);
      }
      // Also collect IPs from comma-separated ipAddresses field (multi-IP session check)
      if (row.ipAddresses && typeof row.ipAddresses === 'string') {
        for (const ip of row.ipAddresses.split(',')) {
          const trimmed = ip.trim();
          if (trimmed) {
            allIps.add(trimmed);
          }
        }
      }
    }
  }

  const geoIpMap = await lookupIpAddresses(Array.from(allIps));

  const MIN_DISTANCE_KM = 500;

  const enrichedResults = checkResults.map(({ check, rows, failed }) => ({
    title: check.title,
    description: check.description,
    severity: check.severity,
    failed,
    rows: rows
      .map((row) => {
        // For rows with a comma-separated ipAddresses field, build a location string per IP
        if (row.ipAddresses && typeof row.ipAddresses === 'string') {
          const ips = row.ipAddresses
            .split(',')
            .map((ip) => ip.trim())
            .filter(Boolean);
          const geos = ips.map((ip) => geoIpMap.get(ip) ?? null);
          const coordCount = geos.filter((geo) => geo?.latitude != null && geo?.longitude != null).length;
          const maxDistKm = maxPairwiseDistanceKm(geos);
          // Only filter out if we have enough geo data to make a distance determination
          if (coordCount >= 2 && maxDistKm < MIN_DISTANCE_KM) {
            return null;
          }
          const locations = ips
            .map((ip) => {
              const geo = geoIpMap.get(ip);
              return formatLocation(geo) || ip;
            })
            .join(' | ');
          return {
            ...row,
            locations,
            maxDistanceKm: coordCount >= 2 ? Math.round(maxDistKm) : 'unknown',
          };
        }
        if (!row.ipAddress || typeof row.ipAddress !== 'string') {
          return row;
        }
        const geo = geoIpMap.get(row.ipAddress);
        return { ...row, location: formatLocation(geo) || null };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null),
  }));

  const findingCounts = enrichedResults.filter((result) => result.rows.length > 0).length;
  const failedCheckTitles = enrichedResults.filter(({ failed }) => failed).map(({ title }) => title);
  logger.info({ findingCounts, failedCheckTitles, totalChecks: enrichedResults.length }, 'Security checks complete');

  // --- Send email ---
  await sendStatsSummaryEmail({
    to: adminNotificationEmail,
    stats,
    securityResults: enrichedResults,
    generatedAt: now.toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'full', timeStyle: 'short' }),
  });

  logger.info({ to: adminNotificationEmail }, 'Stats summary email sent');

  // Thrown after the email so the recipient still gets the checks that did run
  if (failedCheckTitles.length > 0) {
    throw new Error(`${failedCheckTitles.length} security check(s) failed to run: ${failedCheckTitles.join(', ')}`);
  }
}
