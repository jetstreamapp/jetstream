/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Query } from '@jetstreamapp/soql-parser-js';
import { z } from 'zod';
import { AccessProfileAssignmentSchema } from './access-profile.types';
import { JetstreamPricesByLookupKey, StripeUserFacingCustomer } from './billing.types';
import { SalesforceOrgEdition } from './salesforce/misc.types';
import { QueryResult } from './salesforce/query.types';
import { InsertUpdateUpsertDeleteQuery } from './salesforce/record.types';
import { TeamBillingStatusSchema, TeamMemberRoleSchema, TeamMemberStatusSchema } from './team.types';

export interface AppInfo {
  announcements: Announcement[];
  appInfo: ApplicationState;
  version: string;
  /** Compared against the loaded profile so an open tab notices access profile changes on focus */
  accessProfileFingerprint?: string;
}

export interface Announcement {
  id: string;
  title: string;
  content: string;
  replacementDates: { key: string; value: string }[];
  /** Replaces the first occurrence of `key` in content with a link to an in-app route. */
  link?: { key: string; label: string; to: string };
  expiresAt: string;
  createdAt: string;
}

export const SoqlQueryFormatOptionsSchema = z.object({
  numIndent: z.number().min(1).default(1),
  fieldMaxLineLength: z.int().min(1).default(1),
  fieldSubqueryParensOnOwnLine: z.boolean().default(true),
  whereClauseOperatorsIndented: z.boolean().default(true),
  newLineAfterKeywords: z.boolean().default(false),
});

export type SoqlQueryFormatOptions = z.infer<typeof SoqlQueryFormatOptionsSchema>;

export type CopyAsDataType = 'excel' | 'csv' | 'json';

export interface RequestResult<T> {
  data: T;
}

export interface QueryResults<T = unknown> {
  queryResults: QueryResult<T>;
  columns?: QueryResultsColumns;
  parsedQuery?: Query;
}

export interface QueryResultsColumns {
  entityName: string;
  groupBy: boolean;
  idSelected: boolean;
  keyPrefix: string;
  columns?: QueryResultsColumn[];
}

export interface QueryResultsColumn {
  columnFullPath: string;
  aggregate: boolean;
  apexType: string | null;
  booleanType: boolean;
  columnName: string;
  custom: boolean;
  displayName: string;
  foreignKeyName: string | null;
  insertable: boolean;
  numberType: boolean;
  textType: boolean;
  updatable: boolean;
  childColumnPaths?: QueryResultsColumn[];
}

export type Maybe<T> = T | null | undefined;
export type Nullable<T> = T | null;

export const isNotNullish = <T>(input: T | null | undefined): input is T => input != null;
export const isNotEmpty = <T>(input: T[]) => input.length !== 0;

export interface ApiResponse<T = unknown> {
  data: T;
  cache?: CacheItem;
  /** Salesforce's `Last-Modified` for the response, in the exact format it was received */
  lastModified?: string;
  /** Set when the caller asked for the response only if it had changed and it had not. `data` is empty in that case. */
  notModified?: boolean;
}

/** The parts of an `ApiResponse` that travel next to `data`. They are not headers because a deferred response commits those early. */
export type ApiResponseMetadata = Pick<ApiResponse, 'lastModified' | 'notModified'>;

export interface CacheItem {
  key: string;
  exp: number;
  age: number;
}

export interface CacheItemWithData<T> extends CacheItem {
  data: T;
  /** Salesforce's `Last-Modified` for the response. Entries without it are not revalidated. */
  lastModified?: string;
}

export type Production = 'production';
export type Test = 'test';
export type Development = 'development';
export type Environment = Production | Test | Development;

// Orthogonal to Environment. Used to branch minor logic for deployments that otherwise behave like prod.
export type Stage = 'production' | 'staging' | 'development';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Geo data returned by the geo-ip-api service for a resolved IP */
export interface GeoIpData {
  continent: string | null;
  continentCode: string | null;
  country: string | null;
  countryCode: string | null;
  region: string | null;
  regionName: string | null;
  city: string | null;
  zip: string | null;
  lat: number | null;
  lon: number | null;
  timezone: string | null;
  isEU: boolean;
  isp: string | null;
  org: string | null;
  proxy: boolean;
}

