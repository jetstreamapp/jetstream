import { sendEmail } from '@jetstream/api-config';
import { AuditLogAction, AuditLogResource, createAuditLog } from '@jetstream/audit-logs';
import { sendOrgExpirationWarningEmail } from '@jetstream/email';
import { Contract, DbClient, SalesforceOrg } from '@jetstream/prisma';
import { EXPIRED_TOKEN_PLACEHOLDER } from '@jetstream/shared/constants';
import {
  computeNextOrgNotificationDate,
  computeOrgExpirationDate,
  CSV_FORMULA_ESCAPE_REGEX,
  getDaysUntilOrgExpiration,
  getErrorMessageAndStackObj,
  ORG_EXPIRATION_CONNECTION_ERROR,
  ORG_EXPIRATION_NOTIFICATION_DAYS,
  ORG_SCHEDULE_AFTER_IDLE_DAYS,
} from '@jetstream/shared/utils';
import { and, ModelAccessor, or } from '@prisma/orm-postgres/orm-client';
import { addDays, endOfDay } from 'date-fns';
import Papa from 'papaparse';
import { logger } from '../config/logger.config';

/**
 * Skip emailing a user who has not logged in for this long. Purely a deliverability guard - mailing
 * abandoned accounts costs sender reputation without changing anything for them. Deliberately much
 * longer than the org inactivity window: by the time it fires, the user has been gone several times
 * longer than an org's entire lifecycle. It never suppresses a warning the user could still act on -
 * see `hasSavableOrg` below.
 */
const USER_INACTIVITY_DAYS = 90;

/**
 * How long a "connection ended" email that failed to send is retried after the org's credentials were
 * scrubbed. Bounded so an address that always fails is eventually left alone, and so nobody is told
 * about a connection that ended long ago.
 */
const EXPIRED_NOTICE_RETRY_DAYS = 7;

/** Why a due notification was recorded without sending an email */
type EmailSkipReason = 'opted_out' | 'inactive';

type SalesforceOrgFields = ModelAccessor<Contract, 'SalesforceOrg', 'public'>;

/**
 * Notification counters keyed by the threshold each org satisfied, rather than by exact day count.
 * An org notified 5 days out (a catch-up after a skipped cron run) buckets into the `1` threshold.
 */
function bucketByThreshold(daysUntilExpiration: number): number {
  const descendingThresholds = [...ORG_EXPIRATION_NOTIFICATION_DAYS].sort((a, b) => b - a);
  // daysUntilExpiration is clamped to >= 0 and 0 is a threshold, so this always matches
  return descendingThresholds.find((threshold) => daysUntilExpiration >= threshold) ?? 0;
}

function emptyThresholdCounts(): Record<number, number> {
  return ORG_EXPIRATION_NOTIFICATION_DAYS.reduce((acc, threshold) => ({ ...acc, [threshold]: 0 }), {} as Record<number, number>);
}

interface OrgExpirationResult {
  testMode: boolean;
  /** Orgs entering the warning window for the first time (`expirationScheduledFor` was null) */
  scheduled: number;
  /** Orgs whose stored date was shrunk toward the Salesforce-derived date (stale rows from the old policy) */
  realigned: number;
  usersNotified: number;
  /** Users skipped as dormant - see USER_INACTIVITY_DAYS */
  usersSkipped: number;
  /** Users skipped because they turned these emails off in Settings */
  usersOptedOut: number;
  /** Orgs notified, keyed by the ORG_EXPIRATION_NOTIFICATION_DAYS threshold they satisfied */
  notifiedByThreshold: Record<number, number>;
  /** Users whose email failed - their notification schedule was deliberately left unadvanced so it retries */
  emailFailures: number;
  expired: number;
}

interface TestModeData {
  scheduledOrgs: Array<{ orgId: number; uniqueId: string; username: string; expirationDate: Date; realigned: boolean }>;
  notifications: Array<{
    userEmail: string;
    orgUsername: string;
    orgId: string;
    daysUntilExpiration: number;
    userLastLoggedIn: string | null;
    emailSkipped: boolean;
    emailSkipReason: EmailSkipReason | null;
  }>;
  expiredOrgs: Array<{ orgId: number; uniqueId: string; username: string; orgName: string | null }>;
}

