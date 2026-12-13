import { z } from 'zod';
import { TeamAccessProfileSchema } from './access-profile.types';

export type TeamGlobalAction = 'view-auth-activity' | 'view-user-sessions' | 'team-member-invite' | 'view-audit-log' | 'manage-seats';

/** Upper bound for self-serve seat purchases; larger teams go through sales. */
export const MAX_TEAM_SEATS = 500;
export type TeamUserAction = 'deactivate' | 'reactivate' | 'edit';
export type TeamInvitationAction = 'cancel-invite' | 'resend-invite';

export interface TeamMemberTableAction {
  type: 'MEMBER';
  member: TeamUserFacing['members'][number];
  action: TeamUserAction;
}
export interface TeamInvitationTableAction {
  type: 'INVITATION';
  invitation: TeamUserFacing['invitations'][number];
  action: TeamInvitationAction;
}
export type TeamTableAction = TeamMemberTableAction | TeamInvitationTableAction;

export const TEAM_MEMBER_ROLE_ADMIN = 'ADMIN';
export const TEAM_MEMBER_ROLE_BILLING = 'BILLING';
export const TEAM_MEMBER_ROLE_MEMBER = 'MEMBER';
export const TeamMemberRoleSchema = z.enum([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING, TEAM_MEMBER_ROLE_MEMBER]);
export const BILLABLE_ROLES = new Set([TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_MEMBER]);

// Indicates the roles that a team member can assign to another team member based on their current role
export const TEAM_MEMBER_ROLE_ACCESS = {
  [TEAM_MEMBER_ROLE_ADMIN]: [TEAM_MEMBER_ROLE_ADMIN, TEAM_MEMBER_ROLE_BILLING, TEAM_MEMBER_ROLE_MEMBER],
  [TEAM_MEMBER_ROLE_BILLING]: [TEAM_MEMBER_ROLE_BILLING, TEAM_MEMBER_ROLE_MEMBER],
  [TEAM_MEMBER_ROLE_MEMBER]: [],
};

/** Whether a member holding `actorRole` may modify a member or invitation holding `role`, or assign `role`. */
export function canTeamRoleManageRole(actorRole: string | null | undefined, role: string): boolean {
  const manageableRoles: readonly string[] = TEAM_MEMBER_ROLE_ACCESS[actorRole as TeamMemberRole] ?? [];
  return manageableRoles.includes(role);
}

/**
 * Assigning access profiles is limited to admins. BILLING can still invite and manage members, and their
 * invitations receive the team default profile. `undefined` means the request leaves the profile untouched.
 */
export function canTeamRoleAssignAccessProfile(actorRole: string | null | undefined, accessProfileId: string | null | undefined): boolean {
  return accessProfileId === undefined || actorRole === TEAM_MEMBER_ROLE_ADMIN;
}

/** Members cannot change their own role; `currentRole` is the role they hold before the request. */
export function isOwnTeamRoleChange({
  actorUserId,
  targetUserId,
  currentRole,
  requestedRole,
}: {
  actorUserId: string;
  targetUserId: string;
  currentRole: string;
  requestedRole: string | null | undefined;
}): boolean {
  return actorUserId === targetUserId && !!requestedRole && requestedRole !== currentRole;
}

/**
 * A stored OIDC client secret is masked in the UI, so it may only be kept when the request still targets the
 * same IdP client. Changing the issuer or client id requires entering the secret again.
 */
export function isSameOidcClient(existing: { issuer: string; clientId: string }, requested: { issuer: string; clientId: string }): boolean {
  // Trailing slashes are stripped with a loop rather than /\/+$/, which backtracks quadratically on long runs of slashes
  const normalizeIssuer = (issuer: string) => {
    const trimmedIssuer = issuer.trim();
    let endIndex = trimmedIssuer.length;
    while (endIndex > 0 && trimmedIssuer[endIndex - 1] === '/') {
      endIndex--;
    }
    return trimmedIssuer.slice(0, endIndex);
  };
  return normalizeIssuer(existing.issuer) === normalizeIssuer(requested.issuer) && existing.clientId === requested.clientId;
}