/** Result from the geo-ip-api /api/lookup endpoint for a single IP */
export type GeoIpLookupResult = ({ ipAddress: string; isValid: true } & GeoIpData) | { ipAddress: string; isValid: false };

export interface GeoIpLookupResponse {
  success: true;
  results: GeoIpLookupResult[];
}

export interface GeoIpLookupErrorResponse {
  success: false;
  message: string;
  details?: unknown;
}

export interface ApplicationState {
  serverUrl: string;
  environment: Environment;
  stage: Stage;
  defaultApiVersion: string;
  /**
   * The OAuth callback of the connected app this app connects orgs with. Salesforce stores it on the scratch orgs
   * requested with that connected app, which is how they are recognized. Not set by apps that cannot connect orgs.
   */
  sfdcCallbackUrl?: string;
  /**
   * True when this app is configured with an external client app, so the user can be offered a choice of which
   * Salesforce app to connect an org with. Not set by apps that cannot connect orgs.
   */
  sfdcEcaEnabled?: boolean;
  google_appId: string;
  google_apiKey: string;
  google_clientId: string;
}

export interface AuthenticationToken {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: 'Bearer';
}

export type ColorScheme = 'light' | 'dark' | 'system';

export interface UserProfilePreferences {
  deniedNotifications?: boolean;
  colorScheme?: ColorScheme;
}

const PreferencesSchema = z.object({
  skipFrontdoorLogin: z.boolean().default(false),
  recordSyncEnabled: z.boolean().default(false),
  // Server-side preference, so it is absent on desktop, extension and canvas profiles. Missing means enabled.
  orgExpirationEmailsEnabled: z.boolean().optional(),
  soqlQueryFormatOptions: SoqlQueryFormatOptionsSchema.nullish().transform((value) =>
    !value ? SoqlQueryFormatOptionsSchema.parse({}) : value,
  ),
});

const EntitlementsSchema = z.object({
  googleDrive: z.boolean().default(false),
  chromeExtension: z.boolean().default(false),
  desktop: z.boolean().default(false),
  recordSync: z.boolean().default(false),
  analysisTools: z.boolean().default(false),
  salesforceCanvas: z.boolean().default(false),
});

export const UserProfileUiSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  emailVerified: z.boolean().default(false),
  picture: z.string().nullish(),
  preferences: PreferencesSchema.nullable()
    .prefault({})
    .transform((preferences) => (!preferences ? PreferencesSchema.parse({}) : preferences)),
  billingAccount: z.object({ customerId: z.string() }).nullish(),
  entitlements: EntitlementsSchema.nullable()
    .prefault({})
    .transform((entitlement) => (!entitlement ? EntitlementsSchema.parse({}) : entitlement)),
  subscriptions: z
    .array(
      z.object({
        id: z.string(),
        productId: z.string().nullish(),
        subscriptionId: z.string(),
        priceId: z.string(),
        status: z.enum(['ACTIVE', 'CANCELED', 'INCOMPLETE', 'INCOMPLETE_EXPIRED', 'PAST_DUE', 'PAUSED', 'TRIALING', 'UNPAID']),
      }),
    )
    .default([]),
  teamMembership: z
    .object({
      role: TeamMemberRoleSchema,
      status: TeamMemberStatusSchema,
      team: z.object({
        id: z.string(),
        name: z.string(),
        billingStatus: TeamBillingStatusSchema,
      }),
      /** NULL or missing means full access */
      accessProfile: AccessProfileAssignmentSchema.nullish(),
    })
    .nullish(),
  // Resolved feature flags for this user (code defaults + DB overrides).
  featureFlags: z.record(z.string(), z.boolean()).default({}),
  featureFlagsSignature: z.string().nullish(),
});

export type UserProfileUi = z.infer<typeof UserProfileUiSchema>;

