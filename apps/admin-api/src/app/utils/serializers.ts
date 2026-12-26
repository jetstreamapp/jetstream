import { AuditLogItem, EntitlementFlags, SubscriptionItem } from '@jetstream/admin/types';
import { prisma } from '@jetstream/api-config';
import { AuditLogResource } from '@jetstream/audit-logs';
import { Contract } from '@jetstream/prisma';
import { and, Condition, ModelAccessor, or } from '@prisma/orm-postgres/orm-client';

export function toIsoString(value: Date): string;
export function toIsoString(value: Date | null | undefined): string | null;
export function toIsoString(value: Date | null | undefined) {
  return value ? value.toISOString() : null;
}

export const ENTITLEMENT_FIELDS = ['chromeExtension', 'googleDrive', 'recordSync', 'desktop', 'analysisTools', 'salesforceCanvas'] as const;

export const SUBSCRIPTION_FIELDS = ['subscriptionId', 'priceId', 'status', 'createdAt'] as const;

type AuditLogAccessor = ModelAccessor<Contract, 'AuditLog', 'public'>;
type AuditLogFilter = (auditLog: AuditLogAccessor) => Condition<Contract>;

export function toEntitlementFlags(entitlements: EntitlementFlags | null | undefined): EntitlementFlags | null {
  return entitlements ? { ...entitlements } : null;
}

export function toSubscriptionItem({
  subscriptionId,
  priceId,
  status,
  createdAt,
}: {
  subscriptionId: string;
  priceId: string;
  status: string;
  createdAt: Date;
}): SubscriptionItem {
  return { subscriptionId, priceId, status, createdAt: createdAt.toISOString() };
}

export async function findAuditLogs(where: AuditLogFilter, limit = 50): Promise<AuditLogItem[]> {
  const auditLogs = await prisma.orm.public.AuditLog.where(where)
    .orderBy((auditLog) => auditLog.createdAt.desc())
    .limit(limit)
    .all();
  return auditLogs.map(({ id, action, resource, resourceId, userId, teamId, metadata, ipAddress, createdAt }) => ({
    id,
    action,
    resource,
    resourceId,
    userId,
    teamId,
    metadata,
    ipAddress,
    createdAt: createdAt.toISOString(),
  }));
}

/**
 * A team's own audit log plus the admin app's entries about it, which are keyed by resource instead of
 * teamId, and the admin app's entries about its Stripe customer
 */
export function teamAuditLogWhere(teamId: string, customerId?: string | null): AuditLogFilter {
  return (auditLog: AuditLogAccessor) =>
    or(
      auditLog.teamId.eq(teamId),
      and(auditLog.resource.eq(AuditLogResource.TEAM), auditLog.resourceId.eq(teamId)),
      ...(customerId ? [and(auditLog.resource.eq(AuditLogResource.STRIPE_CUSTOMER), auditLog.resourceId.eq(customerId))] : []),
    );
}

/** A user's own audit log plus the admin app's entries about their personal Stripe customer */
export function userAuditLogWhere(userId: string, customerId?: string | null): AuditLogFilter {
  return (auditLog: AuditLogAccessor) =>
    or(
      auditLog.userId.eq(userId),
      ...(customerId ? [and(auditLog.resource.eq(AuditLogResource.STRIPE_CUSTOMER), auditLog.resourceId.eq(customerId))] : []),
    );
}
