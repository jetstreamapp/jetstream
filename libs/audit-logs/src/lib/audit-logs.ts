import { logger, prisma } from '@jetstream/api-config';
import { Models, TransactionClient } from '@jetstream/prisma';

export enum AuditLogAction {
  // Org actions
  ORG_ADDED = 'ORG_ADDED',
  ORG_DELETED = 'ORG_DELETED',
  ORG_TOKEN_REFRESHED = 'ORG_TOKEN_REFRESHED',
  ORG_REACTIVATED = 'ORG_REACTIVATED',
  ORG_EXPIRATION_WARNING = 'ORG_EXPIRATION_WARNING',
  ORG_EXPIRED = 'ORG_EXPIRED',
  ORG_CREDENTIALS_EXPIRED = 'ORG_CREDENTIALS_EXPIRED',

  // Team management
  TEAM_UPDATED = 'TEAM_UPDATED',
  LOGIN_CONFIG_UPDATED = 'LOGIN_CONFIG_UPDATED',

  // Team members
  TEAM_MEMBER_ROLE_UPDATED = 'TEAM_MEMBER_ROLE_UPDATED',
  TEAM_MEMBER_STATUS_UPDATED = 'TEAM_MEMBER_STATUS_UPDATED',
  TEAM_SESSION_REVOKED = 'TEAM_SESSION_REVOKED',
  TEAM_MEMBER_ACCESS_PROFILE_UPDATED = 'TEAM_MEMBER_ACCESS_PROFILE_UPDATED',

  // Access profiles
  TEAM_ACCESS_PROFILE_CREATED = 'TEAM_ACCESS_PROFILE_CREATED',
  TEAM_ACCESS_PROFILE_UPDATED = 'TEAM_ACCESS_PROFILE_UPDATED',
  TEAM_ACCESS_PROFILE_DELETED = 'TEAM_ACCESS_PROFILE_DELETED',

  // Invitations
  TEAM_INVITATION_CREATED = 'TEAM_INVITATION_CREATED',
  TEAM_INVITATION_RESENT = 'TEAM_INVITATION_RESENT',
  TEAM_INVITATION_CANCELLED = 'TEAM_INVITATION_CANCELLED',
  TEAM_INVITATION_ACCEPTED = 'TEAM_INVITATION_ACCEPTED',

  // Purchased seats
  TEAM_SEATS_UPDATED = 'TEAM_SEATS_UPDATED',
  TEAM_SEATS_DECREASE_SCHEDULED = 'TEAM_SEATS_DECREASE_SCHEDULED',
  TEAM_SEATS_DECREASE_CANCELLED = 'TEAM_SEATS_DECREASE_CANCELLED',
  TEAM_SEATS_DECREASE_APPLIED = 'TEAM_SEATS_DECREASE_APPLIED',
  TEAM_SEATS_BACKFILLED = 'TEAM_SEATS_BACKFILLED',
  TEAM_MEMBER_ADD_BLOCKED_NO_SEATS = 'TEAM_MEMBER_ADD_BLOCKED_NO_SEATS',
  TEAM_MEMBER_ADD_BLOCKED_PAST_DUE = 'TEAM_MEMBER_ADD_BLOCKED_PAST_DUE',

  // SSO configuration
  SSO_SAML_CONFIG_CREATED = 'SSO_SAML_CONFIG_CREATED',
  SSO_SAML_CONFIG_UPDATED = 'SSO_SAML_CONFIG_UPDATED',
  SSO_SAML_CONFIG_DELETED = 'SSO_SAML_CONFIG_DELETED',
  SSO_OIDC_CONFIG_CREATED = 'SSO_OIDC_CONFIG_CREATED',
  SSO_OIDC_CONFIG_UPDATED = 'SSO_OIDC_CONFIG_UPDATED',
  SSO_OIDC_CONFIG_DELETED = 'SSO_OIDC_CONFIG_DELETED',
  SSO_SETTINGS_UPDATED = 'SSO_SETTINGS_UPDATED',
  SSO_CERT_EXPIRATION_WARNING = 'SSO_CERT_EXPIRATION_WARNING',
  SSO_CERT_EXPIRED = 'SSO_CERT_EXPIRED',

  // Domain verification
  DOMAIN_VERIFICATION_ADDED = 'DOMAIN_VERIFICATION_ADDED',
  DOMAIN_VERIFIED = 'DOMAIN_VERIFIED',
  DOMAIN_DELETED = 'DOMAIN_DELETED',

