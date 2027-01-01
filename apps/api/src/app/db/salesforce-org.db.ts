/* eslint-disable @typescript-eslint/no-non-null-assertion */
import { ENV, logger, prisma } from '@jetstream/api-config';
import { AuditLogAction, AuditLogResource, createAuditLog } from '@jetstream/audit-logs';
import { Prisma, SalesforceOrg } from '@jetstream/prisma';
import { getSalesforceOauthClient, Maybe, SalesforceOauthClient, SalesforceOrgUi } from '@jetstream/types';
import { parseISO } from 'date-fns/parseISO';
import isUndefined from 'lodash/isUndefined';
import * as sfdcEncService from '../services/salesforce-org-encryption.service';
import { NotFoundError } from '../utils/error-handler';

const SELECT = {
  jetstreamOrganizationId: true,
  uniqueId: true,
  label: true,
  filterText: true,
  instanceUrl: true,
  loginUrl: true,
  userId: true,
  email: true,
  organizationId: true,
  username: true,
  displayName: true,
  thumbnail: true,
  apiVersion: true,
  orgName: true,
  orgCountry: true,
  orgOrganizationType: true,
  orgInstanceName: true,
  orgIsSandbox: true,
  orgLanguageLocaleKey: true,
  orgNamespacePrefix: true,
  orgTrialExpirationDate: true,
  color: true,
  connectionError: true,
  oauthClient: true,
  createdAt: true,
  updatedAt: true,
  lastActivityAt: true,
  expirationScheduledFor: true,
} satisfies Prisma.SalesforceOrgSelect;

export const SALESFORCE_ORG_SELECT = SELECT;

const findUniqueOrg = ({ userId, uniqueId }: { userId: string; uniqueId: string }) => {
  return {
    uniqueOrg: {
      jetstreamUserId2: userId,
      uniqueId,
    },
  } satisfies Prisma.SalesforceOrgWhereUniqueInput;
};

const findUsersOrgs = ({ userId }: { userId: string }) => {
  return {
    jetstreamUserId2: userId,
    jetstreamUrl: ENV.JETSTREAM_SERVER_URL,
  } satisfies Prisma.SalesforceOrgWhereInput;
};

/**
 * Finds by unique id and returns all fields
 * This is unsafe to send to the browser and should only be used internally
 *
 * @param userId
 * @param uniqueId
 * @returns
 */
export async function findByUniqueId_UNSAFE(userId: string, uniqueId: string) {
  return await prisma.salesforceOrg.findUnique({
    where: findUniqueOrg({ userId, uniqueId }),
  });
}

export async function updateAccessToken_UNSAFE({
  accessToken,
  org,
  refreshToken,
  userId,
}: {
  userId: string;
  org: SalesforceOrg;
  accessToken: string;
  refreshToken: string;
}) {
  const encryptedToken = await sfdcEncService.encryptAccessToken({ userId, accessToken, refreshToken });
  return await prisma.salesforceOrg.update({
    where: { id: org.id },
    data: {
      accessToken: encryptedToken,
    },
  });
}

/**
 * How long a refresh may hold the per-org lock. The transaction wraps a Salesforce HTTP call (bounded internally by a
 * 15s AbortSignal). Slightly above that so the fetch aborts first and we get a clean "SF auth endpoint is unreachable"
 * error rather than a confusing Prisma P2028.
 */
const REFRESH_TRANSACTION_TIMEOUT_MS = 20_000;
/** A reconnect can spend all of the time a refresh may hold the lock for waiting, so this must stay above it */
const RECONNECT_TRANSACTION_TIMEOUT_MS = REFRESH_TRANSACTION_TIMEOUT_MS + 5_000;

/**
 * Takes the per-org lock that every write of an org's tokens has to hold, then reads the row as it is once the lock is
 * held. Anyone else locking the same org waits until this transaction commits or rolls back.
 */