/**
 * Keep Jetstream's view of an org's credentials in sync with Salesforce's refresh token policy.
 *
 * Salesforce invalidates a partner connected app's refresh token after ORG_INACTIVITY_EXPIRATION_DAYS
 * without use. Jetstream cannot extend that, so `expirationScheduledFor` is *derived* from the last
 * time the org was used (`lastActivityAt + 30 days`) rather than granted. The three steps run strictly
 * in order so that a long-overdue org is scheduled, notified, and scrubbed within a single run.
 */
export async function manageOrgExpiration(prisma: DbClient, initialDate = new Date()): Promise<OrgExpirationResult> {
  const now = endOfDay(initialDate);
  const testMode = process.env.TEST_MODE === 'true';

  const result: OrgExpirationResult = {
    testMode,
    scheduled: 0,
    realigned: 0,
    usersNotified: 0,
    usersSkipped: 0,
    usersOptedOut: 0,
    notifiedByThreshold: emptyThresholdCounts(),
    emailFailures: 0,
    expired: 0,
  };

  const testModeData: TestModeData = {
    scheduledOrgs: [],
    notifications: [],
    expiredOrgs: [],
  };

  if (testMode) {
    logger.info('Running in TEST MODE - no actual updates will be made');
  }

  // 1. Record the derived expiration date for every org at or past the warning window
  const idleSince = addDays(now, -ORG_SCHEDULE_AFTER_IDLE_DAYS);

  const isScheduleCandidate = (org: SalesforceOrgFields) =>
    and(
      org.connectionError.isNull(),
      org.accessToken.neq(EXPIRED_TOKEN_PLACEHOLDER),
      or(org.lastActivityAt.lte(idleSince), and(org.lastActivityAt.isNull(), org.updatedAt.lte(idleSince))),
    );

  const scheduleCandidates = await prisma.orm.public.SalesforceOrg.where(isScheduleCandidate)
    .select('id', 'uniqueId', 'username', 'lastActivityAt', 'updatedAt', 'expirationScheduledFor')
    .all();

  /**
   * Expiration dates for orgs this run has scheduled (or, in test mode, would have scheduled).
   * Step 2 reads through this so it can notify on the same run the date is computed, without having
   * to re-read the rows or assume a single shared date across every org.
   */
  const scheduledExpirationByOrgId = new Map<number, Date>();

  interface ScheduleGroup {
    expirationDate: Date;
    activityBaseDate: Date;
    needsActivityBackfill: boolean;
    orgIds: number[];
  }
  const scheduleGroups = new Map<string, ScheduleGroup>();

  for (const org of scheduleCandidates) {
    const activityBaseDate = endOfDay(org.lastActivityAt ?? org.updatedAt);
    const expirationDate = computeOrgExpirationDate(activityBaseDate);

    /**
     * Shrink only. `updatedAt` is bumped by any write at all - a label edit, an org move, a token
     * refresh, even this cron's own updates - so allowing the derived date to move later would hand
     * orgs a grace period Salesforce never gave them and re-fire notifications every run. Leaving an
     * already-correct row untouched is also what makes repeat runs on the same day idempotent.
     */
    if (org.expirationScheduledFor && org.expirationScheduledFor <= expirationDate) {
      continue;
    }

    const realigned = !!org.expirationScheduledFor;
    if (realigned) {
      result.realigned++;
    } else {
      result.scheduled++;
    }

    scheduledExpirationByOrgId.set(org.id, expirationDate);

    if (testMode) {
      testModeData.scheduledOrgs.push({
        orgId: org.id,
        uniqueId: org.uniqueId,
        username: org.username,
        expirationDate,
        realigned,
      });
      continue;
    }

    // `lastActivityAt` is only backfilled when it is null, so the group key has to account for it
    const needsActivityBackfill = !org.lastActivityAt;
    const key = `${expirationDate.getTime()}:${needsActivityBackfill}`;
    const existingGroup = scheduleGroups.get(key);
    if (existingGroup) {
      existingGroup.orgIds.push(org.id);
    } else {
      scheduleGroups.set(key, { expirationDate, activityBaseDate, needsActivityBackfill, orgIds: [org.id] });
    }
  }

  if (testMode) {
    logger.info(`[TEST MODE] Would schedule ${result.scheduled} and realign ${result.realigned} orgs for expiration`);
  } else {
    // endOfDay collapses the group key to a calendar day, so steady state is a single statement per run
    for (const { expirationDate, activityBaseDate, needsActivityBackfill, orgIds } of scheduleGroups.values()) {
      /**
       * Re-check the candidate predicate and the shrink-only rule at write time, so an org that was
       * reconnected or used between the read above and this write is left alone.
       */
      await prisma.orm.public.SalesforceOrg.where(isScheduleCandidate)
        .where((org) => org.id.in(orgIds))
        .where((org) => or(org.expirationScheduledFor.isNull(), org.expirationScheduledFor.gt(expirationDate)))
        .updateAndCount({
          expirationScheduledFor: expirationDate,
          // The deadline just changed, so notify on this run rather than waiting for the next threshold
          nextExpirationNotificationDate: now,
          /**
           * Pin the inactivity base for legacy rows that predate `lastActivityAt`. Without this the
           * derived date depends on `updatedAt`, a column this cron mutates itself. Note the pinned
           * value means "last known write" for those rows, not literally "last used".
           */
          ...(needsActivityBackfill ? { lastActivityAt: activityBaseDate } : {}),
        });
    }
    logger.info(`Scheduled ${result.scheduled} and realigned ${result.realigned} orgs for expiration`);
  }

  // 2. Notify owners of every org whose next notification has come due
  const userInactivityThreshold = addDays(now, -USER_INACTIVITY_DAYS);
  const isDueNotification = (org: SalesforceOrgFields) =>
    and(
      org.expirationScheduledFor.isNotNull(),
      org.nextExpirationNotificationDate.lte(now),
      or(
        org.connectionError.isNull(),
        /**
         * Step 3 scrubs an org even when its final notice failed to send, so the retry has to look past the
         * error step 3 wrote. A delivered notice has a null next date and can never match here.
         */
        and(
          org.connectionError.eq(ORG_EXPIRATION_CONNECTION_ERROR),
          org.nextExpirationNotificationDate.gte(addDays(now, -EXPIRED_NOTICE_RETRY_DAYS)),
        ),
      ),
    );
  const isOrgToNotify = (org: SalesforceOrgFields) =>
    testMode
      ? // No writes happened in test mode, so union in the orgs step 1 would have scheduled
        or(isDueNotification(org), and(org.connectionError.isNull(), org.id.in([...scheduledExpirationByOrgId.keys()])))
      : isDueNotification(org);

  const allScheduledOrgs = await prisma.orm.public.SalesforceOrg.where(isOrgToNotify)
    .include('jetstreamUser', (user) =>
      user
        .select('id', 'email', 'name', 'lastLoggedIn')
        .include('preferences', (preferences) => preferences.select('orgExpirationEmailsEnabled')),
    )
    .all();

  const orgsAtThreshold = allScheduledOrgs.flatMap((org) => {
    // Prefer the date step 1 just derived - in test mode the stored value is still the stale one
    const effectiveExpirationDate = scheduledExpirationByOrgId.get(org.id) ?? org.expirationScheduledFor;
    if (!effectiveExpirationDate) {
      return [];
    }
    /**
     * Clamped at 0 so an org whose derived date is months in the past reads as "connection ended"
     * rather than a negative countdown. This drives the email wording, the audit action, and the counters.
     */
    const daysUntilExpiration = Math.max(0, getDaysUntilOrgExpiration(effectiveExpirationDate, now));
    return [{ org, effectiveExpirationDate, daysUntilExpiration }];
  });

  if (orgsAtThreshold.length > 0) {
    // Group orgs by user so each user gets a single email covering all of their expiring orgs
    const orgsByUser = orgsAtThreshold.reduce(
      (acc, { org, effectiveExpirationDate, daysUntilExpiration }) => {
        if (!org.jetstreamUser) return acc;
        const userId = org.jetstreamUser.id;
        if (!acc[userId]) {
          acc[userId] = {
            user: org.jetstreamUser,
            orgs: [],
          };
        }
        acc[userId].orgs.push({ org, effectiveExpirationDate, daysUntilExpiration });
        return acc;
      },
      {} as Record<
        string,
        {
          user: NonNullable<(typeof allScheduledOrgs)[number]['jetstreamUser']>;
          orgs: Array<{ org: (typeof allScheduledOrgs)[number]; effectiveExpirationDate: Date; daysUntilExpiration: number }>;
        }
      >,
    );

    for (const [userId, { user, orgs: dueOrgs }] of Object.entries(orgsByUser)) {
      let orgs = dueOrgs;
      const userInactive = !user.lastLoggedIn || user.lastLoggedIn <= userInactivityThreshold;
      // Never let the dormancy guard swallow a warning for a connection the user could still save
      const hasSavableOrg = orgs.some(({ daysUntilExpiration }) => daysUntilExpiration > 0);
      // A user without a preferences row has never changed the default, which is to receive these
      const userOptedOut = user.preferences?.orgExpirationEmailsEnabled === false;
      const orgSummary = orgs.map(({ daysUntilExpiration, org }) => `${org.uniqueId} (${daysUntilExpiration}d)`).join(', ');
      const testModePrefix = testMode ? '[TEST MODE] Would ' : '';

      /**
       * An explicit opt-out wins even when an org could still be saved - `hasSavableOrg` only overrides
       * the dormancy guess. Either way the audit log and schedule below still advance, so an opted-out
       * org leaves the due-notification query and re-enabling emails resumes at the next threshold.
       */
      let emailSkipReason: EmailSkipReason | null = null;
      if (userOptedOut) {
        emailSkipReason = 'opted_out';
        result.usersOptedOut++;
        logger.info(`${testModePrefix}Skip email for opted-out user ${user.email} about ${orgs.length} org(s): ${orgSummary}`);
      } else if (userInactive && !hasSavableOrg) {
        emailSkipReason = 'inactive';
        result.usersSkipped++;
        logger.info(
          `${testModePrefix}Skip email for inactive user ${user.email} (last login: ${user.lastLoggedIn?.toISOString() || 'never'}) about ${orgs.length} org(s): ${orgSummary}`,
        );
      } else {
        logger.info(`${testModePrefix}Notify user ${user.email} about ${orgs.length} org(s): ${orgSummary}`);
      }

      const shouldSkipEmail = emailSkipReason !== null;
      if (testMode) {
        if (!shouldSkipEmail) {
          result.usersNotified++;
        }
        orgs.forEach(({ org, daysUntilExpiration }) => {
          testModeData.notifications.push({
            userEmail: user.email,
            orgUsername: org.username,
            orgId: org.uniqueId,
            daysUntilExpiration,
            userLastLoggedIn: user.lastLoggedIn?.toISOString() || null,
            emailSkipped: shouldSkipEmail,
            emailSkipReason,
          });
        });
        orgs.forEach(({ daysUntilExpiration }) => result.notifiedByThreshold[bucketByThreshold(daysUntilExpiration)]++);
        continue;
      }

      orgs = await claimDueNotifications(prisma, orgs, now);
      if (orgs.length === 0) {
        continue;
      }

      if (!shouldSkipEmail) {
        try {
          await sendOrgExpirationWarningEmail({
            emailAddress: user.email,
            userId,
            orgs: orgs.map(({ org, daysUntilExpiration }) => ({
              username: org.username,
              organizationId: org.organizationId,
              instanceUrl: org.instanceUrl,
              daysUntilExpiration,
            })),
          });
        } catch (error) {
          // Nothing was delivered, so put the schedule back and let the next run retry this user
          result.emailFailures++;
          logger.error(
            { userId, ...getErrorMessageAndStackObj(error) },
            `Failed to send org expiration email to ${user.email} - restoring the schedule for retry`,
          );
          await releaseDueNotifications(prisma, orgs);
          continue;
        }
        result.usersNotified++;
      }

      await createAuditLog({
        userId,
        action: orgs.some(({ daysUntilExpiration }) => daysUntilExpiration <= 0)
          ? AuditLogAction.ORG_EXPIRED
          : AuditLogAction.ORG_EXPIRATION_WARNING,
        resource: AuditLogResource.SALESFORCE_ORG,
        metadata: {
          orgCount: orgs.length,
          emailSkipped: shouldSkipEmail,
          emailSkipReason,
          orgDetails: orgs.map(({ org, daysUntilExpiration }) => ({
            orgId: org.id,
            daysUntilExpiration,
          })),
        },
      });

      orgs.forEach(({ daysUntilExpiration }) => result.notifiedByThreshold[bucketByThreshold(daysUntilExpiration)]++);
    }
  }

  // 3. Scrub credentials Salesforce has already invalidated
  const isOrgToExpire = (org: SalesforceOrgFields) =>
    and(org.expirationScheduledFor.lte(now), org.accessToken.neq(EXPIRED_TOKEN_PLACEHOLDER), org.connectionError.isNull());

  const orgsToExpireFields = ['id', 'uniqueId', 'username', 'orgName', 'jetstreamUserId2'] as const;

  if (testMode) {
    const orgsToExpire = await prisma.orm.public.SalesforceOrg.where(isOrgToExpire)
      .select(...orgsToExpireFields)
      .all();
    result.expired = orgsToExpire.length;
    testModeData.expiredOrgs = orgsToExpire.map(({ id, uniqueId, username, orgName }) => ({ orgId: id, uniqueId, username, orgName }));
    if (orgsToExpire.length > 0) {
      logger.info(`[TEST MODE] Would expire ${orgsToExpire.length} org credentials`);
    }
  } else {
    /**
     * Filter on the full predicate in the write itself (not a previously read list of ids) so an org
     * reconnected after this run started keeps its fresh token. Only the rows actually scrubbed are returned.
     */
    const expiredOrgs = await prisma.orm.public.SalesforceOrg.where(isOrgToExpire)
      .select(...orgsToExpireFields)
      .updateAll({
        accessToken: EXPIRED_TOKEN_PLACEHOLDER,
        connectionError: ORG_EXPIRATION_CONNECTION_ERROR,
      });
    result.expired = expiredOrgs.length;

    if (expiredOrgs.length > 0) {
      logger.info(`Expired ${expiredOrgs.length} org credentials`);
    }

    for (const org of expiredOrgs) {
      if (org.jetstreamUserId2) {
        await createAuditLog({
          userId: org.jetstreamUserId2,
          action: AuditLogAction.ORG_CREDENTIALS_EXPIRED,
          resource: AuditLogResource.SALESFORCE_ORG,
          resourceId: org.id.toString(),
          metadata: {
            orgId: org.id,
            uniqueId: org.uniqueId,
            username: org.username,
            orgName: org.orgName,
          },
        });
      }
    }
  }

  if (testMode) {
    await sendTestModeSummary(testModeData, result);
  }

  return result;
}