  // Salesforce Canvas app authorization
  CANVAS_ORG_AUTHORIZED = 'CANVAS_ORG_AUTHORIZED',
  CANVAS_ORG_DELETED = 'CANVAS_ORG_DELETED',
  CANVAS_INSTALLATION_KEY_VIEWED = 'CANVAS_INSTALLATION_KEY_VIEWED',

  // Jetstream admin app. Written with `teamId` unset and the team in `resourceId` so they stay out of a team's own audit log
  ADMIN_TEAM_PROVISIONED = 'ADMIN_TEAM_PROVISIONED',
  ADMIN_TEAM_STRIPE_LINKED = 'ADMIN_TEAM_STRIPE_LINKED',
  ADMIN_TEAM_INVITATION_SENT = 'ADMIN_TEAM_INVITATION_SENT',
  ADMIN_TEAM_INVITATION_RESENT = 'ADMIN_TEAM_INVITATION_RESENT',
  ADMIN_TEAM_INVITATION_REVOKED = 'ADMIN_TEAM_INVITATION_REVOKED',
  ADMIN_TEAM_MEMBER_ADDED = 'ADMIN_TEAM_MEMBER_ADDED',
  ADMIN_TEAM_DOMAIN_APPROVED = 'ADMIN_TEAM_DOMAIN_APPROVED',
  ADMIN_STRIPE_CUSTOMER_PRODUCTION_ORG_UPDATED = 'ADMIN_STRIPE_CUSTOMER_PRODUCTION_ORG_UPDATED',
  ADMIN_FEATURE_FLAG_OVERRIDES_ENABLED = 'ADMIN_FEATURE_FLAG_OVERRIDES_ENABLED',
  ADMIN_FEATURE_FLAG_OVERRIDES_REMOVED = 'ADMIN_FEATURE_FLAG_OVERRIDES_REMOVED',
}

export enum AuditLogResource {
  SALESFORCE_ORG = 'salesforce_org',
  TEAM = 'team',
  TEAM_LOGIN_CONFIG = 'login_config',
  TEAM_MEMBER = 'team_member',
  TEAM_INVITATION = 'team_invitation',
  TEAM_ACCESS_PROFILE = 'team_access_profile',
  TEAM_SEATS = 'team_seats',
  TEAM_SSO_CONFIG = 'sso_config',
  TEAM_DOMAIN_VERIFICATION = 'domain_verification',
  SALESFORCE_CANVAS_ORG = 'salesforce_canvas_org',
  /** A Stripe customer, keyed by its `cus_` id; the linked team or user is in the metadata */
  STRIPE_CUSTOMER = 'stripe_customer',
  /** A feature flag, keyed by its flag key; the affected users or teams are in the metadata */
  FEATURE_FLAG = 'feature_flag',
}

export interface CreateAuditLogParams {
  userId?: string;
  teamId?: string;
  action: AuditLogAction;
  resource: AuditLogResource;
  resourceId?: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
}

/**
 * Column widths from the AuditLog model. The request-derived values are written as received, and a
 * client can send a User-Agent (or an id) longer than its column: without this cap the insert fails
 * and the action it should have recorded leaves no trail at all.
 */
const AUDIT_LOG_COLUMN_LIMITS = {
  resourceId: 255,
  ipAddress: 45,
  userAgent: 500,
} as const;

function fitToColumn(value: string | undefined, maxLength: number): string | undefined {
  if (!value || value.length <= maxLength) {
    return value;
  }
  return value.slice(0, maxLength);
}

export async function createAuditLog(params: CreateAuditLogParams) {
  return await prisma.orm.public.AuditLog.create({
    userId: params.userId,
    teamId: params.teamId,
    action: params.action,
    resource: params.resource,
    resourceId: fitToColumn(params.resourceId, AUDIT_LOG_COLUMN_LIMITS.resourceId),
    metadata: params.metadata as Models.public_AuditLog['metadata'],
    ipAddress: fitToColumn(params.ipAddress, AUDIT_LOG_COLUMN_LIMITS.ipAddress),
    userAgent: fitToColumn(params.userAgent, AUDIT_LOG_COLUMN_LIMITS.userAgent),
  });
}

/**
 * Fire-and-forget audit log helper for team-scoped actions.
 * Never throws so a logging failure cannot affect the request, but a failed write is logged at error
 * level: an audit entry that silently never lands is exactly what an attacker covering their tracks wants.
 */