export const TEAM_STATUS_ACTIVE = 'ACTIVE';
export const TEAM_STATUS_INACTIVE = 'INACTIVE';
export const TeamStatusSchema = z.enum([TEAM_STATUS_ACTIVE, TEAM_STATUS_INACTIVE]);

// has active subscriptions and none are past due
export const TEAM_BILLING_STATUS_ACTIVE = 'ACTIVE';
// has no active subscriptions or any are past due
export const TEAM_BILLING_STATUS_PAST_DUE = 'PAST_DUE';
// manual billing is enabled (subscription state is ignored)
export const TEAM_BILLING_STATUS_MANUAL = 'MANUAL';
export const TeamBillingStatusSchema = z.enum([TEAM_BILLING_STATUS_ACTIVE, TEAM_BILLING_STATUS_PAST_DUE, TEAM_BILLING_STATUS_MANUAL]);

export const TEAM_MEMBER_STATUS_ACTIVE = 'ACTIVE';
export const TEAM_MEMBER_STATUS_INACTIVE = 'INACTIVE';
export const TeamMemberStatusSchema = z.enum([TEAM_MEMBER_STATUS_ACTIVE, TEAM_MEMBER_STATUS_INACTIVE]);

const DateStringSchema = z.union([z.string(), z.date()]).transform((value) => {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return value;
});

export const TeamUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  lastLoggedIn: DateStringSchema.nullable(),
  emailVerified: z.boolean(),
  passwordUpdatedAt: DateStringSchema.nullable(),
  hasPasswordSet: z.boolean(),
  authFactors: z
    .object({
      enabled: z.boolean(),
      type: z.string(),
    })
    .array(),
  identities: z
    .object({
      email: z.string(),
      username: z.string(),
      provider: z.string(),
      isPrimary: z.boolean(),
      type: z.string(),
      samlConfiguration: z.object({ name: z.string() }).nullable(),
      oidcConfiguration: z.object({ name: z.string() }).nullable(),
    })
    .array(),
});

export const TeamOrgSchema = z.object({
  uniqueId: z.string(),
  displayName: z.string(),
  instanceUrl: z.string(),
  organizationId: z.string(),
  userId: z.string(),
  username: z.string(),
  jetstreamUserId2: z.string(),
});

export const TeamMemberSchema = z.object({
  userId: z.string(),
  role: TeamMemberRoleSchema,
  status: TeamMemberStatusSchema,
  /** NULL means full access */
  accessProfileId: z.string().nullish().default(null),
  user: TeamUserSchema,
  createdAt: DateStringSchema,
  updatedAt: DateStringSchema,
});

export const TeamEntitlementSchema = z.object({
  chromeExtension: z.boolean().optional().default(false),
  googleDrive: z.boolean().optional().default(false),
  desktop: z.boolean().optional().default(false),
  recordSync: z.boolean().optional().default(false),
  salesforceCanvas: z.boolean().optional().default(false),
});

export const TeamLoginConfigSchema = z.object({
  allowedMfaMethods: z.enum(['otp', 'email']).array().optional().default(['email', 'otp']),
  allowedProviders: z.enum(['credentials', 'google', 'salesforce']).array().optional().default(['credentials', 'google', 'salesforce']),
  allowIdentityLinking: z.boolean().optional().default(true),
  requireMfa: z.boolean().optional().default(false),
  ssoRequireMfa: z.boolean().optional().default(false),
  autoAddToTeam: z.boolean().optional().default(false),
});
export const TeamLoginConfigRequestSchema = TeamLoginConfigSchema;

export const LoginConfigurationMdaDisplayNames: Record<TeamLoginConfigRequest['allowedMfaMethods'][number], string> = {
  otp: 'Authenticator App',
  email: 'Email',
};

