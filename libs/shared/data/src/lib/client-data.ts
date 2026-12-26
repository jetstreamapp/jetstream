/* eslint-disable @typescript-eslint/no-explicit-any */
import { READ_METADATA_MAX_FULL_NAMES, type ScratchOrgCreateRequestInput } from '@jetstream/api-types';
import type {
  LoginActivityUserFacing,
  LoginConfiguration,
  LoginConfigurationUI,
  LoginConfigurationWithCallbacks,
  OidcConfiguration,
  OtpEnrollmentData,
  PendingEmailChange,
  Providers,
  SamlConfiguration,
  StepUpAvailableMethods,
  StepUpChallengeResponse,
  StepUpMethod,
  StepUpPurpose,
  StepUpVerifyResponse,
  TwoFactorTypeWithoutEmail,
  UserProfileAuthFactor,
  UserProfileUiWithIdentities,
  UserSessionAndExtTokensAndActivityWithLocation,
  UserSessionWithLocationAndUser,
} from '@jetstream/auth/types';
import { logger } from '@jetstream/shared/client-logger';
import { HTTP, MIME_TYPES } from '@jetstream/shared/constants';
import {
  gzipEncodeText,
  hasIncompleteSubqueries,
  isIncompleteSubqueryResult,
  isSubqueryResult,
  mergeSubqueryResults,
  splitArrayToMaxSize,
} from '@jetstream/shared/utils';
import {
  AnonymousApexResponse,
  ApexCompletionResponse,
  ApiResponse,
  AppInfo,
  AsyncResult,
  AuditLogPageResponse,
  BulkApiCreateJobRequestPayload,
  BulkApiDownloadType,
  BulkJob,
  BulkJobBatchInfo,
  BulkJobWithBatches,
  CancelDeployResult,
  ChildRelationship,
  ColorScheme,
  CreateSalesforceCanvasOrgRequest,
  DeployOptions,
  DeployResult,
  DescribeGlobalResult,
  DescribeMetadataResult,
  DescribeSObjectResult,
  DomainVerification,
  FileNameFormat,
  GenericRequestPayload,
  GoogleFileApiResponse,
  GoogleUserInfo,
  HttpMethod,
  InputReadFileContent,
  JetstreamPricesByLookupKey,
  ListMetadataQuery,
  ListMetadataResult,
  ListMetadataResultRaw,
  ManualRequestPayload,
  ManualRequestResponse,
  Maybe,
  OperationReturnType,
  OrgGroup,
  QueryResult,
  QueryResults,
  RecordResult,
  RetrieveResult,
  SalesforceApiRequest,
  SalesforceCanvasInstallationKey,
  SalesforceCanvasOrg,
  SalesforceOrgUi,
  ScratchOrgCreateResponse,
  SobjectCollectionResponse,
  SobjectOperation,
  SoqlQueryFormatOptions,
  StripePriceKey,
  StripeUserFacingCustomer,
  SyncV2Op,
  SyncV2Response,
  SyncV2ResponseSchema,
  TeamAccessProfileRequest,
  TeamAccessProfileUpdateRequest,
  TeamInvitationRequest,
  TeamInvitationUpdateRequest,
  TeamInviteUserFacing,
  TeamLoginConfigRequest,
  TeamMemberRole,
  TeamMemberStatus,
  TeamMemberUpdateRequest,
  TeamSeatChangePreview,
  TeamSeatUpdateRequest,
  TeamSeatUpdateResponse,
  TeamUserFacing,
  UpdateSalesforceCanvasOrgRequest,
  UserProfileUi,
  VerifyInvitationResponse,
} from '@jetstream/types';
import { parseISO } from 'date-fns/parseISO';
import isFunction from 'lodash/isFunction';
import isNil from 'lodash/isNil';
import {
  AxiosAdapterConfig,
  getCachedMetadataRequest,
  handleExternalRequest,
  handleRequest,
  transformListMetadataResponse,
} from './client-data-data-helper';
import { ApiRequestError, REQUEST_CANCELED_MESSAGE } from './client-data-errors';
import type { CachedMetadata } from './client-data-revalidation';
import { getStandardValueSetTypes } from './standardValueSet';

export interface PaginationCursorParams {
  limit?: number;
  cursorId?: number | string;
}

//// LANDING PAGE ROUTES

function unwrapResponseIgnoreCache<T>(response: ApiResponse<T>) {
  return response.data;
}

// duplicated here to avoid circular dependency :shrug:
function convertDateToLocale(dateOrIsoDateString?: string | Date, options?: Intl.DateTimeFormatOptions): string | undefined {
  if (isNil(dateOrIsoDateString)) {
    return dateOrIsoDateString;
  }
  const date = dateOrIsoDateString instanceof Date ? dateOrIsoDateString : parseISO(dateOrIsoDateString);
  if (!options) {
    return date.toLocaleString();
  } else {
    return new Intl.DateTimeFormat(navigator.language, options).format(date);
  }
}

//// APPLICATION ROUTES

export async function checkHeartbeat(): Promise<AppInfo> {
  const heartbeat = await handleRequest<AppInfo>({
    method: 'GET',
    url: '/api/heartbeat',
  }).then(unwrapResponseIgnoreCache);
  try {
    heartbeat?.announcements?.forEach((item) => {
      item?.replacementDates?.forEach(({ key, value }) => {
        item.content = item.content.replaceAll(key, new Date(value).toLocaleString());
      });
    });
  } catch {
    logger.warn('Unable to parse announcements');
  }
  return heartbeat;
}

export async function verifyInvitation({ teamId, token }: { teamId: string; token: string }): Promise<VerifyInvitationResponse> {
  return handleRequest({ method: 'GET', url: `/api/teams/${teamId}/invitations/${token}/verify` }).then(unwrapResponseIgnoreCache);
}

export async function acceptInvitation({
  teamId,
  token,
}: {
  teamId: string;
  token: string;
}): Promise<{ success: true; redirectUrl: string } | { error: true; message: string; data: unknown }> {
  return handleRequest({ method: 'POST', url: `/api/teams/${teamId}/invitations/${token}/accept` }).then(unwrapResponseIgnoreCache);
}

export async function getTeam(teamId: string): Promise<TeamUserFacing> {
  return handleRequest({ method: 'GET', url: `/api/teams/${teamId}` }).then(unwrapResponseIgnoreCache);
}

export async function updateTeam(teamId: string, payload: { name: string }): Promise<TeamUserFacing> {
  return handleRequest({ method: 'PUT', url: `/api/teams/${teamId}`, data: payload }).then(unwrapResponseIgnoreCache);
}

export async function revokeTeamUserSession(teamId: string, sessionId: string): Promise<void> {
  return handleRequest({ method: 'DELETE', url: `/api/teams/${teamId}/sessions/${sessionId}` }).then(unwrapResponseIgnoreCache);
}

export async function getTeamUserSessions(
  teamId: string,
  params?: PaginationCursorParams,
): Promise<{ sessions: UserSessionWithLocationAndUser[]; currentSessionId: string }> {
  return handleRequest({ method: 'GET', url: `/api/teams/${teamId}/sessions`, params }).then(unwrapResponseIgnoreCache);
}

export async function getTeamAuthActivity(teamId: string, params?: PaginationCursorParams): Promise<LoginActivityUserFacing[]> {
  return handleRequest({ method: 'GET', url: `/api/teams/${teamId}/auth-activity`, params }).then(unwrapResponseIgnoreCache);
}

/**
 * @param stepUpNonce omitted on the first attempt when the tab has no grant - the server responds 403
 * to ask for re-authentication (see useStepUpAuth).
 */