export function createTeamAuditLog(params: Omit<CreateAuditLogParams, 'teamId'> & { teamId: string }) {
  createAuditLog(params).catch((ex) => {
    logger.error(
      { err: ex, teamId: params.teamId, userId: params.userId, action: params.action, resource: params.resource },
      '[AUDIT_LOG] Failed to write team audit log entry',
    );
  });
}

export async function getAuditLogsByUser(userId: string, limit = 100) {
  return await prisma.orm.public.AuditLog.where({ userId })
    .orderBy((auditLog) => auditLog.createdAt.desc())
    .limit(limit)
    .all();
}

export async function getAuditLogsByResource(resource: AuditLogResource, resourceId: string, limit = 100) {
  return await prisma.orm.public.AuditLog.where({ resource, resourceId })
    .orderBy((auditLog) => auditLog.createdAt.desc())
    .limit(limit)
    .all();
}

export async function getAuditLogsByAction(action: AuditLogAction, limit = 100) {
  return await prisma.orm.public.AuditLog.where({ action })
    .orderBy((auditLog) => auditLog.createdAt.desc())
    .limit(limit)
    .all();
}

export const AUDIT_LOG_PAGE_SIZE = 25;
export const AUDIT_LOG_PAGE_SIZE_MAX = 100;

function selectAuditLogWithUser(auditLogs: TransactionClient['orm']['public']['AuditLog']) {
  return auditLogs.include('user', (user) => user.select('id', 'name', 'email'));
}

export async function getTeamAuditLogs({
  teamId,
  limit,
  cursor,
  startDate,
  endDate,
}: {
  teamId: string;
  limit?: number;
  cursor?: { id: string };
  startDate?: Date;
  endDate?: Date;
}) {
  const take = Math.min(Math.max(limit ?? AUDIT_LOG_PAGE_SIZE, 1), AUDIT_LOG_PAGE_SIZE_MAX);

  // The page starts after the cursor entry, which must be one of this team's
  const cursorEntry = cursor ? await prisma.orm.public.AuditLog.where({ id: cursor.id, teamId }).select('id').first() : null;
  if (cursor && !cursorEntry) {
    return { records: [], hasMore: false, nextCursor: null };
  }

  const records = await prisma.orm.public.AuditLog.with(selectAuditLogWithUser)
    .where({ teamId })
    .with((query) => startDate && query.where((auditLog) => auditLog.createdAt.gte(startDate)))
    .with((query) => endDate && query.where((auditLog) => auditLog.createdAt.lte(endDate)))
    // Entries can share a timestamp, so the id keeps the order stable from one page to the next
    .orderBy([(auditLog) => auditLog.createdAt.desc(), (auditLog) => auditLog.id.desc()])
    // Compared in the database against the cursor row itself: `createdAt` has microseconds, which a Date would drop
    .with(
      (query) =>
        cursorEntry &&
        query.where((auditLog, { fns }) =>
          fns.raw`(${auditLog.createdAt}, ${auditLog.id}) < (SELECT "createdAt", "id" FROM "audit_log" WHERE "id" = ${cursorEntry.id}::uuid)`.returns(
            'pg/bool@1',
          ),
        ),
    )
    .limit(take + 1) // fetch one extra to detect hasMore
    .all();

  const hasMore = records.length > take;
  return {
    records: records.slice(0, take),
    hasMore,
    nextCursor: hasMore ? records[take - 1].id : null,
  };
}

export const AUDIT_LOG_EXPORT_MAX_RECORDS = 10_000;

/** Newest entries first. `truncated` means older entries in the range were left out to stay within the record limit. */
export async function getTeamAuditLogsForExport({ teamId, startDate, endDate }: { teamId: string; startDate: Date; endDate: Date }) {
  const records = await prisma.orm.public.AuditLog.with(selectAuditLogWithUser)
    .where({ teamId })
    .where((auditLog) => auditLog.createdAt.gte(startDate))
    .where((auditLog) => auditLog.createdAt.lte(endDate))
    .orderBy((auditLog) => auditLog.createdAt.desc())
    .limit(AUDIT_LOG_EXPORT_MAX_RECORDS + 1) // fetch one extra to detect truncation
    .all();
  return {
    records: records.slice(0, AUDIT_LOG_EXPORT_MAX_RECORDS),
    truncated: records.length > AUDIT_LOG_EXPORT_MAX_RECORDS,
  };
}