export const LoginConfigurationIdentityDisplayNames: Record<TeamLoginConfigRequest['allowedProviders'][number], string> = {
  credentials: 'Username + Password',
  google: 'Google',
  salesforce: 'Salesforce',
};

export const TeamSubscriptionSchema = z.object({
  id: z.string(),
  teamId: z.string(),
  customerId: z.string(),
  productId: z.string().nullish(),
  subscriptionId: z.string(),
  priceId: z.string(),
  status: z.enum(['ACTIVE', 'CANCELED', 'INCOMPLETE', 'INCOMPLETE_EXPIRED', 'PAST_DUE', 'PAUSED', 'TRIALING', 'UNPAID']),
  createdAt: DateStringSchema,
  updatedAt: DateStringSchema,
});

export const TeamInviteUserFacingSchema = z.object({
  id: z.string(),
  email: z.email(),
  role: TeamMemberRoleSchema,
  accessProfileId: z.string().nullish().default(null),
  expiresAt: DateStringSchema,
  lastSentAt: DateStringSchema,
  createdAt: DateStringSchema,
  updatedAt: DateStringSchema,
});

/**
 * Seat accounting for a team, computed on the server so every surface shares one definition.
 * A seat is used by an ACTIVE Admin or Member and reserved by an unexpired invitation for one of
 * those roles; Billing-role users never need a seat.
 */
export const TeamSeatSummarySchema = z.object({
  /** Purchased seats (the enforced cap); null means unlimited, which only manual-billing teams can be */
  purchased: z.number().int().min(0).nullable(),
  /** Target of a decrease scheduled for the end of the current billing period */
  pending: z.number().int().min(0).nullable(),
  pendingEffectiveAt: DateStringSchema.nullable(),
  /** The cap in force for adding members: min(purchased, pending) */
  effective: z.number().int().min(0).nullable(),
  used: z.number().int().min(0),
  reserved: z.number().int().min(0),
  /** effective - used - reserved; negative when over-allocated, null when unlimited */
  available: z.number().int().nullable(),
  isUnlimited: z.boolean(),
  isOverAllocated: z.boolean(),
  /** Seats a legacy flat-first-tier price covers; the seat count can never go below this */
  includedSeats: z.number().int().min(0),
});
export type TeamSeatSummary = z.infer<typeof TeamSeatSummarySchema>;

export const TeamUserFacingSchema = z.object({
  id: z.string(),
  name: z.string().max(255).min(1),
  status: TeamStatusSchema,
  billingStatus: TeamBillingStatusSchema,
  sharedOrgs: TeamOrgSchema.array(),
  members: TeamMemberSchema.array(),
  invitations: TeamInviteUserFacingSchema.array(),
  accessProfiles: TeamAccessProfileSchema.array().default([]),
  loginConfig: TeamLoginConfigSchema.nullable(),
  billingAccount: z
    .object({
      customerId: z.string(),
      manualBilling: z.boolean(),
      licenseCountLimit: z.number().min(0).nullable().default(null),
    })
    .nullable(),
  seats: TeamSeatSummarySchema,
  createdAt: DateStringSchema,
  updatedAt: DateStringSchema,
});

export const TeamSeatChangePreviewRequestSchema = z.object({
  seats: z.number().int().min(1).max(MAX_TEAM_SEATS),
});
export type TeamSeatChangePreviewRequest = z.infer<typeof TeamSeatChangePreviewRequestSchema>;

export const TeamSeatUpdateRequestSchema = z.object({
  seats: z.number().int().min(1).max(MAX_TEAM_SEATS),
  /** The seat count the admin saw when previewing, so a concurrent change is rejected instead of applied blindly */
  expectedCurrentSeats: z.number().int().min(0),
  /** A scheduled decrease changes the pending count without changing the purchased count. */
  expectedPendingSeats: z.number().int().positive().optional(),
  /** Unix seconds captured at preview; required for increases so the charge matches the previewed amount */
  prorationDate: z.number().int().nullish(),
});
export type TeamSeatUpdateRequest = z.infer<typeof TeamSeatUpdateRequestSchema>;