export async function updateTeamLoginConfiguration(
  teamId: string,
  data: TeamLoginConfigRequest,
  stepUpNonce?: string,
): Promise<TeamUserFacing> {
  return handleRequest({ method: 'POST', url: `/api/teams/${teamId}/login-configuration`, data: { ...data, stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

/**
 * The team calls below that take a `stepUpNonce` change how members sign in or who administers the team. They follow
 * the same two-step shape as updateTeamLoginConfiguration: without a valid grant the server responds 403 to ask for
 * re-authentication, and the call is retried with the nonce that verification returns (see useStepUpAuth).
 *
 * For the two member calls the server only asks when the request carries a `role`.
 */
export async function updateTeamMember(
  teamId: string,
  userId: string,
  data: TeamMemberUpdateRequest,
  stepUpNonce?: string,
): Promise<TeamUserFacing> {
  return handleRequest({ method: 'PUT', url: `/api/teams/${teamId}/members/${userId}`, data: { ...data, stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function updateTeamMemberStatus(
  teamId: string,
  userId: string,
  data: { status: TeamMemberStatus; role?: Maybe<TeamMemberRole> },
  stepUpNonce?: string,
): Promise<TeamUserFacing> {
  return handleRequest({ method: 'PUT', url: `/api/teams/${teamId}/members/${userId}/status`, data: { ...data, stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function createTeamAccessProfile(teamId: string, data: TeamAccessProfileRequest): Promise<TeamUserFacing> {
  return handleRequest({ method: 'POST', url: `/api/teams/${teamId}/access-profiles`, data }).then(unwrapResponseIgnoreCache);
}

export async function updateTeamAccessProfile(
  teamId: string,
  accessProfileId: string,
  data: TeamAccessProfileUpdateRequest,
): Promise<TeamUserFacing> {
  return handleRequest({ method: 'PUT', url: `/api/teams/${teamId}/access-profiles/${accessProfileId}`, data }).then(
    unwrapResponseIgnoreCache,
  );
}

/**
 * @param reassignTo where members and invitations using the profile move to, `FULL_ACCESS` or another profile id.
 * Required when the profile is assigned to anyone.
 */
export async function deleteTeamAccessProfile(teamId: string, accessProfileId: string, reassignTo?: string): Promise<TeamUserFacing> {
  return handleRequest({
    method: 'DELETE',
    url: `/api/teams/${teamId}/access-profiles/${accessProfileId}`,
    params: reassignTo ? { reassignTo } : undefined,
  }).then(unwrapResponseIgnoreCache);
}

export async function getInvitations(teamId: string): Promise<TeamInviteUserFacing[]> {
  return handleRequest({ method: 'GET', url: `/api/teams/${teamId}/invitations` }).then(unwrapResponseIgnoreCache);
}

/** The server asks for a `stepUpNonce` (see updateTeamMember) only when the invitation's role is ADMIN or BILLING */
export async function createInvitation(teamId: string, data: TeamInvitationRequest, stepUpNonce?: string): Promise<TeamInviteUserFacing[]> {
  return handleRequest({ method: 'POST', url: `/api/teams/${teamId}/invitations`, data: { ...data, stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

/** The server asks for a `stepUpNonce` only when `data.role` sets the invitation to ADMIN or BILLING */
export async function resendInvitation(
  teamId: string,
  invitationId: string,
  data: TeamInvitationUpdateRequest = {},
  stepUpNonce?: string,
): Promise<TeamInviteUserFacing[]> {
  return handleRequest({ method: 'PUT', url: `/api/teams/${teamId}/invitations/${invitationId}`, data: { ...data, stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function cancelInvitation(teamId: string, invitationId: string): Promise<void> {
  return handleRequest({ method: 'DELETE', url: `/api/teams/${teamId}/invitations/${invitationId}` }).then(unwrapResponseIgnoreCache);
}

export async function previewTeamSeats(teamId: string, data: { seats: number }): Promise<TeamSeatChangePreview> {
  return handleRequest({ method: 'POST', url: `/api/teams/${teamId}/seats/preview`, data }).then(unwrapResponseIgnoreCache);
}

export async function updateTeamSeats(teamId: string, data: TeamSeatUpdateRequest): Promise<TeamSeatUpdateResponse> {
  return handleRequest({ method: 'PUT', url: `/api/teams/${teamId}/seats`, data }).then(unwrapResponseIgnoreCache);
}

/**
 * SSO Configuration API Functions
 */

export async function discoverSso(email: string): Promise<{
  found: boolean;
  teamId?: string;
  ssoProvider?: 'SAML' | 'OIDC';
  ssoEnabled?: boolean;
  ssoBypassEnabled?: boolean;
}> {
  return handleRequest({ method: 'POST', url: '/api/auth/sso/discover', data: { email } }).then(unwrapResponseIgnoreCache);
}

export async function getSsoConfiguration(teamId: string): Promise<LoginConfigurationWithCallbacks> {
  return handleRequest({ method: 'GET', url: `/api/teams/${teamId}/sso/config` }).then(unwrapResponseIgnoreCache);
}

export async function saveOidcConfig(
  teamId: string,
  config: Partial<OidcConfiguration>,
  stepUpNonce?: string,
): Promise<LoginConfiguration> {
  return handleRequest({ method: 'POST', url: `/api/teams/${teamId}/sso/oidc/config`, data: { ...config, stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function parseSamlMetadata(
  teamId: string,
  payload: { metadataXml: string } | { metadataUrl: string },
): Promise<{
  entityId: string;
  ssoUrl: string;
  sloUrl?: string;
  certificate: string;
  claimMapping?: Maybe<{
    email: Maybe<string>;
    userName?: Maybe<string>;
    firstName?: Maybe<string>;
    lastName?: Maybe<string>;
  }>;
}> {
  return handleRequest({ method: 'POST', url: `/api/teams/${teamId}/sso/saml/parse-metadata`, data: payload }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function saveSamlConfig(
  teamId: string,
  config: Partial<SamlConfiguration>,
  stepUpNonce?: string,
): Promise<LoginConfiguration> {
  return handleRequest({ method: 'POST', url: `/api/teams/${teamId}/sso/saml/config`, data: { ...config, stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function updateSsoSettings(
  teamId: string,
  settings: { ssoEnabled: boolean; ssoJitProvisioningEnabled: boolean; ssoBypassEnabled: boolean },
  stepUpNonce?: string,
): Promise<LoginConfigurationWithCallbacks> {
  return handleRequest({ method: 'PUT', url: `/api/teams/${teamId}/sso/settings`, data: { ...settings, stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function deleteSamlConfig(teamId: string, stepUpNonce?: string): Promise<void> {
  return handleRequest({ method: 'DELETE', url: `/api/teams/${teamId}/sso/saml/config`, data: { stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function deleteOidcConfig(teamId: string, stepUpNonce?: string): Promise<void> {
  return handleRequest({ method: 'DELETE', url: `/api/teams/${teamId}/sso/oidc/config`, data: { stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function getUserProfile(): Promise<UserProfileUi> {
  return handleRequest({ method: 'GET', url: '/api/me' }).then(unwrapResponseIgnoreCache);
}

/**
 * Account-management calls that take a `stepUpNonce` (delete account, set/remove password, change 2FA
 * methods) follow the same two-step shape as requestEmailChange: without a valid grant the server
 * responds 403 to ask for re-authentication, and the call is retried with the nonce that verification
 * returns (see useStepUpAuth).
 */
export async function deleteUserProfile(reason?: string, stepUpNonce?: string): Promise<void> {
  return handleRequest({ method: 'DELETE', url: '/api/me', data: { reason, stepUpNonce } }).then(unwrapResponseIgnoreCache);
}

export async function getFullUserProfile<T = UserProfileUiWithIdentities>(): Promise<T> {
  return handleRequest({ method: 'GET', url: '/api/me/profile' }).then(unwrapResponseIgnoreCache);
}

export async function initPassword(password: string, stepUpNonce?: string): Promise<UserProfileUiWithIdentities> {
  return handleRequest({ method: 'POST', url: '/api/me/profile/password/init', data: { password, stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function initResetPassword(): Promise<UserProfileUiWithIdentities> {
  return handleRequest({ method: 'POST', url: '/api/me/profile/password/reset' }).then(unwrapResponseIgnoreCache);
}

export async function removePassword(stepUpNonce?: string): Promise<UserProfileUiWithIdentities> {
  return handleRequest({ method: 'DELETE', url: '/api/me/profile/password', data: { stepUpNonce } }).then(unwrapResponseIgnoreCache);
}

export async function updateUserProfile<T = UserProfileUiWithIdentities>(userProfile: {
  name?: string;
  preferences?: {
    skipFrontdoorLogin?: boolean;
    recordSyncEnabled?: boolean;
    orgExpirationEmailsEnabled?: boolean;
    soqlQueryFormatOptions?: SoqlQueryFormatOptions;
  };
}): Promise<T> {
  return handleRequest({ method: 'POST', url: '/api/me/profile', data: userProfile }).then(unwrapResponseIgnoreCache);
}

/**
 * Canvas app preference functions.
 * These pass the org so the canvas-axios-adapter receives the X_SFDC_ID header
 * and provides jetstreamConn to the route handler.
 */
export async function getCanvasPreferences(org: SalesforceOrgUi): Promise<{
  skipFrontdoorLogin?: boolean;
  recordSyncEnabled?: boolean;
  colorScheme?: ColorScheme;
  soqlQueryFormatOptions?: SoqlQueryFormatOptions;
}> {
  return handleRequest({ method: 'GET', url: '/api/me/preferences' }, { org }).then(unwrapResponseIgnoreCache);
}

export async function updateCanvasPreferences(
  org: SalesforceOrgUi,
  preferences: {
    skipFrontdoorLogin?: boolean;
    recordSyncEnabled?: boolean;
    colorScheme?: ColorScheme;
    soqlQueryFormatOptions?: SoqlQueryFormatOptions;
  },
): Promise<void> {
  return handleRequest({ method: 'PATCH', url: '/api/me/preferences', data: { preferences } }, { org }).then(unwrapResponseIgnoreCache);
}

export async function getUserSessions(): Promise<UserSessionAndExtTokensAndActivityWithLocation> {
  return handleRequest({ method: 'GET', url: '/api/me/profile/sessions' }).then(unwrapResponseIgnoreCache);
}

export async function getAuthProviders(): Promise<Providers> {
  return handleRequest({ method: 'GET', url: '/api/auth/providers' }).then(unwrapResponseIgnoreCache);
}

export async function getCsrfToken(): Promise<{ csrfToken: string }> {
  return handleRequest({ method: 'GET', url: '/api/auth/csrf' }).then(unwrapResponseIgnoreCache);
}

export async function revokeUserSession(
  sessionId: string,
  type: 'SESSION' | 'EXTERNAL_SESSION',
): Promise<UserSessionAndExtTokensAndActivityWithLocation> {
  return handleRequest({ method: 'DELETE', url: `/api/me/profile/sessions/${sessionId}`, params: { type } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function revokeAllUserSessions(exceptId?: string): Promise<UserSessionAndExtTokensAndActivityWithLocation> {
  return handleRequest({ method: 'DELETE', url: '/api/me/profile/sessions/', data: { exceptId } }).then(unwrapResponseIgnoreCache);
}

export async function getLoginConfiguration(): Promise<LoginConfigurationUI | null> {
  return handleRequest({ method: 'GET', url: '/api/me/profile/login-configuration' }).then(unwrapResponseIgnoreCache);
}

/** Starts an authenticator enrollment; this is the step that asks the user to verify their identity */
export async function getOtpQrCode(stepUpNonce?: string): Promise<OtpEnrollmentData> {
  return handleRequest({ method: 'POST', url: '/api/me/profile/2fa-otp/begin', data: { stepUpNonce } }).then(unwrapResponseIgnoreCache);
}

/** The secret is held on the server between these two calls, so only the code is submitted. */
export async function saveOtpAuthFactor(code: string): Promise<UserProfileAuthFactor[]> {
  return handleRequest({ method: 'POST', url: `/api/me/profile/2fa-otp`, data: { code } }).then(unwrapResponseIgnoreCache);
}

export async function toggleEnableDisableAuthFactor(
  type: TwoFactorTypeWithoutEmail,
  action: 'enable' | 'disable',
  stepUpNonce?: string,
): Promise<UserProfileAuthFactor[]> {
  return handleRequest({ method: 'POST', url: `/api/me/profile/2fa/${type}/${action}`, data: { stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function deleteAuthFactor(type: TwoFactorTypeWithoutEmail, stepUpNonce?: string): Promise<UserProfileAuthFactor[]> {
  return handleRequest({ method: 'DELETE', url: `/api/me/profile/2fa/${type}`, data: { stepUpNonce } }).then(unwrapResponseIgnoreCache);
}

export async function unlinkIdentityFromProfile(
  identity: { provider: string; providerAccountId: string },
  stepUpNonce?: string,
): Promise<UserProfileUiWithIdentities> {
  return handleRequest({ method: 'DELETE', url: '/api/me/profile/identity', params: identity, data: { stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

/**
 * Succeeds only when the caller holds a valid step-up grant, so a flow that is not itself an API call (redirecting to
 * an OAuth provider to link an account) can make the user verify their identity first.
 */
export async function checkStepUpGrant(stepUpNonce?: string): Promise<void> {
  await handleRequest({ method: 'POST', url: '/api/me/profile/step-up/check', data: { stepUpNonce } }).then(unwrapResponseIgnoreCache);
}

/** Which factors this user can complete, so the prompt only offers ones that will work. */
export async function getStepUpMethods(): Promise<StepUpAvailableMethods> {
  return handleRequest({ method: 'GET', url: '/api/me/profile/step-up/methods' }).then(unwrapResponseIgnoreCache);
}

/** Sends the emailed step-up code. Only applies to the `email` method. */
export async function initStepUpChallenge(): Promise<StepUpChallengeResponse> {
  return handleRequest({ method: 'POST', url: '/api/me/profile/step-up/challenge', data: { method: 'email' } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function verifyStepUp(payload: {
  purpose: StepUpPurpose;
  method: StepUpMethod;
  code?: string;
  password?: string;
}): Promise<StepUpVerifyResponse> {
  return handleRequest({ method: 'POST', url: '/api/me/profile/step-up/verify', data: payload }).then(unwrapResponseIgnoreCache);
}

/**
 * @param stepUpNonce omitted on the first attempt - the server responds 403 to ask for
 * re-authentication, and the call is retried with the nonce that grant returns.
 */
export async function requestEmailChange(
  newEmail: string,
  stepUpNonce?: string,
): Promise<{ pendingEmailChange: Maybe<PendingEmailChange>; confirmToken?: string; cancelToken?: string }> {
  return handleRequest({ method: 'POST', url: '/api/me/profile/email-change', data: { newEmail, stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function cancelEmailChange(): Promise<{ pendingEmailChange: Maybe<PendingEmailChange> }> {
  return handleRequest({ method: 'DELETE', url: '/api/me/profile/email-change' }).then(unwrapResponseIgnoreCache);
}

export async function initCheckoutSession({
  priceLookupKey,
  quantity,
  teamName,
}: {
  priceLookupKey: StripePriceKey;
  /** Seats to purchase; required for team prices and ignored for individual plans */
  quantity?: number;
  /** Only applied when the checkout creates a new team */
  teamName?: string;
}): Promise<{ url: string }> {
  return handleRequest({
    method: 'POST',
    url: '/api/billing/checkout-session',
    data: { priceLookupKey, seats: quantity, teamName },
  }).then(unwrapResponseIgnoreCache);
}

export async function getSubscriptions(): Promise<{
  customer: StripeUserFacingCustomer | null;
  pricesByLookupKey: JetstreamPricesByLookupKey | null;
  hasManualBilling: boolean;
  didUpdate: boolean;
  userProfile?: Maybe<UserProfileUi>;
}> {
  return handleRequest({ method: 'GET', url: '/api/billing/subscriptions' }).then(unwrapResponseIgnoreCache);
}

export async function dataSyncV2Pull({ cursor, accountHash }: { cursor: number; accountHash: string }): Promise<SyncV2Response> {
  return handleRequest({ method: 'GET', url: `/api/data-sync/v2/pull`, params: { cursor, accountHash } })
    .then(unwrapResponseIgnoreCache)
    .then((data) => SyncV2ResponseSchema.parse(data));
}

export async function dataSyncV2Sync({
  cursor,
  accountHash,
  ops,
}: {
  cursor: number;
  accountHash: string;
  ops: SyncV2Op[];
}): Promise<SyncV2Response> {
  return handleRequest({ method: 'POST', url: `/api/data-sync/v2/sync`, data: { cursor, accountHash, ops } })
    .then(unwrapResponseIgnoreCache)
    .then((data) => SyncV2ResponseSchema.parse(data));
}

export async function getOrgs(): Promise<SalesforceOrgUi[]> {
  return handleRequest({ method: 'GET', url: '/api/orgs' }).then(unwrapResponseIgnoreCache);
}

export async function updateOrg(org: SalesforceOrgUi, partialOrg: Partial<SalesforceOrgUi>): Promise<void> {
  return handleRequest({ method: 'PATCH', url: `/api/orgs/${org.uniqueId}`, data: partialOrg }).then(unwrapResponseIgnoreCache);
}

export async function deleteOrg(org: SalesforceOrgUi): Promise<void> {
  return handleRequest({ method: 'DELETE', url: `/api/orgs/${org.uniqueId}` }).then(unwrapResponseIgnoreCache);
}

export async function checkOrgHealth(org: SalesforceOrgUi): Promise<void> {
  return handleRequest({ method: 'POST', url: `/api/orgs/health-check` }, { org }).then(unwrapResponseIgnoreCache);
}

export async function addOrgToGroup({
  sfdcOrgUniqueId,
  orgGroupId,
}: {
  orgGroupId?: Maybe<string>;
  sfdcOrgUniqueId: string;
}): Promise<SalesforceOrgUi> {
  return handleRequest({ method: 'PUT', url: `/api/orgs/${sfdcOrgUniqueId}/move`, data: { orgGroupId } }).then(unwrapResponseIgnoreCache);
}

export async function getOrgGroups(): Promise<OrgGroup[]> {
  return handleRequest({
    method: 'GET',
    url: `/api/orgs/groups`,
  }).then(unwrapResponseIgnoreCache);
}

export async function createOrgGroup(data: { name: string; description?: Maybe<string> }): Promise<OrgGroup> {
  return handleRequest({
    method: 'POST',
    url: `/api/orgs/groups`,
    data,
  }).then(unwrapResponseIgnoreCache);
}

export async function updateOrgGroup(
  id: string,
  data: {
    name: string;
    description?: Maybe<string>;
  },
): Promise<OrgGroup> {
  return handleRequest({
    method: 'PUT',
    url: `/api/orgs/groups/${id}`,
    data,
  }).then(unwrapResponseIgnoreCache);
}

export async function deleteOrgGroup(id: string): Promise<void> {
  return handleRequest({
    method: 'DELETE',
    url: `/api/orgs/groups/${id}`,
  }).then(unwrapResponseIgnoreCache);
}

export async function deleteOrgGroupAndAllOrgs(id: string): Promise<void> {
  return handleRequest({
    method: 'DELETE',
    url: `/api/orgs/groups/${id}/with-orgs`,
  }).then(unwrapResponseIgnoreCache);
}

export async function describeGlobal(
  org: SalesforceOrgUi,
  isTooling = false,
  skipRequestCache = false,
): Promise<ApiResponse<DescribeGlobalResult>> {
  const metadata: CachedMetadata = { type: 'describeGlobal', isTooling };
  return handleRequest(getCachedMetadataRequest(metadata), {
    org,
    useCache: true,
    skipRequestCache,
    useQueryParamsInCacheKey: true,
    revalidateInBackground: metadata,
  }).then((response: ApiResponse<DescribeGlobalResult>) => {
    if (response.data && Array.isArray(response.data.sobjects)) {
      response.data.sobjects.forEach((sobject) => {
        if (sobject.label.startsWith('__MISSING LABEL__')) {
          sobject.label = sobject.name;
        }
      });
    }
    return response;
  });
}

export async function describeSObject(
  org: SalesforceOrgUi,
  SObject: string,
  isTooling = false,
  skipRequestCache = false,
): Promise<ApiResponse<DescribeSObjectResult>> {
  const metadata: CachedMetadata = { type: 'describeSObject', sobject: SObject, isTooling };
  return handleRequest(getCachedMetadataRequest(metadata), {
    org,
    useCache: true,
    skipRequestCache,
    useQueryParamsInCacheKey: true,
    revalidateInBackground: metadata,
    mockHeaderKey: SObject.startsWith('@') ? SObject : undefined,
  }).then((results: ApiResponse<DescribeSObjectResult>) => {
    // There are some rare circumstances where objects have duplicate child relationships which breaks things
    // This is a Salesforce bug, but the best we can do is ignore duplicates
    // Most notable example is Salesforce CPQ's SBQQ__Quote__c object which has two child relationships named `FinanceBalanceSnapshots`
    results.data.childRelationships = results.data.childRelationships.reduce(
      (
        acc: {
          childRelationships: ChildRelationship[];
          previouslySeenRelationships: Set<string>;
        },
        item,
      ) => {
        if (!item.relationshipName || !acc.previouslySeenRelationships.has(item.relationshipName)) {
          acc.childRelationships.push(item);
        }
        if (item.relationshipName) {
          acc.previouslySeenRelationships.add(item.relationshipName);
        }
        return acc;
      },
      {
        childRelationships: [],
        previouslySeenRelationships: new Set<string>(),
      },
    ).childRelationships;
    return results;
  });
}

export async function query<T = any>(
  org: SalesforceOrgUi,
  query: string,
  isTooling = false,
  includeDeletedRecords = false,
  signal?: AbortSignal,
  /**
   * The composite API is used to get around normal query limits where the request URL is too long.
   */
  useCompositeApi = true,
): Promise<QueryResults<T>> {
  if (!query) {
    throw new Error('Query cannot be empty');
  }
  return handleRequest(
    { method: 'POST', url: `/api/query`, params: { isTooling, includeDeletedRecords, useCompositeApi }, data: { query }, signal },
    { org, useQueryParamsInCacheKey: true, useBodyInCacheKey: true },
  ).then(unwrapResponseIgnoreCache);
}

export async function queryWithCache<T = any>(
  org: SalesforceOrgUi,
  query: string,
  isTooling = false,
  skipRequestCache = false,
  includeDeletedRecords = false,
  /**
   * The composite API is used to get around normal query limits where the request URL is too long.
   */
  useCompositeApi = true,
): Promise<ApiResponse<QueryResults<T>>> {
  if (!query) {
    throw new Error('Query cannot be empty');
  }
  return handleRequest(
    { method: 'POST', url: `/api/query`, params: { isTooling, includeDeletedRecords, useCompositeApi }, data: { query } },
    { org, useCache: true, skipRequestCache, useQueryParamsInCacheKey: true, useBodyInCacheKey: true },
  );
}

export async function queryMore<T = any>(
  org: SalesforceOrgUi,
  nextRecordsUrl: string,
  isTooling = false,
  signal?: AbortSignal,
): Promise<QueryResults<T>> {
  return handleRequest({ method: 'GET', url: `/api/query-more`, params: { nextRecordsUrl, isTooling }, signal }, { org }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function queryMoreWithCache<T = any>(
  org: SalesforceOrgUi,
  nextRecordsUrl: string,
  isTooling = false,
): Promise<QueryResults<T>> {
  return handleRequest(
    { method: 'GET', url: `/api/query-more`, params: { nextRecordsUrl, isTooling } },
    { org, useCache: true, useQueryParamsInCacheKey: true },
  ).then(unwrapResponseIgnoreCache);
}

/**
 * If a query needs to be split up because it is too long, this function will query multiple SOQL queries
 * and combine all the results.
 * @param org
 * @param soqlQueries
 * @param isTooling
 * @param includeDeletedRecords
 * @returns
 */
export async function queryAllFromList<T = any>(
  org: SalesforceOrgUi,
  soqlQueries: string[],
  isTooling = false,
  includeDeletedRecords = false,
  onProgress?: (fetched: number, total: number) => void,
  signal?: AbortSignal,
): Promise<QueryResults<T>> {
  let results: QueryResults<T> | undefined;
  let fetched = 0;
  let total = 0;
  for (const soqlQuery of soqlQueries) {
    // queryAll's onProgress is per-query; report a cumulative count across all chunks so a single progress bar advances continuously
    const _results = await queryAll<T>(org, soqlQuery, isTooling, includeDeletedRecords, undefined, signal);
    fetched += _results.queryResults.records.length;
    // Each chunk has its own totalSize; accumulate so the reported total reflects all chunks and never falls below fetched
    total += _results.queryResults.totalSize;
    if (!results) {
      results = _results;
    } else {
      results.queryResults.records = results.queryResults.records.concat(_results.queryResults.records);
    }
    if (isFunction(onProgress)) {
      onProgress(fetched, total || fetched);
    }
  }
  // No queries provided: return an empty result set so callers can always read `queryResults` instead of crashing on undefined
  if (!results) {
    return { queryResults: { done: true, totalSize: 0, records: [] } };
  }
  // Records were merged across every chunk, so align totalSize with the combined set rather than leaving it at the first chunk's value
  results.queryResults.totalSize = total;
  return results;
}

/**
 * Query all records using a query locator to fetch all records
 *
 * @param org
 * @param soqlQuery
 * @param isTooling
 * @param includeDeletedRecords
 */
export async function queryAll<T = any>(
  org: SalesforceOrgUi,
  soqlQuery: string,
  isTooling = false,
  includeDeletedRecords = false,
  onProgress?: (fetched: number, total: number) => void,
  signal?: AbortSignal,
): Promise<QueryResults<T>> {
  throwIfCanceled(signal);
  const results = await query<T>(org, soqlQuery, isTooling, includeDeletedRecords, signal);
  throwIfCanceled(signal);
  if (!results.queryResults.done && results.queryResults.nextRecordsUrl) {
    let progress: { initialFetched: number; onProgress?: (fetched: number, total: number) => void } | undefined = undefined;
    if (isFunction(onProgress)) {
      onProgress(results.queryResults.records.length, results.queryResults.totalSize);
      progress = {
        initialFetched: results.queryResults.records.length,
        onProgress,
      };
    }
    const currentResults = await queryRemaining(org, results.queryResults.nextRecordsUrl, isTooling, progress, signal);
    results.queryResults.records = results.queryResults.records.concat(currentResults.queryResults.records);
    results.queryResults.nextRecordsUrl = undefined;
    results.queryResults.done = true;
  }
  return results;
}

/**
 * Only the web axios adapter honors `signal`, so paging loops check it between requests to stop on every platform.
 * Throws the same error a canceled web request does.
 */
function throwIfCanceled(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new ApiRequestError(REQUEST_CANCELED_MESSAGE, null);
  }
}

/**
 * Query all remaining records starting with a query locator
 *
 * @param org
 * @param soqlQuery
 * @param isTooling
 * @param includeDeletedRecords
 */
export async function queryRemaining<T = any>(
  org: SalesforceOrgUi,
  nextRecordsUrl: string,
  isTooling = false,
  progress?: {
    initialFetched: number;
    onProgress?: (fetched: number, total: number) => void;
  },
  signal?: AbortSignal,
): Promise<QueryResults<T>> {
  throwIfCanceled(signal);
  const results = await queryMore<T>(org, nextRecordsUrl, isTooling, signal);
  while (!results.queryResults.done && results.queryResults.nextRecordsUrl) {
    throwIfCanceled(signal);
    if (progress && isFunction(progress.onProgress)) {
      progress.onProgress(results.queryResults.records.length + progress.initialFetched, results.queryResults.totalSize);
    }
    const currentResults = await queryMore<T>(org, results.queryResults.nextRecordsUrl, isTooling, signal);
    // update initial object with current results
    results.queryResults.records = results.queryResults.records.concat(currentResults.queryResults.records);
    results.queryResults.nextRecordsUrl = currentResults.queryResults.nextRecordsUrl;
    results.queryResults.done = currentResults.queryResults.done;
  }
  throwIfCanceled(signal);
  results.queryResults.done = true;
  return results;
}

/**
 * Fetch every child record Salesforce truncated from the subqueries on these records and return records carrying
 * the complete child sets. Subqueries can be nested, so this walks the whole tree - a truncated subquery several
 * levels down is completed just like a top level one. Records with nothing missing are returned untouched.
 *
 * Each subquery is completed through its own query locator, so the result is exact regardless of how the parent
 * query itself was paged. Records with nothing truncated cost nothing - they are never requested.
 */
export async function queryRemainingSubqueryRecords<T = any>(
  org: SalesforceOrgUi,
  records: T[],
  isTooling = false,
  onProgress?: (fetchedChildRecordCount: number) => void,
): Promise<T[]> {
  if (!records.some(hasIncompleteSubqueries)) {
    return records;
  }
  const progress = { fetched: 0 };
  const output: T[] = [];
  for (const record of records) {
    output.push(await completeSubqueryRecords(org, record, isTooling, progress, onProgress));
  }
  return output;
}

/**
 * Same as `queryRemainingSubqueryRecords` for a single subquery result: fetches whatever Salesforce truncated from
 * it, then does the same for every subquery nested within its child records.
 */
export async function queryRemainingSubqueryResults<T = any>(
  org: SalesforceOrgUi,
  queryResults: QueryResult<T>,
  isTooling = false,
  onProgress?: (fetchedChildRecordCount: number) => void,
): Promise<QueryResult<T>> {
  return completeSubqueryResults(org, queryResults, isTooling, { fetched: 0 }, onProgress);
}

async function completeSubqueryResults<T = any>(
  org: SalesforceOrgUi,
  queryResults: QueryResult<T>,
  isTooling: boolean,
  progress: { fetched: number },
  onProgress?: (fetchedChildRecordCount: number) => void,
): Promise<QueryResult<T>> {
  if (!isIncompleteSubqueryResult(queryResults)) {
    return queryResults;
  }
  let output = queryResults;
  if (!output.done && output.nextRecordsUrl) {
    const results = await queryRemaining<T>(org, output.nextRecordsUrl, isTooling);
    progress.fetched += results.queryResults.records.length;
    onProgress?.(progress.fetched);
    output = mergeSubqueryResults(output, results.queryResults);
  }
  if (!output.records.some(hasIncompleteSubqueries)) {
    return output;
  }
  const records: T[] = [];
  for (const record of output.records) {
    records.push(await completeSubqueryRecords(org, record, isTooling, progress, onProgress));
  }
  return { ...output, records };
}

async function completeSubqueryRecords<T = any>(
  org: SalesforceOrgUi,
  record: T,
  isTooling: boolean,
  progress: { fetched: number },
  onProgress?: (fetchedChildRecordCount: number) => void,
): Promise<T> {
  if (!hasIncompleteSubqueries(record)) {
    return record;
  }
  let output: any = record;
  // Every subquery on the record, whether it was truncated itself or only has truncated subqueries beneath it
  for (const [relationshipName, value] of Object.entries(output)) {
    if (!isSubqueryResult(value)) {
      continue;
    }
    output = { ...output, [relationshipName]: await completeSubqueryResults(org, value, isTooling, progress, onProgress) };
  }
  return output;
}

/**
 * Same as queryAll, but caches results
 */
export async function queryAllWithCache<T = any>(
  org: SalesforceOrgUi,
  soqlQuery: string,
  isTooling = false,
  includeDeletedRecords = false,
  // Ended up not using onProgress - if used, need to test
  onProgress?: (fetched: number, total: number) => void,
): Promise<ApiResponse<QueryResults<T>>> {
  const { data: results, cache } = await queryWithCache(org, soqlQuery, isTooling, false, includeDeletedRecords);
  if (!results.queryResults.done && results.queryResults.nextRecordsUrl) {
    let progress: { initialFetched: number; onProgress?: (fetched: number, total: number) => void } | undefined = undefined;
    if (isFunction(onProgress)) {
      onProgress(results.queryResults.records.length, results.queryResults.totalSize);
      progress = {
        initialFetched: results.queryResults.records.length,
        onProgress,
      };
    }
    const currentResults = await queryRemainingWithCache(org, results.queryResults.nextRecordsUrl, isTooling, progress);
    results.queryResults.records = results.queryResults.records.concat(currentResults.queryResults.records);
    results.queryResults.nextRecordsUrl = undefined;
    results.queryResults.done = true;
  }
  return { data: results, cache };
}

/**
 * Same as `queryAllWithCache`, but when the result comes from the cache the query also runs again in the background, and
 * `onCachedMetadataChanged` is called if the result is different. For small queries of metadata, like permission sets.
 *
 * Only the first page is compared. That includes the total, so added and removed records are always found.
 */
export async function queryAllWithCacheAndRevalidate<T = any>(
  org: SalesforceOrgUi,
  soql: string,
  isTooling = false,
): Promise<ApiResponse<QueryResults<T>>> {
  const metadata: CachedMetadata = { type: 'query', soql, isTooling };
  const { data: results, cache } = await handleRequest<QueryResults<T>>(getCachedMetadataRequest(metadata), {
    org,
    useCache: true,
    useQueryParamsInCacheKey: true,
    useBodyInCacheKey: true,
    revalidateInBackground: metadata,
  });
  const { done, nextRecordsUrl, records } = results.queryResults;
  if (done || !nextRecordsUrl) {
    return { data: results, cache };
  }
  const remainingResults = await queryRemainingWithCache<T>(org, nextRecordsUrl, isTooling);
  return {
    data: {
      ...results,
      queryResults: {
        ...results.queryResults,
        records: records.concat(remainingResults.queryResults.records),
        nextRecordsUrl: undefined,
        done: true,
      },
    },
    cache,
  };
}

/**
 * Same as queryRemaining, but caches results
 */
export async function queryRemainingWithCache<T = any>(
  org: SalesforceOrgUi,
  nextRecordsUrl: string,
  isTooling = false,
  progress?: {
    initialFetched: number;
    onProgress?: (fetched: number, total: number) => void;
  },
): Promise<QueryResults<T>> {
  const results = await queryMoreWithCache(org, nextRecordsUrl, isTooling);
  while (!results.queryResults.done && results.queryResults.nextRecordsUrl) {
    if (progress && isFunction(progress.onProgress)) {
      progress.onProgress(results.queryResults.records.length + progress.initialFetched, results.queryResults.totalSize);
    }
    const currentResults = await queryMoreWithCache(org, results.queryResults.nextRecordsUrl, isTooling);
    // update initial object with current results
    results.queryResults.records = results.queryResults.records.concat(currentResults.queryResults.records);
    results.queryResults.nextRecordsUrl = currentResults.queryResults.nextRecordsUrl;
    results.queryResults.done = currentResults.queryResults.done;
  }
  results.queryResults.done = true;
  return results;
}

function checkDoneAndGetOffset({
  limit,
  maxOffset = Infinity,
  offset,
  recordCount,
}: {
  limit: number;
  maxOffset?: number;
  offset: number;
  recordCount: number;
}) {
  let done = false;
  let newOffset = offset;
  if (recordCount === limit) {
    done = false;
    newOffset += limit;
  } else {
    done = true;
  }
  if (newOffset >= maxOffset) {
    done = true;
  }
  return { done, offset: newOffset };
}

/**
 * Query more using OFFSET clause
 *
 * NOTE: Some objects have a limited OFFSET support (max 2000),
 * This could result in an error: Maximum SOQL offset allowed is 2000
 *
 * maxOffset should be used to limit the number of records fetched in these cases
 *
 * @param selectedOrg
 * @param queries
 */
export async function queryAllUsingOffset<T = any>(
  selectedOrg: SalesforceOrgUi,
  soqlQuery: string,
  isTooling = false,
  maxOffset = Infinity,
): Promise<QueryResults<T>> {
  const LIMIT = 2000;

  const results = await query<T>(selectedOrg, `${soqlQuery} LIMIT ${LIMIT}`, isTooling);
  let { done, offset } = checkDoneAndGetOffset({ limit: LIMIT, maxOffset, offset: 0, recordCount: results.queryResults.records.length });

  // Metadata objects may not allow queryMore, we use this to fetch more
  while (!done) {
    const { queryResults } = await query<T>(selectedOrg, `${soqlQuery} LIMIT ${LIMIT} OFFSET ${offset}`, isTooling);
    results.queryResults.records = results.queryResults.records.concat(queryResults.records);
    ({ done, offset } = checkDoneAndGetOffset({ limit: LIMIT, maxOffset, offset, recordCount: queryResults.records.length }));
  }
  return results;
}

/**
 * Query all records by paging on a strictly increasing unique cursor field ("keyset pagination").
 *
 * Some objects (e.g. EntityParticle) do not support queryMore and cap OFFSET at 2000, which forces
 * {@link queryAllUsingOffset} callers to split work into tiny chunks to stay under that ceiling.
 * Paging on a cursor has no such ceiling, so a caller can pull far more data per query.
 *
 * `getQuery` must return a query sorted ascending by the same field `getCursorValue` reads, and must
 * not include its own LIMIT.
 *
 * @param getQuery builds the query, resuming after `afterCursor` when provided
 * @param getCursorValue reads the cursor value from the last record of a page
 */
export async function queryAllUsingCursor<T = any>(
  selectedOrg: SalesforceOrgUi,
  getQuery: (afterCursor: Maybe<string>) => string,
  getCursorValue: (record: T) => string,
  isTooling = false,
  pageSize = 2000,
): Promise<QueryResults<T>> {
  const results = await query<T>(selectedOrg, `${getQuery(null)} LIMIT ${pageSize}`, isTooling);
  const records = results.queryResults.records;

  // A full page means there may be more records, resume after the last record we received
  let lastPageSize = records.length;
  let cursor: Maybe<string> = lastPageSize ? getCursorValue(records[lastPageSize - 1]) : null;
  while (lastPageSize === pageSize) {
    const { queryResults } = await query<T>(selectedOrg, `${getQuery(cursor)} LIMIT ${pageSize}`, isTooling);
    lastPageSize = queryResults.records.length;
    if (!lastPageSize) {
      break;
    }
    // A query that ignores the cursor would page forever, discard the page instead of duplicating records
    const nextCursor = getCursorValue(queryResults.records[lastPageSize - 1]);
    if (nextCursor === cursor) {
      logger.warn('[queryAllUsingCursor] Cursor did not advance, stopping pagination');
      break;
    }
    cursor = nextCursor;
    records.push(...queryResults.records);
  }

  results.queryResults.records = records;
  results.queryResults.totalSize = records.length;
  results.queryResults.done = true;
  return results;
}

/**
 * Query more using OFFSET clause with query cache
 *
 * NOTE: Some objects have a limited OFFSET support (max 2000),
 * This could result in an error: Maximum SOQL offset allowed is 2000
 *
 * maxOffset should be used to limit the number of records fetched in these cases
 *
 * @param selectedOrg
 * @param queries
 */
export async function queryAllWithCacheUsingOffset<T = any>(
  selectedOrg: SalesforceOrgUi,
  soqlQuery: string,
  isTooling = false,
  maxOffset = Infinity,
): Promise<QueryResults<T>> {
  const LIMIT = 2000;

  const { data: results } = await queryWithCache<T>(selectedOrg, `${soqlQuery} LIMIT ${LIMIT}`, isTooling);
  let { done, offset } = checkDoneAndGetOffset({ limit: LIMIT, maxOffset, offset: 0, recordCount: results.queryResults.records.length });

  // Metadata objects may not allow queryMore, we use this to fetch more
  while (!done) {
    const { data } = await queryWithCache<T>(selectedOrg, `${soqlQuery} LIMIT ${LIMIT} OFFSET ${offset}`, isTooling);
    const { queryResults } = data;
    results.queryResults.records = results.queryResults.records.concat(queryResults.records);
    ({ done, offset } = checkDoneAndGetOffset({ limit: LIMIT, maxOffset, offset, recordCount: queryResults.records.length }));
  }
  return results;
}

export async function sobjectUploadBinaryUpload(
  org: SalesforceOrgUi,
  body: FormData,
  options: {
    url: string;
    method: HttpMethod;
    isTooling?: Maybe<boolean>;
    assignmentRuleId?: Maybe<string>;
    bypassDuplicateRules?: boolean;
  },
): Promise<SobjectCollectionResponse> {
  return handleRequest({ method: 'POST', url: `/api/record/upload`, params: { ...options }, data: body }, { org }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function sobjectOperation<O extends SobjectOperation>(
  org: SalesforceOrgUi,
  sobject: string,
  operation: SobjectOperation,
  body: {
    ids?: string[]; // required for retrieve | create | delete
    records?: any[]; // required for create | update | upsert
  },
  query: {
    externalId?: string;
    allOrNone?: boolean;
    /** Save records that a duplicate rule flags with an alert instead of failing them (create, update, upsert) */
    bypassDuplicateRules?: boolean;
  } = {},
): Promise<OperationReturnType<O, any>> {
  // FIXME: add type for R as the first generic type in function
  return handleRequest(
    {
      method: 'POST',
      url: `/api/record/${operation}/${sobject}`,
      params: { ...query },
      data: body,
    },
    { org },
  ).then(unwrapResponseIgnoreCache);
}

export async function describeMetadata(org: SalesforceOrgUi): Promise<ApiResponse<DescribeMetadataResult>> {
  return handleRequest({ method: 'GET', url: `/api/metadata/describe` }, { org, useCache: true });
}

export async function listMetadata(
  org: SalesforceOrgUi,
  types: ListMetadataQuery[],
  skipRequestCache = false,
  skipCacheIfOlderThan?: number, // timestamp -> new Date().getTime()
): Promise<ApiResponse<ListMetadataResult[]>> {
  return handleRequest<ListMetadataResultRaw[]>(
    { method: 'POST', url: `/api/metadata/list`, data: { types } },
    { org, useCache: true, skipRequestCache, skipCacheIfOlderThan, useBodyInCacheKey: true },
  ).then(({ data, cache }) => {
    // Salesforce API does not support listing StandardValueSet, so we backfill it here
    if (types.map(({ type }) => type).includes('StandardValueSet')) {
      data.push(...getStandardValueSetTypes());
    }
    return {
      data: transformListMetadataResponse(data),
      cache,
    };
  });
}

/**
 * The server accepts at most READ_METADATA_MAX_FULL_NAMES names per request, so larger lists are sent
 * as sequential requests and the results combined.
 */
export async function readMetadata<T = any>(org: SalesforceOrgUi, type: string, fullNames: string[]): Promise<T[]> {
  const results: T[] = [];
  for (const fullNamesChunk of splitArrayToMaxSize(fullNames, READ_METADATA_MAX_FULL_NAMES)) {
    const chunkResults: T[] = await handleRequest(
      { method: 'POST', url: `/api/metadata/read/${type}`, data: { fullNames: fullNamesChunk } },
      { org },
    ).then(unwrapResponseIgnoreCache);
    results.push(...chunkResults);
  }
  return results;
}

export async function deployMetadata(
  org: SalesforceOrgUi,
  files: { fullFilename: string; content: string }[],
  options?: DeployOptions,
): Promise<AsyncResult> {
  return handleRequest({ method: 'POST', url: `/api/metadata/deploy`, data: { files, options } }, { org }).then(unwrapResponseIgnoreCache);
}

export async function deployMetadataZip(org: SalesforceOrgUi, zipFile: any, options: DeployOptions): Promise<AsyncResult> {
  return handleRequest(
    {
      method: 'POST',
      url: `/api/metadata/deploy-zip`,
      data: zipFile,
      params: { options: JSON.stringify(options) },
      headers: { [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.ZIP },
    },
    { org },
  ).then(unwrapResponseIgnoreCache);
}

export async function checkMetadataResults(org: SalesforceOrgUi, id: string, includeDetails = false): Promise<DeployResult> {
  return handleRequest({ method: 'GET', url: `/api/metadata/deploy/${id}`, params: { includeDetails } }, { org }).then(
    unwrapResponseIgnoreCache,
  );
}

/** Quick deploy a check-only validation without re-running tests */
export async function deployRecentValidation(org: SalesforceOrgUi, validationId: string): Promise<AsyncResult> {
  return handleRequest({ method: 'POST', url: `/api/metadata/deploy/${validationId}/quick-deploy` }, { org }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function cancelDeploy(org: SalesforceOrgUi, id: string): Promise<CancelDeployResult> {
  return handleRequest({ method: 'POST', url: `/api/metadata/deploy/${id}/cancel` }, { org }).then(unwrapResponseIgnoreCache);
}

export async function retrieveMetadataFromListMetadata(
  org: SalesforceOrgUi,
  payload: Record<string, ListMetadataResult[]>,
): Promise<RetrieveResult> {
  return handleRequest({ method: 'POST', url: `/api/metadata/retrieve/list-metadata`, data: payload }, { org }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function retrieveMetadataFromPackagesNames(org: SalesforceOrgUi, packageNames: string[]): Promise<RetrieveResult> {
  return handleRequest({ method: 'POST', url: `/api/metadata/retrieve/package-names`, data: { packageNames } }, { org }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function retrieveMetadataFromManifestFile(org: SalesforceOrgUi, packageManifest: string): Promise<RetrieveResult> {
  return handleRequest({ method: 'POST', url: `/api/metadata/retrieve/manifest`, data: { packageManifest } }, { org }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function checkMetadataRetrieveResults(org: SalesforceOrgUi, id: string): Promise<RetrieveResult> {
  return handleRequest({ method: 'GET', url: `/api/metadata/retrieve/check-results`, params: { id } }, { org }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function checkMetadataRetrieveResultsAndDeployToTarget(
  org: SalesforceOrgUi,
  targetOrg: SalesforceOrgUi,
  {
    id,
    deployOptions,
    replacementPackageXml,
    changesetName,
  }: { id: string; deployOptions?: DeployOptions; replacementPackageXml?: string; changesetName?: string },
): Promise<{ type: 'deploy' | 'retrieve'; results: RetrieveResult; zipFile?: string }> {
  return handleRequest(
    {
      method: 'POST',
      url: `/api/metadata/retrieve/check-and-redeploy`,
      params: { id },
      data: { deployOptions, replacementPackageXml, changesetName },
    },
    { org, targetOrg },
  ).then(unwrapResponseIgnoreCache);
}

export async function getPackageXml(
  org: SalesforceOrgUi,
  metadata: Record<string, ListMetadataResult[]>,
  otherFields: Record<string, string> = {},
): Promise<string> {
  return handleRequest({ method: 'POST', url: `/api/metadata/package-xml`, data: { metadata, otherFields } }, { org }).then(
    unwrapResponseIgnoreCache,
  );
}

/**
 * Request a scratch org from a Dev Hub. Salesforce creates it asynchronously, poll the ScratchOrgInfo record for the outcome.
 */
export async function createScratchOrg(
  devHubOrg: SalesforceOrgUi,
  request: ScratchOrgCreateRequestInput,
): Promise<ScratchOrgCreateResponse> {
  return handleRequest({ method: 'POST', url: `/api/scratch-orgs`, data: request }, { org: devHubOrg }).then(unwrapResponseIgnoreCache);
}

/**
 * Connect a scratch org that was created through Jetstream, no password is needed.
 * The returned org needs to be added to the list of orgs.
 */
export async function connectScratchOrg(devHubOrg: SalesforceOrgUi, scratchOrgInfoId: string): Promise<SalesforceOrgUi> {
  return handleRequest({ method: 'POST', url: `/api/scratch-orgs/${scratchOrgInfoId}/connect` }, { org: devHubOrg }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function genericRequest<T = any>(org: SalesforceOrgUi, payload: GenericRequestPayload): Promise<T> {
  return handleRequest({ method: 'POST', url: `/api/request`, data: payload }, { org }).then(unwrapResponseIgnoreCache);
}

export async function manualRequest(org: SalesforceOrgUi, payload: ManualRequestPayload): Promise<ManualRequestResponse> {
  return handleRequest({ method: 'POST', url: `/api/request-manual`, data: payload }, { org }).then(unwrapResponseIgnoreCache);
}

export async function bulkApiCreateJob(org: SalesforceOrgUi, payload: BulkApiCreateJobRequestPayload): Promise<BulkJobWithBatches> {
  return handleRequest({ method: 'POST', url: `/api/bulk`, data: payload }, { org }).then(unwrapResponseIgnoreCache);
}

export async function bulkApiCancelJob(org: SalesforceOrgUi, payload: BulkApiCreateJobRequestPayload): Promise<BulkJobWithBatches> {
  return handleRequest({ method: 'POST', url: `/api/bulk`, data: payload }, { org }).then(unwrapResponseIgnoreCache);
}

export async function bulkApiGetJob(org: SalesforceOrgUi, jobId: string): Promise<BulkJobWithBatches> {
  return handleRequest<BulkJobWithBatches>({ method: 'GET', url: `/api/bulk/${jobId}` }, { org })
    .then(unwrapResponseIgnoreCache)
    .then((results) => {
      results.batches.forEach((batch) => {
        batch.createdDate = convertDateToLocale(batch.createdDate, { timeStyle: 'medium' });
        batch.systemModstamp = convertDateToLocale(batch.systemModstamp, { timeStyle: 'medium' });
      });
      return results;
    });
}

export async function bulkApiCloseJob(org: SalesforceOrgUi, jobId: string): Promise<BulkJob> {
  return handleRequest({ method: 'DELETE', url: `/api/bulk/${jobId}/close` }, { org }).then(unwrapResponseIgnoreCache);
}

export async function bulkApiAbortJob(org: SalesforceOrgUi, jobId: string): Promise<BulkJob> {
  return handleRequest({ method: 'DELETE', url: `/api/bulk/${jobId}/abort` }, { org }).then(unwrapResponseIgnoreCache);
}

const BULK_BATCH_GZIP_MIN_LENGTH = 64 * 1024;

/**
 * Gzip large batches when they travel over the network to the Jetstream server, which forwards the compressed
 * bytes to Salesforce untouched. Desktop, extension and canvas set a custom adapter and call Salesforce
 * in-process, so their batches are left as plain text.
 */
async function getBulkBatchRequestBody(csv: string): Promise<{ data: string | Uint8Array; contentEncoding?: 'gzip' }> {
  if (AxiosAdapterConfig.adapter || csv.length < BULK_BATCH_GZIP_MIN_LENGTH || typeof CompressionStream === 'undefined') {
    return { data: csv };
  }
  try {
    return { data: await gzipEncodeText(csv), contentEncoding: 'gzip' };
  } catch (ex) {
    logger.warn('[BULK] Failed to gzip batch, sending uncompressed', ex);
    return { data: csv };
  }
}

export async function bulkApiAddBatchToJob(
  org: SalesforceOrgUi,
  jobId: string,
  csv: string,
  closeJob?: boolean,
): Promise<BulkJobBatchInfo> {
  const { data, contentEncoding } = await getBulkBatchRequestBody(csv);
  return handleRequest<BulkJobBatchInfo>(
    {
      method: 'POST',
      url: `/api/bulk/${jobId}`,
      data,
      params: { closeJob },
      headers: {
        [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.CSV,
        ...(contentEncoding && { [HTTP.HEADERS.CONTENT_ENCODING]: contentEncoding }),
      },
    },
    { org },
  )
    .then(unwrapResponseIgnoreCache)
    .then((result) => {
      result.createdDate = convertDateToLocale(result.createdDate, { timeStyle: 'medium' });
      result.systemModstamp = convertDateToLocale(result.systemModstamp, { timeStyle: 'medium' });
      return result;
    });
}

export async function bulkApiAddBatchToJobWithAttachment(
  org: SalesforceOrgUi,
  jobId: string,
  data: ArrayBuffer,
): Promise<BulkJobBatchInfo> {
  return handleRequest(
    { method: 'POST', url: `/api/bulk/zip/${jobId}`, data, headers: { [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.ZIP } },
    { org },
  ).then(unwrapResponseIgnoreCache);
}

export async function bulkApiGetRecords<T = any>(
  org: SalesforceOrgUi,
  jobId: string,
  batchId: string,
  type: BulkApiDownloadType,
  isQuery?: boolean,
): Promise<T[]> {
  return handleRequest({ method: 'GET', url: `/api/bulk/${jobId}/${batchId}`, params: { type, isQuery } }, { org }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function bulkApiGetRecordsFromAllBatches<T = any>(org: SalesforceOrgUi, jobId: string, batchIds: string[]): Promise<T[]> {
  return handleRequest({ method: 'GET', url: `/api/bulk/download-all/${jobId}`, params: { batchIds: batchIds.join() } }, { org }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function anonymousApex(org: SalesforceOrgUi, apex: string, logLevel: string): Promise<AnonymousApexResponse> {
  return handleRequest({ method: 'POST', url: `/api/apex/anonymous`, data: { apex, logLevel } }, { org }).then(unwrapResponseIgnoreCache);
}

export async function apexCompletions(org: SalesforceOrgUi, type: 'apex' | 'visualforce' = 'apex'): Promise<ApexCompletionResponse> {
  return handleRequest({ method: 'GET', url: `/api/apex/completions/${type}` }, { org, useCache: true }).then(unwrapResponseIgnoreCache);
}

export async function salesforceApiReq(): Promise<SalesforceApiRequest[]> {
  return handleRequest({ method: 'GET', url: `/api/salesforce-api/requests` }, { useCache: true }).then(unwrapResponseIgnoreCache);
}

export async function googleGetUserinfo(accessToken: string): Promise<GoogleUserInfo> {
  return await handleExternalRequest<GoogleUserInfo>({
    method: 'GET',
    url: `https://www.googleapis.com/oauth2/v1/userinfo`,
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    params: {
      alt: 'json',
    },
  }).then((response) => response.data);
}

export async function googleUploadFile(
  accessToken: string,
  { fileMimeType, filename, folderId, fileData }: { fileMimeType: string; filename: string; folderId?: string | null; fileData: any },
  targetMimeType = MIME_TYPES.GSHEET,
): Promise<GoogleFileApiResponse & { webViewLink: string }> {
  return await handleExternalRequest({
    method: 'POST',
    url: `https://www.googleapis.com/upload/drive/v3/files`,
    headers: {
      'X-Upload-Content-Type': fileMimeType,
      'Content-Type': HTTP.CONTENT_TYPE.JSON,
      Authorization: `Bearer ${accessToken}`,
    },
    params: {
      uploadType: 'resumable',
      supportsAllDrives: true,
      fields: 'webViewLink',
    },
    data: {
      name: filename,
      mimeType: targetMimeType.replace(';charset=utf-8', ''),
      parents: folderId ? [folderId] : undefined,
    },
  })
    .then((response) => ({ url: response.headers.location, fileId: response.headers['x-guploader-uploadid'] }))
    .then(({ url }) =>
      handleExternalRequest<GoogleFileApiResponse & { webViewLink: string }>({
        method: 'PUT',
        url,
        headers: { Authorization: `Bearer ${accessToken}` },
        data: fileData,
      }),
    )
    .then((response) => response.data);
}

export async function deleteReportsById(org: SalesforceOrgUi, ids: string[], apiVersion: string): Promise<RecordResult[]> {
  const output: RecordResult[] = [];
  for (const id of ids) {
    try {
      const response = await manualRequest(org, {
        method: 'DELETE',
        url: `/services/data/${apiVersion}/analytics/reports/${id}`,
      });

      if (response.error) {
        const results = JSON.parse(response.body || '[]') as {
          errorCode: string;
          message: string;
          specificErrorCode: number;
        }[];
        output.push({
          errors: results.map((error) => ({ fields: [], message: error.message, statusCode: error.errorCode })),
          success: false,
          id,
        });
        continue;
      }
      output.push({ success: true, id });
    } catch {
      output.push({
        errors: [{ fields: [], message: 'UNKNOWN ERROR', statusCode: 'UNKNOWN' }],
        success: false,
        id,
      });
    }
  }

  return output;
}

export async function downloadBinaryAttachmentsZip_WEB_EXTENSION(
  org: SalesforceOrgUi,
  payload: { fileName: string; sobject: string; recordIds: string[]; nameFormat: FileNameFormat },
): Promise<ArrayBuffer> {
  return handleRequest({ method: 'POST', url: '/api/file/stream-download/zip', data: payload, responseType: 'arraybuffer' }, { org }).then(
    (response: ApiResponse<ArrayBuffer>) => {
      return response as any;
    },
  );
}

export async function getDomainVerifications(teamId: string): Promise<DomainVerification[]> {
  return handleRequest({ method: 'GET', url: `/api/teams/${teamId}/domain-verification` }).then(unwrapResponseIgnoreCache);
}

export async function saveDomainVerification(teamId: string, domain: string, stepUpNonce?: string): Promise<DomainVerification> {
  return handleRequest({ method: 'POST', url: `/api/teams/${teamId}/domain-verification`, data: { domain, stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function verifyDomain(
  teamId: string,
  domainId: string,
  stepUpNonce?: string,
): Promise<{ success: boolean; verification?: DomainVerification; message?: string }> {
  return handleRequest({ method: 'POST', url: `/api/teams/${teamId}/domain-verification/${domainId}/verify`, data: { stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

export async function deleteDomainVerification(teamId: string, domainId: string, stepUpNonce?: string): Promise<void> {
  return handleRequest({ method: 'DELETE', url: `/api/teams/${teamId}/domain-verification/${domainId}`, data: { stepUpNonce } }).then(
    unwrapResponseIgnoreCache,
  );
}

//// SALESFORCE CANVAS AUTHORIZED ORGS

export async function getCanvasOrgs(): Promise<SalesforceCanvasOrg[]> {
  return handleRequest({ method: 'GET', url: '/api/canvas-orgs' }).then(unwrapResponseIgnoreCache);
}

export async function createCanvasOrg(payload: CreateSalesforceCanvasOrgRequest): Promise<SalesforceCanvasOrg> {
  return handleRequest({ method: 'POST', url: '/api/canvas-orgs', data: payload }).then(unwrapResponseIgnoreCache);
}

export async function updateCanvasOrg(id: string, payload: UpdateSalesforceCanvasOrgRequest): Promise<SalesforceCanvasOrg> {
  return handleRequest({ method: 'PATCH', url: `/api/canvas-orgs/${id}`, data: payload }).then(unwrapResponseIgnoreCache);
}

export async function deleteCanvasOrg(id: string): Promise<void> {
  return handleRequest({ method: 'DELETE', url: `/api/canvas-orgs/${id}` }).then(unwrapResponseIgnoreCache);
}

export async function getTeamCanvasOrgs(teamId: string): Promise<SalesforceCanvasOrg[]> {
  return handleRequest({ method: 'GET', url: `/api/teams/${teamId}/canvas-orgs` }).then(unwrapResponseIgnoreCache);
}

export async function getTeamCanvasInstallationKey(teamId: string): Promise<SalesforceCanvasInstallationKey> {
  return handleRequest({ method: 'GET', url: `/api/teams/${teamId}/canvas-installation-key` }).then(unwrapResponseIgnoreCache);
}

export async function createTeamCanvasOrg(teamId: string, payload: CreateSalesforceCanvasOrgRequest): Promise<SalesforceCanvasOrg> {
  return handleRequest({ method: 'POST', url: `/api/teams/${teamId}/canvas-orgs`, data: payload }).then(unwrapResponseIgnoreCache);
}

export async function updateTeamCanvasOrg(
  teamId: string,
  id: string,
  payload: UpdateSalesforceCanvasOrgRequest,
): Promise<SalesforceCanvasOrg> {
  return handleRequest({ method: 'PATCH', url: `/api/teams/${teamId}/canvas-orgs/${id}`, data: payload }).then(unwrapResponseIgnoreCache);
}

export async function deleteTeamCanvasOrg(teamId: string, id: string): Promise<void> {
  return handleRequest({ method: 'DELETE', url: `/api/teams/${teamId}/canvas-orgs/${id}` }).then(unwrapResponseIgnoreCache);
}

export async function getTeamAuditLogs(
  teamId: string,
  params?: { limit?: number; cursorId?: string; startDate?: string; endDate?: string },
): Promise<AuditLogPageResponse> {
  return handleRequest({ method: 'GET', url: `/api/teams/${teamId}/audit-logs`, params }).then(unwrapResponseIgnoreCache);
}

/**
 * Downloads audit logs as CSV for the given date range.
 * Uses native fetch since the response is CSV text, not JSON.
 * `limitedToStart` is set when the export hit a size limit and starts later than the requested start date.
 */
export async function downloadTeamAuditLogsCsv(
  teamId: string,
  params?: { startDate?: string; endDate?: string },
): Promise<{ csv: string; limitedToStart: string | null }> {
  const url = new URL(`/api/teams/${teamId}/audit-logs`, window.location.origin);
  if (params?.startDate) {
    url.searchParams.set('startDate', params.startDate);
  }
  if (params?.endDate) {
    url.searchParams.set('endDate', params.endDate);
  }

  const response = await fetch(url.toString(), {
    headers: { Accept: 'text/csv' },
    credentials: 'same-origin',
  });

  if (!response.ok) {
    throw new Error('Failed to download audit logs');
  }
  return { csv: await response.text(), limitedToStart: response.headers.get(HTTP.HEADERS.X_AUDIT_LOG_EXPORT_START) };
}

export async function submitUserFeedback({
  type,
  message,
  screenshots,
  canFeatureTestimonial,
  clientVersion,
}: {
  type: string;
  message: string;
  screenshots: InputReadFileContent[];
  canFeatureTestimonial?: boolean;
  clientVersion?: string;
}): Promise<{ success: true }> {
  const formData = new FormData();
  formData.append('type', type);
  formData.append('message', message);
  formData.append('clientVersion', clientVersion || 'unknown');
  formData.append('language', window.navigator.language);
  formData.append('url', window.location.href);

  if (canFeatureTestimonial !== undefined) {
    formData.append('canFeatureTestimonial', String(canFeatureTestimonial));
  }

  // Convert screenshots to File objects and append to FormData
  screenshots.forEach((screenshot) => {
    // Get the mime type from the extension or default to image/png
    const mimeType =
      screenshot.extension === 'jpg' || screenshot.extension === 'jpeg'
        ? 'image/jpeg'
        : screenshot.extension === 'gif'
          ? 'image/gif'
          : 'image/png';

    // In this context, screenshot.content is always an ArrayBuffer
    const file = new File([screenshot.content as ArrayBuffer], screenshot.filename, { type: mimeType });
    formData.append('filenames', screenshot.filename);
    formData.append('screenshots', file);
  });

  return handleRequest({
    method: 'POST',
    url: '/api/feedback',
    data: formData,
    headers: {
      'Content-Type': 'multipart/form-data',
    },
  }).then(unwrapResponseIgnoreCache);
}

/**
 * Update profile and permission set records with a no-op update.
 * This marks the records as updated without changing anything,
 * ensuring SFDX change tracking is aware of the modifications.
 */
export async function updatePermissionSetRecords(
  org: SalesforceOrgUi,
  { profileIds, permissionSetIds }: { profileIds: string[]; permissionSetIds: string[] },
) {
  await Promise.all([
    ...splitArrayToMaxSize(
      profileIds.map((id) => ({
        attributes: { type: 'Profile' },
        Id: id,
      })),
      200,
    ).map((records) => {
      if (records.length === 0) {
        return Promise.resolve();
      }
      return sobjectOperation(org, 'Profile', 'update', { records }, { allOrNone: false });
    }),
    ...splitArrayToMaxSize(
      permissionSetIds.map((id) => ({
        attributes: { type: 'PermissionSet' },
        Id: id,
      })),
      200,
    ).map((records) => {
      if (records.length === 0) {
        return Promise.resolve();
      }
      return sobjectOperation(org, 'PermissionSet', 'update', { records }, { allOrNone: false });
    }),
  ]);
}