async function lockOrgAndRead(tx: Prisma.TransactionClient, orgId: number) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${orgId})`;
  return await tx.salesforceOrg.findUnique({ where: { id: orgId } });
}

/**
 * Coordinates Salesforce refresh-token rotation across cluster workers.
 *
 * Holds a per-org Postgres advisory lock for the duration of the transaction. Inside the lock,
 * re-reads the current encrypted tokens from the source of truth and runs an optimistic check:
 *   - If the DB's accessToken no longer matches the caller's stale token, another worker already
 *     completed the rotation. Returns the canonical tokens without calling Salesforce.
 *   - Otherwise this caller is the chosen refresher: invokes `callSalesforce` with the canonical
 *     refresh token and the app that issued it, encrypts the result, persists, and returns the new tokens.
 *
 * The advisory lock is transaction-scoped, so it auto-releases on commit/rollback and survives
 * worker crashes (released on connection close).
 *
 * Pairs with the in-process single-flight cache in `callout-adapter.ts` to fully eliminate
 * Salesforce-side token-rotation races without losing rotation's security benefit.
 */
export async function refreshTokensWithLock({
  orgId,
  userId,
  currentAccessToken,
  callSalesforce,
}: {
  orgId: number;
  userId: string;
  currentAccessToken: string;
  /** `org` is the row the refresh token was read from. Its app can differ from the one the caller started with. */
  callSalesforce: (
    currentRefreshToken: string,
    org: Pick<SalesforceOrg, 'id' | 'oauthClient'>,
  ) => Promise<{ access_token: string; refresh_token?: string }>;
}): Promise<{ accessToken: string; refreshToken: string; refreshed: boolean }> {
  return prisma.$transaction(
    async (tx) => {
      const freshOrg = await lockOrgAndRead(tx, orgId);
      if (!freshOrg) {
        throw new NotFoundError('An org with the provided id does not exist');
      }

      const [freshAccessToken, freshRefreshToken] = await sfdcEncService.decryptAccessToken({
        encryptedAccessToken: freshOrg.accessToken,
        userId,
      });

      if (freshAccessToken === sfdcEncService.DUMMY_INVALID_ENCRYPTED_TOKEN) {
        throw new Error('Stored Salesforce tokens are not decryptable — org needs to be reconnected');
      }

      // Optimistic check: did another worker already rotate while we waited for the lock?
      if (freshAccessToken !== currentAccessToken) {
        return { accessToken: freshAccessToken, refreshToken: freshRefreshToken, refreshed: false };
      }

      const { access_token: newAccessToken, refresh_token: rotatedRefreshToken } = await callSalesforce(freshRefreshToken, freshOrg);
      // Salesforce returns the rotated refresh token only when rotation is enabled on the Connected
      // App. When it isn't, keep the existing refresh token.
      const newRefreshToken = rotatedRefreshToken ?? freshRefreshToken;
      const encryptedToken = await sfdcEncService.encryptAccessToken({
        userId,
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
      });
      await tx.salesforceOrg.update({
        where: { id: orgId },
        data: { accessToken: encryptedToken },
      });
      return { accessToken: newAccessToken, refreshToken: newRefreshToken, refreshed: true };
    },
    { timeout: REFRESH_TRANSACTION_TIMEOUT_MS },
  );
}

export async function updateOrg_UNSAFE(org: SalesforceOrg, data: Partial<SalesforceOrg>) {
  return await prisma.salesforceOrg.update({
    where: { id: org.id },
    data,
  });
}

export async function findByUniqueId(userId: string, uniqueId: string) {
  return await prisma.salesforceOrg.findUnique({
    select: SELECT,
    where: findUniqueOrg({ userId, uniqueId }),
  });
}

export async function findByUserId(userId: string) {
  return await prisma.salesforceOrg.findMany({
    select: SELECT,
    where: findUsersOrgs({ userId }),
  });
}

/**
 * Best guess at the user's production org, used to pre-fill the org id collected at checkout.
 *
 * Only resolves when the connected orgs point at exactly one production org. Consultants commonly
 * have several client production orgs connected, and a wrong pre-filled value that gets submitted
 * without a second look is worse than a blank field. Trial and partner demo orgs are skipped for the
 * same reason, most never become the customer's production org.
 */
export async function findProductionOrganizationId(userId: string): Promise<string | null> {
  const productionOrgs = await prisma.salesforceOrg.findMany({
    select: { organizationId: true },
    distinct: ['organizationId'],
    where: {
      ...findUsersOrgs({ userId }),
      orgIsSandbox: false,
      // `not` excludes NULL, so an org with an unknown edition is never assumed to be production
      orgOrganizationType: { not: 'Developer Edition' },
      orgTrialExpirationDate: null,
    },
    take: 2,
  });
  return productionOrgs.length === 1 ? productionOrgs[0].organizationId : null;
}

/**
 * True when the user has an org of their own that is connected with the given Salesforce OAuth app.
 *
 * Scoped like the org list (`findByUserId`): the user's own orgs on this server. Orgs are never shared between team
 * members, every row belongs to the one user that connected it, so there is no wider set to consider.
 */
export async function hasOrgConnectedWithOauthClient(userId: string, oauthClient: Exclude<SalesforceOauthClient, 'CONNECTED_APP'>) {
  const org = await prisma.salesforceOrg.findFirst({
    select: { id: true },
    where: { ...findUsersOrgs({ userId }), oauthClient },
  });
  return !!org;
}

/**
 * Stored form of the Salesforce OAuth app. The connected app is stored as null so that orgs connected before external
 * client apps existed, which have no value, read the same as ones connected with the connected app since.
 */
function toStoredOauthClient(oauthClient: SalesforceOauthClient): SalesforceOauthClient | null {
  return oauthClient === 'ECA' ? 'ECA' : null;
}

/** What an org was authorized with before a reconnect overwrote it, tokens are still encrypted */
export interface ReplacedSalesforceOrgCredentials {
  encryptedAccessToken: string;
  oauthClient: SalesforceOauthClient;
  instanceUrl: string;
}

/**
 * Tokens only refresh with the app that issued them, so new tokens are never saved without saying which app that was.
 */
type SalesforceOrgWithTokens = Partial<SalesforceOrgUi> & { accessToken: string; oauthClient: SalesforceOauthClient };

/**
 * Saves an org that was just authorized, see `updateSalesforceOrg` to change an org without new tokens.
 *
 * When an existing org is updated with new tokens, `replacedCredentials` is what they replaced, so the caller can
 * revoke an authorization that is no longer reachable (see `revokeReplacedAuthorization`).
 */
export async function createOrUpdateSalesforceOrg(
  userId: string,
  salesforceOrgUi: SalesforceOrgWithTokens,
): Promise<{
  org: Prisma.SalesforceOrgGetPayload<{ select: typeof SELECT }>;
  created: boolean;
  replacedCredentials: ReplacedSalesforceOrgCredentials | null;
}> {
  const userWithOrgs = await prisma.user.findFirstOrThrow({
    where: { id: userId },
    select: { id: true, salesforceOrgs: true },
  });
  const existingOrg = userWithOrgs.salesforceOrgs.find((org) => org.uniqueId === salesforceOrgUi.uniqueId);

  if (!salesforceOrgUi.uniqueId) {
    throw new Error('uniqueId is required');
  }

  let orgToDelete: Maybe<{ id: number }>;
  /**
   * After a sandbox refresh, the orgId will change but the username will remain the same
   * There cannot be two different orgs with the same username since this is globally unique on Salesforce
   * After a user does a sandbox refresh, this deletes the old org no matter how the user initiated the connection
   */
  if (salesforceOrgUi.organizationId && salesforceOrgUi.username) {
    orgToDelete = userWithOrgs.salesforceOrgs.find(
      ({ uniqueId, username, jetstreamUrl }) =>
        uniqueId !== salesforceOrgUi.uniqueId && username === salesforceOrgUi.username && jetstreamUrl === ENV.JETSTREAM_SERVER_URL,
    );
  }

  if (existingOrg) {
    /**
     * Token refreshes hold this same per-org lock while they call Salesforce (`refreshTokensWithLock`). Taking it here
     * means a reconnect waits for a refresh that is already in flight instead of being overwritten by it afterwards,
     * and a refresh that arrives later finds tokens it did not start with and leaves them alone.
     *
     * The row is read again once the lock is held, so what is written is based on, and `replacedCredentials` is, what
     * the row really held at that moment, including tokens the refresh just rotated. Nothing in here calls Salesforce.
     */
    return prisma.$transaction(
      async (tx) => {
        const lockedOrg = await lockOrgAndRead(tx, existingOrg.id);
        if (!lockedOrg) {
          throw new NotFoundError('The org was removed while it was being reconnected, connect it again');
        }

        const data: Prisma.XOR<Prisma.SalesforceOrgUpdateInput, Prisma.SalesforceOrgUncheckedUpdateInput> = {
          jetstreamOrganizationId: salesforceOrgUi.jetstreamOrganizationId ?? lockedOrg.jetstreamOrganizationId,
          uniqueId: salesforceOrgUi.uniqueId ?? lockedOrg.uniqueId,
          accessToken: salesforceOrgUi.accessToken,
          oauthClient: toStoredOauthClient(salesforceOrgUi.oauthClient),
          instanceUrl: salesforceOrgUi.instanceUrl ?? lockedOrg.instanceUrl,
          loginUrl: salesforceOrgUi.loginUrl ?? lockedOrg.loginUrl,
          userId: salesforceOrgUi.userId ?? lockedOrg.userId,
          email: salesforceOrgUi.email ?? lockedOrg.email,
          label: salesforceOrgUi.label ?? lockedOrg.label,
          organizationId: salesforceOrgUi.organizationId ?? lockedOrg.organizationId,
          username: salesforceOrgUi.username ?? lockedOrg.username,
          displayName: salesforceOrgUi.displayName ?? lockedOrg.displayName,
          thumbnail: salesforceOrgUi.thumbnail ?? lockedOrg.thumbnail,
          apiVersion: salesforceOrgUi.apiVersion ?? lockedOrg.apiVersion,
          orgName: salesforceOrgUi.orgName ?? lockedOrg.orgName,
          orgCountry: salesforceOrgUi.orgCountry ?? lockedOrg.orgCountry,
          orgOrganizationType: salesforceOrgUi.orgOrganizationType ?? lockedOrg.orgOrganizationType,
          orgInstanceName: salesforceOrgUi.orgInstanceName ?? lockedOrg.orgInstanceName,
          orgIsSandbox: salesforceOrgUi.orgIsSandbox ?? lockedOrg.orgIsSandbox,
          orgLanguageLocaleKey: salesforceOrgUi.orgLanguageLocaleKey ?? lockedOrg.orgLanguageLocaleKey,
          orgNamespacePrefix: salesforceOrgUi.orgNamespacePrefix ?? lockedOrg.orgNamespacePrefix,
          orgTrialExpirationDate: salesforceOrgUi.orgTrialExpirationDate
            ? parseISO(salesforceOrgUi.orgTrialExpirationDate)
            : lockedOrg.orgTrialExpirationDate,
          connectionError: null,
          /**
           * Reconnecting issues a brand new refresh token, which restarts Salesforce's inactivity clock.
           * The expiration state has to be reset along with it - otherwise the org still matches the
           * expiration cron's predicate (valid token, no connection error, expiration date in the past)
           * and gets re-expired on the next run, minutes after the user reconnected it.
           */
          lastActivityAt: new Date(),
          expirationScheduledFor: null,
          nextExpirationNotificationDate: null,
          lastExpirationNotificationAt: null,
        };
        data.label = data.label || data.username;
        data.filterText = `${data.username}${data.orgName}${data.label || ''}`;
        const org = await tx.salesforceOrg.update({
          select: SELECT,
          where: { id: lockedOrg.id },
          data,
        });
        if (orgToDelete) {
          await tx.salesforceOrg.delete({ where: { id: orgToDelete.id } });
        }
        const replacedCredentials: ReplacedSalesforceOrgCredentials = {
          encryptedAccessToken: lockedOrg.accessToken,
          oauthClient: getSalesforceOauthClient(lockedOrg.oauthClient),
          instanceUrl: lockedOrg.instanceUrl,
        };
        return { org, created: false, replacedCredentials };
      },
      { timeout: RECONNECT_TRANSACTION_TIMEOUT_MS },
    );
  } else {
    // create new
    const org = await prisma.salesforceOrg.create({
      select: SELECT,
      data: {
        jetstreamUserId2: userWithOrgs.id,
        jetstreamUserId: userWithOrgs.id,
        jetstreamUrl: ENV.JETSTREAM_SERVER_URL,
        jetstreamOrganizationId: salesforceOrgUi.jetstreamOrganizationId,
        label: salesforceOrgUi.label || salesforceOrgUi.username,
        uniqueId: salesforceOrgUi.uniqueId!,
        accessToken: salesforceOrgUi.accessToken,
        oauthClient: toStoredOauthClient(salesforceOrgUi.oauthClient),
        instanceUrl: salesforceOrgUi.instanceUrl!,
        loginUrl: salesforceOrgUi.loginUrl!,
        userId: salesforceOrgUi.userId!,
        email: salesforceOrgUi.email!,
        organizationId: salesforceOrgUi.organizationId!,
        username: salesforceOrgUi.username!,
        displayName: salesforceOrgUi.displayName!,
        thumbnail: salesforceOrgUi.thumbnail,
        apiVersion: salesforceOrgUi.apiVersion,
        orgName: salesforceOrgUi.orgName,
        orgCountry: salesforceOrgUi.orgCountry,
        orgOrganizationType: salesforceOrgUi.orgOrganizationType,
        orgInstanceName: salesforceOrgUi.orgInstanceName,
        orgIsSandbox: salesforceOrgUi.orgIsSandbox,
        orgLanguageLocaleKey: salesforceOrgUi.orgLanguageLocaleKey,
        orgNamespacePrefix: salesforceOrgUi.orgNamespacePrefix,
        orgTrialExpirationDate: salesforceOrgUi.orgTrialExpirationDate && parseISO(salesforceOrgUi.orgTrialExpirationDate),
        connectionError: null,
        // Give a newly connected org a real inactivity base rather than leaving the cron to fall back to updatedAt
        lastActivityAt: new Date(),
        filterText: `${salesforceOrgUi.username}${salesforceOrgUi.orgName}${salesforceOrgUi.label}`,
      },
    });
    if (orgToDelete) {
      await prisma.salesforceOrg.delete({ where: { id: orgToDelete.id } });
    }
    return { org, created: true, replacedCredentials: null };
  }
}

export async function updateSalesforceOrg(userId: string, uniqueId: string, data: { label: string; color?: string | null }) {
  const existingOrg = await prisma.salesforceOrg.findUnique({
    select: { id: true, username: true, label: true, orgName: true, color: true },
    where: findUniqueOrg({ userId, uniqueId }),
  });

  if (!existingOrg) {
    throw new NotFoundError('An org does not exist with the provided input');
  }

  const label = data.label || existingOrg.username;
  const color = isUndefined(data.color) ? existingOrg.color : data.color;

  return await prisma.salesforceOrg.update({
    select: SELECT,
    where: { id: existingOrg.id },
    data: {
      label,
      color,
      filterText: `${existingOrg.username}${existingOrg.orgName}${label}`,
    },
  });
}

export async function moveSalesforceOrg(
  userId: string,
  uniqueId: string,
  data: {
    orgGroupId?: Maybe<string>;
    // @deprecated
    jetstreamOrganizationId?: Maybe<string>;
  },
) {
  const existingOrg = await prisma.salesforceOrg.findUnique({
    select: { id: true },
    where: findUniqueOrg({ userId, uniqueId }),
  });

  if (!existingOrg) {
    throw new NotFoundError('An org does not exist with the provided input');
  }

  const targetGroupId = data.orgGroupId ?? data.jetstreamOrganizationId ?? null;

  // The foreign key accepts any group, so confirm the destination belongs to the caller
  if (targetGroupId) {
    const targetGroup = await prisma.jetstreamOrganization.findFirst({ select: { id: true }, where: { id: targetGroupId, userId } });
    if (!targetGroup) {
      throw new NotFoundError('An org group does not exist with the provided input');
    }
  }

  return await prisma.salesforceOrg.update({
    select: SELECT,
    where: { id: existingOrg.id },
    data: {
      jetstreamOrganizationId: targetGroupId,
    },
  });
}

export async function deleteSalesforceOrg(userId: string, uniqueId: string) {
  const existingOrg = await prisma.salesforceOrg.findUnique({
    select: { id: true, uniqueId: true, username: true, label: true, orgName: true, loginUrl: true, instanceUrl: true, orgIsSandbox: true },
    where: findUniqueOrg({ userId, uniqueId }),
  });

  if (!existingOrg) {
    throw new NotFoundError('An org does not exist with the provided input');
  }

  await prisma.salesforceOrg.delete({
    select: { id: true },
    where: { id: existingOrg.id },
  });

  return existingOrg;
}

export async function updateLastActivity(orgId: number) {
  await prisma.salesforceOrg.update({
    where: { id: orgId },
    data: {
      lastActivityAt: new Date(),
      expirationScheduledFor: null,
      nextExpirationNotificationDate: null,
      lastExpirationNotificationAt: null,
    },
  });
}

export async function clearExpiration(orgId: number, userId: string) {
  await prisma.salesforceOrg.update({
    where: { id: orgId },
    data: {
      lastActivityAt: new Date(),
      expirationScheduledFor: null,
      nextExpirationNotificationDate: null,
      lastExpirationNotificationAt: null,
    },
  });

  /**
   * Logged after the fact and never awaited into the caller's error path: the reset above has already
   * happened, so letting an audit-log failure surface would tell the caller the org is still expiring
   * when the row says otherwise.
   */
  createAuditLog({
    userId,
    action: AuditLogAction.ORG_REACTIVATED,
    resource: AuditLogResource.SALESFORCE_ORG,
    resourceId: orgId.toString(),
    metadata: {
      orgId,
      reactivatedAt: new Date().toISOString(),
    },
  }).catch((err) => {
    logger.error({ orgId, userId, err }, '[ORG][UPDATE] Error writing org reactivation audit log');
  });
}