export const TeamSeatChangeTypeSchema = z.enum(['INCREASE', 'DECREASE', 'CANCEL_PENDING_DECREASE', 'NONE']);
export type TeamSeatChangeType = z.infer<typeof TeamSeatChangeTypeSchema>;

export interface TeamSeatChangePreview {
  changeType: TeamSeatChangeType;
  currentSeats: number;
  requestedSeats: number;
  /** Lowest count the team can move to: active members plus pending invitations, or the plan's included seats */
  minimumSeats: number;
  /** Dollars; 0 unless changeType is INCREASE */
  amountDueNow: number;
  /** Unix seconds captured at preview; echo back on commit for an INCREASE */
  prorationDate: number | null;
  nextInvoice: { amount: number; date: string };
  interval: 'MONTH' | 'YEAR';
  effectiveAt: string;
  replacesPendingDecrease: { seats: number; effectiveAt: string } | null;
  hasDiscount: boolean;
}

export interface TeamSeatChangeResult {
  changeType: TeamSeatChangeType;
  seats: number;
  effectiveAt: string;
  invoice: { id: string; status: string | null; amountDue: number; hostedInvoiceUrl: string | null } | null;
}

export interface TeamSeatUpdateResponse {
  team: TeamUserFacing;
  result: TeamSeatChangeResult;
}

export const TEAM_SEAT_ERROR_CODES = [
  'SEATS_MANUAL_BILLING',
  'SEATS_NO_SUBSCRIPTION',
  'SEATS_PAST_DUE',
  'SEATS_SUBSCRIPTION_CANCELING',
  'SEATS_BLOCKED_BY_SCHEDULE',
  'SEATS_BELOW_MINIMUM',
  'SEATS_ALREADY_SUBSCRIBED',
  'PREVIEW_EXPIRED',
  'STALE_PREVIEW',
  'PAYMENT_FAILED',
] as const;
export type TeamSeatErrorCode = (typeof TEAM_SEAT_ERROR_CODES)[number];

/** Which membership operation was blocked; ACCEPT_INVITATION converts a reserved seat rather than taking a new one */
export type TeamSeatCheckKind = 'ADD' | 'ACCEPT_INVITATION';
export type TeamSeatLimitErrorCode = 'NO_SEATS' | 'PAST_DUE';

/**
 * accessProfileId: omitted applies the team default profile, null is full access
 *
 * The team request schemas must keep stripping unknown keys (no strictObject): clients from before access
 * profiles still send a legacy `features` array, which is ignored.
 */
export const TeamInvitationRequestSchema = z.object({
  email: z.email().toLowerCase(),
  role: TeamMemberRoleSchema.optional().default('MEMBER'),
  accessProfileId: z.uuid().nullish(),
});
export type TeamInvitationRequest = z.infer<typeof TeamInvitationRequestSchema>;

/**
 * accessProfileId: omitted leaves the current value, null is full access
 */
export const TeamInvitationUpdateRequestSchema = z.object({
  role: TeamMemberRoleSchema.optional(),
  accessProfileId: z.uuid().nullish(),
});
export type TeamInvitationUpdateRequest = z.infer<typeof TeamInvitationUpdateRequestSchema>;

/**
 * accessProfileId: omitted leaves the current value, null is full access
 */
export const TeamMemberUpdateRequestSchema = z.object({
  role: TeamMemberRoleSchema.optional(),
  accessProfileId: z.uuid().nullish(),
});
export type TeamMemberUpdateRequest = z.infer<typeof TeamMemberUpdateRequestSchema>;

export const TeamMemberStatusUpdateRequestSchema = z.object({
  role: TeamMemberRoleSchema.nullish(),
  status: z.enum([TEAM_MEMBER_STATUS_ACTIVE, TEAM_MEMBER_STATUS_INACTIVE]),
});
export type TeamMemberStatusUpdateRequest = z.infer<typeof TeamMemberStatusUpdateRequestSchema>;

