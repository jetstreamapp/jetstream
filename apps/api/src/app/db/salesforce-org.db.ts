/* eslint-disable @typescript-eslint/no-non-null-assertion */
import { ENV, logger, prisma } from '@jetstream/api-config';
import { AuditLogAction, AuditLogResource, createAuditLog } from '@jetstream/audit-logs';
import { Prisma, SalesforceOrg } from '@jetstream/prisma';
import { Maybe, SalesforceOrgUi } from '@jetstream/types';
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
 * Coordinates Salesforce refresh-token rotation across cluster workers.
 *
 * Holds a per-org Postgres advisory lock for the duration of the transaction. Inside the lock,
 * re-reads the current encrypted tokens from the source of truth and runs an optimistic check:
 *   - If the DB's accessToken no longer matches the caller's stale token, another worker already
 *     completed the rotation. Returns the canonical tokens without calling Salesforce.
 *   - Otherwise this caller is the chosen refresher: invokes `callSalesforce` with the canonical
 *     refresh token, encrypts the result, persists, and returns the new tokens.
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
  callSalesforce: (currentRefreshToken: string) => Promise<{ access_token: string; refresh_token?: string }>;
}): Promise<{ accessToken: string; refreshToken: string; refreshed: boolean }> {
  return prisma.$transaction(
    async (tx) => {
      // Per-org advisory lock. Other workers attempting to refresh the same org block here until
      // this transaction commits or rolls back. Auto-released on transaction end.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${orgId})`;

      const freshOrg = await tx.salesforceOrg.findUnique({ where: { id: orgId } });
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

      const { access_token: newAccessToken, refresh_token: rotatedRefreshToken } = await callSalesforce(freshRefreshToken);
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
    {
      // The transaction wraps a Salesforce HTTP call (bounded internally by a 15s AbortSignal).
      // Set the tx timeout slightly above that so the fetch aborts first and we get a clean
      // "SF auth endpoint is unreachable" error rather than a confusing Prisma P2028.
      timeout: 20_000,
    },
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

export async function createOrUpdateSalesforceOrg(userId: string, salesforceOrgUi: Partial<SalesforceOrgUi>) {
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
    const data: Prisma.XOR<Prisma.SalesforceOrgUpdateInput, Prisma.SalesforceOrgUncheckedUpdateInput> = {
      jetstreamOrganizationId: salesforceOrgUi.jetstreamOrganizationId ?? existingOrg.jetstreamOrganizationId,
      uniqueId: salesforceOrgUi.uniqueId ?? existingOrg.uniqueId,
      accessToken: salesforceOrgUi.accessToken ?? existingOrg.accessToken,
      instanceUrl: salesforceOrgUi.instanceUrl ?? existingOrg.instanceUrl,
      loginUrl: salesforceOrgUi.loginUrl ?? existingOrg.loginUrl,
      userId: salesforceOrgUi.userId ?? existingOrg.userId,
      email: salesforceOrgUi.email ?? existingOrg.email,
      label: salesforceOrgUi.label ?? existingOrg.label,
      organizationId: salesforceOrgUi.organizationId ?? existingOrg.organizationId,
      username: salesforceOrgUi.username ?? existingOrg.username,
      displayName: salesforceOrgUi.displayName ?? existingOrg.displayName,
      thumbnail: salesforceOrgUi.thumbnail ?? existingOrg.thumbnail,
      apiVersion: salesforceOrgUi.apiVersion ?? existingOrg.apiVersion,
      orgName: salesforceOrgUi.orgName ?? existingOrg.orgName,
      orgCountry: salesforceOrgUi.orgCountry ?? existingOrg.orgCountry,
      orgOrganizationType: salesforceOrgUi.orgOrganizationType ?? existingOrg.orgOrganizationType,
      orgInstanceName: salesforceOrgUi.orgInstanceName ?? existingOrg.orgInstanceName,
      orgIsSandbox: salesforceOrgUi.orgIsSandbox ?? existingOrg.orgIsSandbox,
      orgLanguageLocaleKey: salesforceOrgUi.orgLanguageLocaleKey ?? existingOrg.orgLanguageLocaleKey,
      orgNamespacePrefix: salesforceOrgUi.orgNamespacePrefix ?? existingOrg.orgNamespacePrefix,
      orgTrialExpirationDate: salesforceOrgUi.orgTrialExpirationDate
        ? parseISO(salesforceOrgUi.orgTrialExpirationDate)
        : existingOrg.orgTrialExpirationDate,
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
    // update existing
    const org = await prisma.salesforceOrg.update({
      select: SELECT,
      where: { id: existingOrg.id },
      data,
    });
    if (orgToDelete) {
      await prisma.salesforceOrg.delete({ where: { id: orgToDelete.id } });
    }
    return { org, created: false };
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
        accessToken: salesforceOrgUi.accessToken!,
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
    return { org, created: true };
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
