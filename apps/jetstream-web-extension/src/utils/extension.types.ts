import { ApiConnection } from '@jetstream/salesforce-api';
import type { ColorScheme, Maybe, SalesforceOrgUi, SoqlQueryFormatOptions, UserProfileUi } from '@jetstream/types';
import { z } from 'zod';

export const AUTH_CHECK_INTERVAL_MIN = 180;

export const DEFAULT_BUTTON_POSITION: ButtonPosition = {
  location: 'right',
  position: 210,
  opacity: 0.25,
  inactiveSize: 25,
  activeScale: 1.5,
};

export interface ButtonPosition {
  location: 'left' | 'right';
  position: number;
  opacity: number;
  inactiveSize: number;
  activeScale: number;
}

export interface JwtPayload {
  userProfile: UserProfileUi;
  aud: string;
  iss: string;
  sub: string;
  iat: number;
  exp: number;
}

export interface ChromeStorageState {
  sync: {
    extIdentifier: z.infer<typeof ExtensionIdentifier> | null;
    authTokens: z.infer<typeof AuthTokens> | null;
    buttonPosition: ButtonPosition;
    soqlQueryFormatOptions: SoqlQueryFormatOptions;
  };
  local: {
    options: {
      enabled: boolean;
      recordSyncEnabled: boolean;
      colorScheme: ColorScheme;
      crashReportingEnabled: boolean;
    };
    rejectedAccessToken?: string;
  };
}

export type Message =
  | ExternalIdentifier
  | TokenExchange
  | Logout
  | VerifyAuth
  | ToggleExtension
  | GetPageSession
  | ConfirmPageSession
  | GetSession
  | GetSessionUsername
  | GetPageUrl
  | InitOrg
  | GetOrgConnection;

export type MessageRequest = Message['request'];

export interface ResponseError {
  error: true;
  message: string;
}

export interface MessageResponse<T extends Message['response'] = Message['response']> {
  data: T;
  error?: ResponseError;
}

export interface SessionInfo {
  hostname: string;
  key: string;
}

export interface ExternalIdentifier {
  request: {
    message: 'EXT_IDENTIFIER';
  };
  response: {
    success: boolean;
    deviceId: string;
  };
}

export interface TokenExchange {
  request: {
    message: 'TOKEN_EXCHANGE';
    data: { accessToken: string };
  };
  response: {
    success: boolean;
    error?: Maybe<string>;
  };
}

export interface Logout {
  request: {
    message: 'LOGOUT';
  };
  response: {
    loggedIn: boolean;
    hasTokens: boolean;
    error?: Maybe<string>;
  };
}

export interface VerifyAuth {
  request: {
    message: 'VERIFY_AUTH';
  };
  response: {
    loggedIn: boolean;
    hasTokens: boolean;
    error?: Maybe<string>;
  };
}

export interface ToggleExtension {
  request: {
    message: 'TOGGLE_EXTENSION';
    data: boolean;
  };
  response: void;
}

/** The in-page tools' view of their API session; the session id itself is only handed out through GET_SESSION */
export interface GetPageSession {
  request: {
    message: 'GET_PAGE_SESSION';
  };
  response: Maybe<{ host: string; sessionBinding: string; needsConfirmation: boolean }>;
}

export interface ConfirmPageSession {
  request: {
    message: 'CONFIRM_PAGE_SESSION';
    data: { sessionBinding: string };
  };
  response: void;
}

export interface GetSession {
  request: {
    message: 'GET_SESSION';
    data: { salesforceHost: string };
  };
  response: Maybe<SessionInfo>;
}

/** Names the account in the confirmation prompt, the only thing available about a session before the user confirms it */
export interface GetSessionUsername {
  request: {
    message: 'GET_SESSION_USERNAME';
    data: { salesforceHost: string };
  };
  response: { username: string };
}

export interface GetPageUrl {
  request: {
    message: 'GET_PAGE_URL';
    data: { page: string };
  };
  response: Maybe<string>;
}

export interface InitOrg {
  request: {
    message: 'INIT_ORG';
    data: { sessionInfo: SessionInfo };
  };
  response: { org: SalesforceOrgUi };
}

export interface GetOrgConnection {
  request: {
    message: 'GET_CURRENT_ORG';
    data: { sfHost: string } | { uniqueId: string };
  };
  response: OrgAndSessionInfo;
}

export interface OrgAndSessionInfo {
  org: SalesforceOrgUi;
  sessionInfo: SessionInfo;
}

export interface OrgAndApiConnection {
  org: SalesforceOrgUi;
  apiConnection: ApiConnection;
}

export const ExtensionIdentifier = z.object({
  id: z.string(),
});

export const AuthTokens = z.object({
  accessToken: z.string(),
  // TODO: UserProfileUi - but we don't have zod types for that, so just casting
  userProfile: z.any().nullish(),
  expiresAt: z.number(),
  lastChecked: z.number().nullable(),
  loggedIn: z.boolean(),
});

export interface ExtIdentifierStorage {
  extIdentifier: z.infer<typeof ExtensionIdentifier>;
}
export interface AuthTokensStorage {
  authTokens: z.infer<typeof AuthTokens>;
}

export type StorageTypes = ExtIdentifierStorage & AuthTokensStorage;

/**
 * storage.local key holding the access token Jetstream last rejected on this install. Every install shares one authTokens entry
 * through Chrome Sync, and an install whose copy is stale (another install rotated the token, but Sync has not delivered it
 * yet) gets a 401 for a session that is still valid elsewhere. Removing the shared entry would sync that sign-out to every
 * install, so the rejection is kept local and the stored token is treated as signed out only here.
 */
export const REJECTED_ACCESS_TOKEN_KEY = 'rejectedAccessToken';

export function withoutRejectedAuthTokens<T extends { accessToken: string }>(
  authTokens: T | null | undefined,
  rejectedAccessToken: string | null | undefined,
): T | undefined {
  if (!authTokens || (rejectedAccessToken && authTokens.accessToken === rejectedAccessToken)) {
    return undefined;
  }
  return authTokens;
}

export const storageTypes = {
  extIdentifier: {
    key: 'extIdentifier',
    value: ExtensionIdentifier,
  },
  authTokens: {
    key: 'authTokens',
    value: AuthTokens,
  },
};

/**
 * External event payloads
 * Jetstream server and the web extension for authentication
 */
export const GetOrInitDeviceIdExternalEvent = z.object({
  type: z.literal('EXT_IDENTIFIER'),
});

export const AuthTokenExternalEvent = z.object({
  type: z.literal('TOKENS'),
  data: z.object({
    accessToken: z.string(),
  }),
});

export const eventPayload = z.discriminatedUnion('type', [GetOrInitDeviceIdExternalEvent, AuthTokenExternalEvent]);