/**
 * SSO_REQUIRED - the invitee has to sign out and sign in with SSO, which joins the team as part of signing in
 * SSO_UNAVAILABLE - the team requires SSO but the invitee's email domain is not verified for it, so only an admin can help
 */
export type TeamInviteSessionAction = 'CURRENT_PROVIDER_INVALID' | 'SSO_REQUIRED' | 'SSO_UNAVAILABLE';

export interface TeamInviteVerificationResponse {
  teamName: string;
  canEnroll: boolean;
  session: {
    expireOnAcceptance: boolean;
    action: TeamInviteSessionAction;
    message: string | null;
  };
  mfa: {
    isValid: boolean;
    action: string;
    message: string | null;
    allowedMethods: TeamLoginConfig['allowedMfaMethods'];
  };
  identityProvider: {
    isValid: boolean;
    action: string;
    message: string | null;
    allowedProviders: TeamLoginConfig['allowedProviders'];
  };
  linkedIdentities: {
    isValid: boolean;
    action: string;
    message: string | null;
  };
}

export const TeamVerificationStatusSchema = z.enum(['PENDING', 'VERIFIED']);
export type TeamVerificationStatus = z.infer<typeof TeamVerificationStatusSchema>;

export const DomainVerificationSchema = z.object({
  id: z.string(),
  domain: z.string(),
  teamId: z.string(),
  status: TeamVerificationStatusSchema,
  verificationCode: z.string(),
  verifiedAt: DateStringSchema.nullable(),
  /** A PENDING claim is only held until this time; after that it must be re-created, which issues a new code */
  expiresAt: DateStringSchema,
  createdAt: DateStringSchema,
  updatedAt: DateStringSchema,
});
export type DomainVerification = z.infer<typeof DomainVerificationSchema>;

/**
 * A PENDING domain claim that passed its expiry can no longer be verified and no longer reserves
 * the domain. VERIFIED domains never expire.
 */
export function isDomainVerificationExpired(
  { status, expiresAt }: { status: string; expiresAt: string | Date },
  now = new Date(),
): boolean {
  return status === TeamVerificationStatusSchema.enum.PENDING && new Date(expiresAt).getTime() <= now.getTime();
}

export type TeamMemberRole = z.infer<typeof TeamMemberRoleSchema>;
export type TeamStatus = z.infer<typeof TeamStatusSchema>;
export type TeamMemberStatus = z.infer<typeof TeamMemberStatusSchema>;
export type TeamBillingStatus = z.infer<typeof TeamBillingStatusSchema>;

export type TeamUser = z.infer<typeof TeamUserSchema>;
export type TeamOrg = z.infer<typeof TeamOrgSchema>;
export type TeamMember = z.infer<typeof TeamMemberSchema>;
export type TeamEntitlement = z.infer<typeof TeamEntitlementSchema>;
export type TeamLoginConfig = z.infer<typeof TeamLoginConfigSchema>;
export type TeamLoginConfigRequest = z.infer<typeof TeamLoginConfigRequestSchema>;
export type TeamUserFacing = z.infer<typeof TeamUserFacingSchema>;
export type TeamSubscription = z.infer<typeof TeamSubscriptionSchema>;
export type TeamInviteUserFacing = z.infer<typeof TeamInviteUserFacingSchema>;

export type VerifyInvitationResponse = { success: true; inviteVerification: TeamInviteVerificationResponse } | { success: false };

export interface AuditLogUserFacing {
  id: string;
  action: string;
  resource: string;
  resourceId: string | null;
  metadata: Record<string, unknown> | null;
  performedBy: { id: string; name: string; email: string } | null;
  ipAddress: string | null;
  createdAt: string; // ISO string
}

export interface AuditLogPageResponse {
  records: AuditLogUserFacing[];
  hasMore: boolean;
  nextCursor: string | null;
}