interface DueNotification {
  org: Pick<SalesforceOrg, 'id' | 'expirationScheduledFor' | 'nextExpirationNotificationDate' | 'lastExpirationNotificationAt'>;
  effectiveExpirationDate: Date;
}

/**
 * Advance the schedule before the email goes out, so that nothing failing after a delivered email (an
 * audit log write, a crash, an overlapping run) can lead a later run to send the same notice again.
 * Returns only the orgs still in the state that was read, which drops any the user reconnected meanwhile.
 */
async function claimDueNotifications<T extends DueNotification>(prisma: DbClient, notifications: T[], now: Date): Promise<T[]> {
  const claimedCounts = await prisma.transaction(async (tx) => {
    const counts: number[] = [];
    for (const { org, effectiveExpirationDate } of notifications) {
      counts.push(
        await tx.orm.public.SalesforceOrg.where({
          id: org.id,
          expirationScheduledFor: org.expirationScheduledFor,
          nextExpirationNotificationDate: org.nextExpirationNotificationDate,
        }).updateAndCount({
          // null once every threshold has passed, which takes the org out of the due query for good
          nextExpirationNotificationDate: computeNextOrgNotificationDate(effectiveExpirationDate, now),
          lastExpirationNotificationAt: now,
        }),
      );
    }
    return counts;
  });
  return notifications.filter((_, i) => claimedCounts[i] > 0);
}

