import { DbClient } from '@jetstream/prisma';
import { and } from '@prisma/orm-postgres/orm-client';
import { param } from '@prisma/orm-postgres/runtime';
import { subDays, subHours } from 'date-fns';

export interface SecurityCheckRow {
  ipAddress?: string | null;
  [key: string]: unknown;
}

export interface SecurityCheck {
  title: string;
  description: string;
  severity: 'high' | 'medium' | 'low';
  query: (prisma: DbClient) => Promise<SecurityCheckRow[]>;
}

/** Raw statements take Dates only with their column type stated */
function timestampParam(date: Date) {
  return param(date, { codecId: 'pg/timestamp-date@1' });
}

export const SECURITY_CHECKS: SecurityCheck[] = [
  {
    title: 'Brute Force — Failed Logins by IP (24h)',
    description: 'IPs with 10+ failed login attempts in the last 24 hours',
    severity: 'high',
    query: async (prisma) => {
      const last24h = subHours(new Date(), 24);
      const rows = await prisma.orm.public.LoginActivity.where({ success: false, action: 'LOGIN' })
        .where((activity) => and(activity.createdAt.gt(last24h), activity.ipAddress.isNotNull()))
        .groupBy('ipAddress')
        .having((having) => having.count().gte(10))
        .aggregate((aggregate) => ({ total: aggregate.count() }));
      // Grouped rows cannot be ordered by an aggregate in the query
      return rows
        .sort((first, second) => second.total - first.total)
        .map((row) => ({
          ipAddress: row.ipAddress,
          failedAttempts: row.total,
        }));
    },
  },
  {
    title: 'CAPTCHA Failures by IP (24h)',
    description: 'IPs with 5+ CAPTCHA failures in the last 24 hours — indicates likely bot activity',
    severity: 'high',
    query: async (prisma) => {
      const last24h = subHours(new Date(), 24);
      const rows = await prisma.orm.public.LoginActivity.where({ action: 'CAPTCHA_FAILED' })
        .where((activity) => and(activity.createdAt.gt(last24h), activity.ipAddress.isNotNull()))
        .groupBy('ipAddress')
        .having((having) => having.count().gte(5))
        .aggregate((aggregate) => ({ total: aggregate.count() }));
      // Grouped rows cannot be ordered by an aggregate in the query
      return rows
        .sort((first, second) => second.total - first.total)
        .map((row) => ({
          ipAddress: row.ipAddress,
          captchaFailures: row.total,
        }));
    },
  },
  {
    title: 'Currently Locked Accounts',
    description: 'Accounts locked due to too many failed login attempts',
    severity: 'medium',
    query: async (prisma) => {
      const rows = await prisma.orm.public.User.where((user) => user.lockedUntil.gt(new Date()))
        .select('id', 'email', 'failedLoginAttempts', 'lockedUntil')
        .orderBy((user) => user.lockedUntil.desc())
        .all();
      return rows.map((row) => ({
        userId: row.id,
        email: row.email,
        failedLoginAttempts: row.failedLoginAttempts,
        lockedUntil: row.lockedUntil?.toISOString() ?? null,
      }));
    },
  },
  // Token reuse is a common flow as they are long-lived tokens
  // {
  //   title: 'Login Token Reuse (7 days)',
  //   description: 'Desktop or web extension login tokens that were reused — may indicate token theft',
  //   severity: 'high',
  //   query: async (prisma) => {
  //     const last7d = subDays(new Date(), 7);
  //     const rows = await prisma.loginActivity.findMany({
  //       where: {
  //         action: { in: ['DESKTOP_LOGIN_TOKEN_REUSED', 'WEB_EXTENSION_LOGIN_TOKEN_REUSED'] },
  //         createdAt: { gt: last7d },
  //       },
  //       select: { action: true, email: true, ipAddress: true, userAgent: true, createdAt: true },
  //       orderBy: { createdAt: 'desc' },
  //     });
  //     return rows.map((row) => ({
  //       action: row.action,
  //       email: row.email ?? null,
  //       ipAddress: row.ipAddress ?? null,
  //       userAgent: row.userAgent ?? null,
  //       createdAt: row.createdAt.toISOString(),
  //     }));
  //   },
  // },
  {
    title: 'Login Failure Rate (7 days)',
    description: 'Overall login failure rate for the past 7 days — high values may indicate a coordinated attack',
    severity: 'low',
    query: async (prisma) => {
      const last7d = subDays(new Date(), 7);
      const [total, failed] = await Promise.all([
        prisma.orm.public.LoginActivity.where({ action: 'LOGIN' })
          .where((activity) => activity.createdAt.gt(last7d))
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count),
        prisma.orm.public.LoginActivity.where({ action: 'LOGIN', success: false })
          .where((activity) => activity.createdAt.gt(last7d))
          .aggregate((aggregate) => ({ count: aggregate.count() }))
          .then(({ count }) => count),
      ]);
      const failureRatePct = total > 0 ? ((failed / total) * 100).toFixed(1) : '0.0';
      // Only report if failure rate is noteworthy (>=7%) — the email template escalates severity (>7% medium, >15% high)
      if (total === 0 || parseFloat(failureRatePct) < 7) {
        return [];
      }
      return [{ period: 'Last 7 days', totalAttempts: total, failedAttempts: failed, failureRatePct: `${failureRatePct}%` }];
    },
  },
  {
    title: 'Credential Stuffing — IP Hitting Many Accounts (24h)',
    description: 'IPs with failed logins across 5+ distinct email addresses — spray attack pattern',
    severity: 'high',
    query: async (prisma) => {
      const last24h = subHours(new Date(), 24);
      const rows = await prisma.query(
        prisma.raw.sql`
          SELECT "ipAddress", COUNT(DISTINCT email)::int AS "distinctEmails", COUNT(*)::int AS "failCount"
          FROM "LoginActivity"
          WHERE action = 'LOGIN' AND success = false
            AND "createdAt" > ${timestampParam(last24h)}
            AND "ipAddress" IS NOT NULL
          GROUP BY "ipAddress"
          HAVING COUNT(DISTINCT email) >= 5
          ORDER BY "distinctEmails" DESC
        `
          .returnsRow({
            ipAddress: 'pg/text@1',
            distinctEmails: 'pg/int4@1',
            failCount: 'pg/int4@1',
          })
          .build(),
      );
      return rows.map((row) => ({
        ipAddress: row.ipAddress,
        distinctEmails: Number(row.distinctEmails),
        failedAttempts: Number(row.failCount),
      }));
    },
  },
  {
    title: 'Successful Login After Repeated Failures (24h)',
    description: 'Accounts where 5+ failures, from any IP, were followed by a success within 1 hour — potential breach',
    severity: 'high',
    query: async (prisma) => {
      // Counts back from each successful login, so failures after it cannot hide it
      const last24h = subHours(new Date(), 24);
      const rows = await prisma.query(
        prisma.raw.sql`
          WITH logins AS (
            SELECT id, "userId", email, "ipAddress", success, "createdAt"
            FROM "LoginActivity"
            WHERE action = 'LOGIN' AND email IS NOT NULL
              AND "createdAt" > ${timestampParam(last24h)}
          )
          SELECT s."userId", s.email, s."ipAddress", COUNT(*)::int AS "failCount",
                 COUNT(DISTINCT f."ipAddress")::int AS "failedIpCount",
                 ARRAY_TO_STRING((ARRAY_AGG(DISTINCT f."ipAddress"))[1:5], ', ') AS "failedIps",
                 MAX(f."createdAt") AS "lastFail", s."createdAt" AS "successfulLogin"
          FROM logins s
          JOIN logins f
            ON f.email = s.email AND f.success = false
            AND f."createdAt" < s."createdAt"
          WHERE s.success = true
          GROUP BY s.id, s."userId", s.email, s."ipAddress", s."createdAt"
          HAVING COUNT(*) >= 5
            AND MAX(f."createdAt") > s."createdAt" - INTERVAL '1 hour'
          ORDER BY COUNT(*) DESC
        `
          .returnsRow({
            userId: { codecId: 'pg/uuid@1', nullable: true },
            email: 'pg/text@1',
            ipAddress: { codecId: 'pg/text@1', nullable: true },
            failCount: 'pg/int4@1',
            failedIpCount: 'pg/int4@1',
            failedIps: { codecId: 'pg/text@1', nullable: true },
            lastFail: 'pg/timestamp-date@1',
            successfulLogin: 'pg/timestamp-date@1',
          })
          .build(),
      );
      return rows.map((row) => ({
        userId: row.userId,
        email: row.email,
        ipAddress: row.ipAddress,
        failedAttempts: Number(row.failCount),
        failedIpCount: Number(row.failedIpCount),
        failedIps: row.failedIps,
        lastFailure: row.lastFail.toISOString(),
        successfulLogin: row.successfulLogin.toISOString(),
      }));
    },
  },
  {
    title: 'Password Reset Abuse (24h)',
    description: 'Accounts with 3+ password reset requests in the last 24 hours — targeted reset flooding',
    severity: 'medium',
    query: async (prisma) => {
      const last24h = subHours(new Date(), 24);
      const rows = await prisma.query(
        prisma.raw.sql`
          SELECT MAX(la."userId"::text)::uuid AS "userId", la.email, COUNT(*)::int AS "resetRequests"
          FROM "LoginActivity" la
          WHERE la.action = 'PASSWORD_RESET_REQUEST'
            AND la."createdAt" > ${timestampParam(last24h)}
            AND la.email IS NOT NULL
          GROUP BY la.email
          HAVING COUNT(*) >= 3
          ORDER BY "resetRequests" DESC
        `
          .returnsRow({
            userId: { codecId: 'pg/uuid@1', nullable: true },
            email: 'pg/text@1',
            resetRequests: 'pg/int4@1',
          })
          .build(),
      );
      return rows.map((row) => ({
        userId: row.userId,
        email: row.email,
        resetRequests: Number(row.resetRequests),
      }));
    },
  },
  {
    title: 'Multi-IP Active Sessions (current)',
    description:
      'Users with active sessions from multiple distinct IP addresses AND multiple distinct user agents — may indicate account sharing or compromise',
    severity: 'high',
    query: async (prisma) => {
      const rows = await prisma.query(
        prisma.raw.sql`
          SELECT u.email, s.user_id AS "userId",
                 COUNT(DISTINCT s.sess->>'ipAddress')::int AS "distinctIps",
                 COUNT(DISTINCT s.sess->>'userAgent')::int AS "distinctUserAgents",
                 STRING_AGG(DISTINCT s.sess->>'ipAddress', ', ' ORDER BY s.sess->>'ipAddress') AS "ipAddresses",
                 STRING_AGG(
                   DISTINCT (s.sess->>'ipAddress')
                     || ' [' || COALESCE(s.sess->>'provider', 'unknown') || ']'
                     || ' — ' || COALESCE(LEFT(s.sess->>'userAgent', 80), 'unknown'),
                   E'\n'
                 ) AS "sessionDetails"
          FROM sessions s
          JOIN "User" u ON u.id = s.user_id
          WHERE s.expire > NOW()
            AND s.sess->>'ipAddress' IS NOT NULL
          GROUP BY u.email, s.user_id
          HAVING COUNT(DISTINCT s.sess->>'ipAddress') >= 2
            AND COUNT(DISTINCT s.sess->>'userAgent') >= 2
          ORDER BY "distinctIps" DESC
        `
          .returnsRow({
            email: 'pg/text@1',
            userId: 'pg/uuid@1',
            distinctIps: 'pg/int4@1',
            distinctUserAgents: 'pg/int4@1',
            ipAddresses: 'pg/text@1',
            sessionDetails: 'pg/text@1',
          })
          .build(),
      );
      return rows.map((row) => ({
        userId: row.userId,
        email: row.email,
        distinctIps: Number(row.distinctIps),
        distinctUserAgents: Number(row.distinctUserAgents),
        ipAddresses: row.ipAddresses,
        sessionDetails: row.sessionDetails,
      }));
    },
  },
  {
    title: 'Bot User Agents (7 days)',
    description: 'Login attempts from automated tools, scripts, or headless browsers',
    severity: 'medium',
    query: async (prisma) => {
      const last7d = subDays(new Date(), 7);
      const rows = await prisma.query(
        prisma.raw.sql`
          SELECT "userAgent", COUNT(*)::int AS "eventCount",
                 COUNT(DISTINCT email)::int AS "distinctUsers",
                 COUNT(DISTINCT "ipAddress")::int AS "distinctIps"
          FROM "LoginActivity"
          WHERE "createdAt" > ${timestampParam(last7d)}
            AND ("userAgent" ILIKE '%python%'
              OR "userAgent" ILIKE '%curl%'
              OR "userAgent" ILIKE '%wget%'
              OR "userAgent" ILIKE '%httpclient%'
              OR "userAgent" ILIKE '%bot%'
              OR "userAgent" ILIKE '%headless%'
              OR "userAgent" ILIKE '%phantom%'
              OR "userAgent" ILIKE '%selenium%'
              OR "userAgent" ILIKE '%puppeteer%')
          GROUP BY "userAgent"
          ORDER BY "eventCount" DESC
        `
          .returnsRow({
            userAgent: { codecId: 'pg/text@1', nullable: true },
            eventCount: 'pg/int4@1',
            distinctUsers: 'pg/int4@1',
            distinctIps: 'pg/int4@1',
          })
          .build(),
      );
      return rows.map((row) => ({
        userAgent: row.userAgent,
        eventCount: Number(row.eventCount),
        distinctUsers: Number(row.distinctUsers),
        distinctIps: Number(row.distinctIps),
      }));
    },
  },
];