// RFC 5321 caps a full address at 254 characters. Bounding it here also keeps the value safe to use
// as part of a distributed rate-limit key, where the backing column is VarChar(512).
export const EMAIL_MAX_LENGTH = 254;
export const EmailSchema = z.email('Enter a valid email address').trim().toLowerCase().max(EMAIL_MAX_LENGTH);

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_NUMBER_AND_SPECIAL_CHAR_REGEX = /[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/;
export const PasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(255, `Password must be at most 255 characters`)
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
  .regex(PASSWORD_NUMBER_AND_SPECIAL_CHAR_REGEX, 'Password must contain at least one number or special character')
  .refine((pwd) => !/(.)\1{3,}/.test(pwd), {
    message: 'Password cannot contain more than 3 repeating characters',
  });

export interface SubscriptionsResponse {
  customer: StripeUserFacingCustomer | null;
  pricesByLookupKey: JetstreamPricesByLookupKey | null;
  hasManualBilling: boolean;
  didUpdate: boolean;
  userProfile?: Maybe<UserProfileUi>;
}

export interface SalesforceUserInfo {
  sub: string;
  user_id: string;
  organization_id: string;
  preferred_username: string;
  nickname: string;
  name: string;
  email: string;
  email_verified: boolean;
  given_name: string;
  family_name: string;
  zoneinfo: string;
  photos: {
    picture: string;
    thumbnail: string;
  };
  profile: string;
  picture: string;
  address: any;
  is_salesforce_integration_user: boolean;
  urls: {
    enterprise: string;
    metadata: string;
    partner: string;
    rest: string;
    sobjects: string;
    search: string;
    query: string;
    recent: string;
    tooling_soap: string;
    tooling_rest: string;
    profile: string;
    feeds: string;
    groups: string;
    users: string;
    feed_items: string;
    feed_elements: string;
    custom_domain: string;
  };
  active: boolean;
  user_type: string;
  language: string;
  locale: string;
  utcOffset: number;
  updated_at: string;
  is_app_installed: boolean;
}

/**
 * The Salesforce OAuth app an org is connected with. A refresh token only works with the app that issued it, so this
 * is stored with every org.
 * - `CONNECTED_APP`: the original connected app. Works in orgs that have not installed the Jetstream package.
 * - `ECA`: the external client app, which can only be authorized in orgs where the Jetstream package is installed.
 */
export const SALESFORCE_OAUTH_CLIENTS = ['CONNECTED_APP', 'ECA'] as const;
export type SalesforceOauthClient = (typeof SALESFORCE_OAUTH_CLIENTS)[number];
export const DEFAULT_SALESFORCE_OAUTH_CLIENT: SalesforceOauthClient = 'CONNECTED_APP';

/** Orgs connected before external client apps existed have no stored client and are on the connected app */
export function getSalesforceOauthClient(oauthClient: Maybe<string>): SalesforceOauthClient {
  return oauthClient === 'ECA' ? 'ECA' : DEFAULT_SALESFORCE_OAUTH_CLIENT;
}

/** `error` value returned to the client when an external client app is not installed in the org being connected */
export const SALESFORCE_OAUTH_ERROR_APP_NOT_INSTALLED = 'app_not_installed';

/** `error` value returned to the client when the external client app was requested but cannot be used for this connection */
export const SALESFORCE_OAUTH_ERROR_ECA_UNAVAILABLE = 'eca_unavailable';

export interface SalesforceOrgUi {
  // TODO: transition to "orgGroupId"
  jetstreamOrganizationId?: Maybe<string>;
  id?: number;
  uniqueId: string;
  label: string;
  filterText: string;
  accessToken: string;
  instanceUrl: string;
  loginUrl: string;
  userId: string;
  email: string;
  organizationId: string;
  username: string;
  displayName: string;
  thumbnail?: Maybe<string>;
  apiVersion?: Maybe<string>;
  orgName?: Maybe<string>;
  orgCountry?: Maybe<string>;
  orgOrganizationType?: Maybe<SalesforceOrgEdition>;
  orgInstanceName?: Maybe<string>;
  orgIsSandbox?: Maybe<boolean>;
  orgLanguageLocaleKey?: Maybe<string>;
  orgNamespacePrefix?: Maybe<string>;
  orgTrialExpirationDate?: Maybe<string>;
  color?: Maybe<string>;
  connectionError?: Maybe<string>;
  createdAt?: Maybe<string>;
  updatedAt?: Maybe<string>;
  lastActivityAt?: Maybe<string>;
  expirationScheduledFor?: Maybe<string>;
  /** Which Salesforce OAuth app issued this org's tokens. Not set means the connected app. */
  oauthClient?: Maybe<SalesforceOauthClient>;
}

export type SalesforceOrgUiType = 'Sandbox' | 'Scratch' | 'Developer' | 'Production';

export interface GenericRequestPayload {
  url: string;
  method: HttpMethod;
  isTooling?: boolean;
  body?: any;
  headers?: any;
  options?: {
    responseType?: string;
    noContentResponse?: any;
  };
}

export type ManualRequestPayload = Omit<GenericRequestPayload, 'isTooling' | 'options'>;

export type ManualRequestResponse = {
  error: boolean;
  errorMessage?: Maybe<string>;
  status: number | null;
  statusText?: string | null;
  headers: string | null;
  body?: Maybe<string>;
};

export interface BulkApiCreateJobRequestPayload {
  type: InsertUpdateUpsertDeleteQuery;
  sObject: string;
  serialMode?: Maybe<boolean>;
  externalId?: Maybe<string>;
  assignmentRuleId?: Maybe<string>;
  hasZipAttachment?: Maybe<boolean>;
}

export interface SocketAck<T = any> {
  success: boolean;
  error?: string;
  data?: T;
}

export interface PlatformEventMessage<T = any> {
  channel: string;
  data: PlatformEventMessagePayload<T>;
}

export interface PlatformEventMessagePayload<T = any> {
  schema: string;
  payload: T;
  event: PlatformEventMessageData;
}

export interface PlatformEventMessageData {
  EventUuid: string;
  replayId: number;
}

export type NullNumberBehavior = 'ZERO' | 'BLANK';

export interface FormulaFieldsByType {
  objectFields: string[];
  customLabels: string[];
  apiFields: string[];
  customMetadata: string[];
  organization: string[];
  customPermissions: string[];
  profile: string[];
  customSettings: string[];
  system: string[];
  user: string[];
  userRole: string[];
}

export type AddOrgHandlerFn = (
  options: {
    serverUrl: string;
    loginUrl: string;
    addLoginTrue?: boolean;
    orgGroupId?: Maybe<string>;
    loginHint?: string;
    /** Salesforce OAuth app to connect with. Not set means the connected app. */
    oauthClient?: Maybe<SalesforceOauthClient>;
  },
  callback: (org: SalesforceOrgUi) => void,
  /** Only called for a failure the caller can recover from, see {@link isRecoverableAddOrgError} */
  onError?: (error: AddOrgError) => void,
) => void;

/** A failed attempt to connect an org, reported back to the add org dialog */
export interface AddOrgError {
  /** Machine readable reason, such as {@link SALESFORCE_OAUTH_ERROR_APP_NOT_INSTALLED} */
  error: string;
  message?: Maybe<string>;
  /** The Salesforce OAuth app the failed attempt used */
  oauthClient?: Maybe<SalesforceOauthClient>;
}

/**
 * True for a failure the add org dialogs recover from by offering the connected app, which is only ever a failed
 * attempt with the external client app. The same refusal for the connected app has no other app to fall back to here.
 */
export function isRecoverableAddOrgError({ error, oauthClient }: AddOrgError): boolean {
  return oauthClient === 'ECA' && (error === SALESFORCE_OAUTH_ERROR_APP_NOT_INSTALLED || error === SALESFORCE_OAUTH_ERROR_ECA_UNAVAILABLE);
}

export type GoogleUserInfo = {
  id: string;
  email: string;
  verified_email: boolean;
  name?: string;
  given_name?: string;
  family_name?: string;
  picture?: string;
};