/** Undo a claim whose email was not delivered. Orgs the user has since reconnected have no expiration date and are left alone. */
async function releaseDueNotifications(prisma: DbClient, notifications: DueNotification[]): Promise<void> {
  await prisma.transaction(async (tx) => {
    for (const { org } of notifications) {
      await tx.orm.public.SalesforceOrg.where({ id: org.id, expirationScheduledFor: org.expirationScheduledFor }).updateAndCount({
        nextExpirationNotificationDate: org.nextExpirationNotificationDate,
        lastExpirationNotificationAt: org.lastExpirationNotificationAt,
      });
    }
  });
}

// Test mode helper function
async function sendTestModeSummary(testModeData: TestModeData, result: OrgExpirationResult): Promise<void> {
  const attachments: Array<{ filename: string; data: Buffer }> = [];

  // Create CSV attachments
  if (testModeData.scheduledOrgs.length > 0) {
    const scheduledCsv = Papa.unparse(testModeData.scheduledOrgs, { escapeFormulae: CSV_FORMULA_ESCAPE_REGEX });
    attachments.push({
      filename: 'scheduled-orgs.csv',
      data: Buffer.from(scheduledCsv, 'utf-8'),
    });
  }

  if (testModeData.notifications.length > 0) {
    const notificationsCsv = Papa.unparse(testModeData.notifications, { escapeFormulae: CSV_FORMULA_ESCAPE_REGEX });
    attachments.push({
      filename: 'notifications.csv',
      data: Buffer.from(notificationsCsv, 'utf-8'),
    });
  }

  if (testModeData.expiredOrgs.length > 0) {
    const expiredCsv = Papa.unparse(testModeData.expiredOrgs, { escapeFormulae: CSV_FORMULA_ESCAPE_REGEX });
    attachments.push({
      filename: 'expired-orgs.csv',
      data: Buffer.from(expiredCsv, 'utf-8'),
    });
  }

  // Calculate how many emails would actually be sent
  const emailsToSend = testModeData.notifications.filter(({ emailSkipped }) => !emailSkipped).length;
  const emailsSkippedInactive = testModeData.notifications.filter(({ emailSkipReason }) => emailSkipReason === 'inactive').length;
  const emailsSkippedOptedOut = testModeData.notifications.filter(({ emailSkipReason }) => emailSkipReason === 'opted_out').length;
  const uniqueUsersToEmail = new Set(
    testModeData.notifications.filter(({ emailSkipped }) => !emailSkipped).map(({ userEmail }) => userEmail),
  ).size;

  // Email body with summary
  const emailText = [
    'Org Expiration Test Mode Summary',
    '',
    `Newly scheduled for expiration: ${result.scheduled}`,
    `Realigned to the Salesforce-derived date: ${result.realigned}`,
    ...Object.entries(result.notifiedByThreshold).map(([threshold, count]) => `Notified (${threshold} days): ${count}`),
    `Expired: ${result.expired}`,
    '',
    `Emails to send: ${uniqueUsersToEmail} users (${emailsToSend} orgs)`,
    `Emails skipped (inactive users): ${emailsSkippedInactive} orgs`,
    `Emails skipped (opted-out users): ${emailsSkippedOptedOut} orgs`,
    '',
    'See attached CSV files for details.',
  ].join('\n');

  const emailHtml = emailText.replace(/\n/g, '<br>');

  try {
    await sendEmail({
      to: 'support@getjetstream.app',
      subject: 'Org Expiration Test Mode Summary',
      text: emailText,
      html: emailHtml,
      attachment: attachments,
    });
    logger.info('Test mode summary email sent to support@getjetstream.app');
  } catch (error) {
    logger.error({ error }, 'Failed to send test mode summary email');
  }
}
