/* eslint-disable @typescript-eslint/no-explicit-any */
import { ApiConnection, exchangeRefreshToken, getApiRequestFactoryFn, parseSalesforceApiVersion } from '@jetstream/salesforce-api';
import { ERROR_MESSAGES, HTTP } from '@jetstream/shared/constants';
import { ensureBoolean, getErrorMessage } from '@jetstream/shared/utils';
import { ApiResponseMetadata, Maybe, SalesforceOrgUi } from '@jetstream/types';
import logger from 'electron-log';
import { z } from 'zod';
import { ENV } from '../config/environment';
import { getDesktopSalesforceOauthClientId } from '../config/salesforce-oauth-client';
import {
  decryptTokenPortable,
  getOrgSessionId,
  getSalesforceOrgById,
  updateAccessTokens,
  updateSalesforceOrg_UNSAFE,
} from '../services/persistence.service';

export interface RequestOptions {
  request: Request;
  params: Record<string, string>;
  // user: SalesforceOrgUi;
  jetstreamConn?: ApiConnection;
  targetJetstreamConn?: Maybe<ApiConnection>;
  org?: SalesforceOrgUi;
  targetOrg?: SalesforceOrgUi;
  /**
   * Override the URL for the request
   * This is used for streaming file downloads
   */
  urlOverride?: URL;
}

export type RouteValidator = Parameters<typeof createRoute>[0];

export type ControllerFunction<TParamsSchema extends z.ZodTypeAny, TBodySchema extends z.ZodTypeAny, TQuerySchema extends z.ZodTypeAny> = (
  data: {
    params: z.infer<TParamsSchema>;
    body: z.infer<TBodySchema>;
    query: z.infer<TQuerySchema>;
    jetstreamConn?: ApiConnection;
    targetJetstreamConn?: Maybe<ApiConnection>;
    org?: SalesforceOrgUi;
    targetOrg?: SalesforceOrgUi;
  },
  req: RequestOptions,
) => Promise<Response> | Response;

export function createRoute<TParamsSchema extends z.ZodTypeAny, TBodySchema extends z.ZodTypeAny, TQuerySchema extends z.ZodTypeAny>(
  {
    params,
    body,
    query,
    hasSourceOrg = true,
    hasTargetOrg = false,
    skipBodyParsing = false,
  }: {
    params?: TParamsSchema;
    body?: TBodySchema;
    query?: TQuerySchema;
    /**
     * Set to false to skip validating that an org exists on the request
     * @default true
     */
    hasSourceOrg?: boolean;
    hasTargetOrg?: boolean;
    /**
     * Set to true to skip parsing the body of the request
     * This is useful for endpoints that handle their own body parsing or us streaming
     * @default false
     */
    skipBodyParsing?: boolean;
  },
  controllerFn: ControllerFunction<TParamsSchema, TBodySchema, TQuerySchema>,
) {
  return async (req: RequestOptions) => {
    const url = req.urlOverride || new URL(req.request.url);
    const queryParams = Object.fromEntries(url.searchParams.entries());

    let parsedBody: unknown = undefined;

    if (req.request.method !== 'GET' && !skipBodyParsing && req.request.body) {
      if (req.request.headers.get('content-type')?.startsWith('application/json')) {
        try {
          parsedBody = await req.request.json();
        } catch {
          // headers may not have been correct, just ignore and continue
        }
      } else if (
        req.request.headers.get('content-type')?.startsWith('application/zip') ||
        req.request.headers.get('content-type')?.startsWith('multipart/form-data;')
      ) {
        parsedBody = await req.request.arrayBuffer();
      } else {
        parsedBody = await req.request.text();
      }
    }

    try {
      const data = {
        params: params ? params.parse(req.params) : undefined,
        body: body && parsedBody ? body.parse(parsedBody) : undefined,
        query: query ? query.parse(queryParams) : undefined,
        jetstreamConn: req.jetstreamConn,
        targetJetstreamConn: req.targetJetstreamConn,
        org: req.org,
        // this will exist if targetJetstreamConn exists, otherwise will throw
        targetOrg: req.targetOrg,
      };
      if (hasSourceOrg && !data.jetstreamConn) {
        logger.info('[INIT-ORG][ERROR] A source org did not exist on the request');
        throw new Error('An org is required for this action');
      }
      if (hasTargetOrg && !data.targetJetstreamConn) {
        logger.info('[INIT-ORG][ERROR] A target org did not exist on locals');
        throw new Error('A source and target org are required for this action');
      }
      return await controllerFn(data as any, req);
    } catch (ex) {
      logger.error(ex, '[ROUTE][VALIDATION ERROR]');
      throw ex;
    }
  };
}

export function handleJsonResponse(data?: any, options: ResponseInit = {}, metadata?: ApiResponseMetadata) {
  return new Response(JSON.stringify({ data: data || {}, ...metadata }), {
    headers: {
      'Content-Type': 'application/json',
    },
    status: 200,
    statusText: 'OK',
    ...options,
  });
}

export function handleErrorResponse(error: Error, additionalHeaders?: Record<string, string>) {
  logger.error('[ROUTE][ERROR]', error);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...additionalHeaders,
  };
  const errorMessage = getErrorMessage(error);
  if (
    errorMessage === ERROR_MESSAGES.SFDC_EXPIRED_TOKEN ||
    errorMessage === ERROR_MESSAGES.SFDC_EXPIRED_SESSION ||
    errorMessage === ERROR_MESSAGES.SFDC_EXPIRED_TOKEN_VALIDITY ||
    ERROR_MESSAGES.SFDC_ORG_DOES_NOT_EXIST.test(errorMessage)
  ) {
    headers[HTTP.HEADERS.X_SFDC_ORG_CONNECTION_ERROR] = ERROR_MESSAGES.SFDC_EXPIRED_TOKEN;
  }

  return new Response(
    JSON.stringify({
      error: true,
      message: errorMessage,
    }),
    { status: 400, statusText: 'Bad Request', headers },
  );
}

export function getOrgFromHeaderOrQuery(req: Request, headerKey: string, versionHeaderKey: string) {
  const query = new URLSearchParams(req.url.split('?')[1]);
  const uniqueId = (req.headers.get(headerKey) || query.get(headerKey)) as string;

  const apiVersionOverride = req.headers.get(versionHeaderKey) || query.get(versionHeaderKey);
  // Same rule as the web server: a `v` prefix is stripped and anything that is not a version number is refused
  const apiVersion = apiVersionOverride ? parseSalesforceApiVersion(apiVersionOverride) : undefined;
  const includeCallOptions = ensureBoolean(
    req.headers.get(HTTP.HEADERS.X_INCLUDE_CALL_OPTIONS) || (query.get('includeCallOptions') as string | undefined),
  );

  if (!uniqueId) {
    return;
  }

  return initApiConnection(uniqueId, { includeCallOptions, apiVersion });
}

export function initApiConnection(
  uniqueId: string,
  { apiVersion, includeCallOptions }: { apiVersion?: string; includeCallOptions?: boolean } = {},
) {
  const orgSessionId = getOrgSessionId();
  const org = getSalesforceOrgById(uniqueId);

  if (!orgSessionId || !org) {
    return;
  }

  apiVersion = apiVersion || org.apiVersion || ENV.SFDC_API_VERSION;
  // Tokens only refresh with the app that issued them
  const sfdcClientId = getDesktopSalesforceOauthClientId(org.oauthClient);

  let callOptions: Record<string, string> = {
    client: 'jetstream-desktop',
  };

  if (org.orgNamespacePrefix && includeCallOptions) {
    callOptions = { ...callOptions, defaultNamespace: org.orgNamespacePrefix };
  }

  const plaintext = decryptTokenPortable(org.accessToken);
  const spaceIndex = plaintext.indexOf(' ');
  if (spaceIndex === -1) {
    throw new Error('Decrypted token is missing the expected space separator between access and refresh tokens');
  }
  const accessToken = plaintext.slice(0, spaceIndex);
  const refreshToken = plaintext.slice(spaceIndex + 1);

  const requireCurrentSession = () => {
    if (getOrgSessionId() !== orgSessionId) {
      throw new Error('The desktop account changed during the Salesforce request');
    }
  };

  const readTokensFromStore = () => {
    requireCurrentSession();
    const freshOrg = getSalesforceOrgById(org.uniqueId);
    if (!freshOrg) {
      return null;
    }
    const plaintext = decryptTokenPortable(freshOrg.accessToken);
    const spaceIndex = plaintext.indexOf(' ');
    if (spaceIndex === -1) {
      logger.warn('[ORG][REFRESH] Stored token payload is malformed and missing expected separator');
      return null;
    }
    return {
      accessToken: plaintext.slice(0, spaceIndex),
      refreshToken: plaintext.slice(spaceIndex + 1),
      oauthClient: freshOrg.oauthClient,
    };
  };

  // Legacy refresh hook retained for the `getFreshTokens` race-recovery path (skipPersistence=true,
  // in-memory sync only). Primary refresh path runs through `refreshTokens` below.
  const handleRefresh = (accessToken: string, refreshToken: string) => {
    try {
      requireCurrentSession();
      updateAccessTokens(org.uniqueId, { accessToken, refreshToken });
    } catch (ex) {
      logger.error('[ORG][REFRESH] Error saving refresh token', getErrorMessage(ex));
    }
  };

  const handleConnectionError = (connectionError: string) => {
    try {
      requireCurrentSession();
      updateSalesforceOrg_UNSAFE(org.uniqueId, { connectionError });
    } catch (ex) {
      logger.error('[ORG][UPDATE] Error updating connection error on org', getErrorMessage(ex));
    }
  };

  /**
   * Primary refresh path for desktop. Single-process so no cross-process lock is needed — the
   * in-process single-flight cache inside the adapter already collapses concurrent callers.
   * Still runs an optimistic check against the in-memory store in case any code path bypasses
   * the single-flight cache or a later request still holds the previous access token.
   */
  const refreshTokens = async (currentAccessToken: string) => {
    const stored = readTokensFromStore();
    if (!stored) {
      throw new Error('Stored Salesforce tokens are missing or unreadable — org needs to be reconnected');
    }
    if (stored.accessToken !== currentAccessToken) {
      logger.info('[TOKEN REFRESH] Store already has fresh tokens — concurrent refresh avoided');
      return stored;
    }
    // The org may have been reconnected while Salesforce was answering, possibly with the other app. Its stored tokens
    // are the newer ones, and overwriting them would leave tokens from one app stored against the other.
    const getReconnectedTokens = () => {
      const latest = readTokensFromStore();
      return latest && latest.accessToken !== currentAccessToken ? latest : null;
    };

    let refreshed: Awaited<ReturnType<typeof exchangeRefreshToken>>;
    try {
      refreshed = await exchangeRefreshToken(fetch, {
        accessToken: currentAccessToken,
        refreshToken: stored.refreshToken,
        instanceUrl: org.instanceUrl,
        apiVersion,
        userId: org.userId,
        organizationId: org.organizationId,
        // From the same read as the refresh token: this connection may have been built before the org changed apps
        sfdcClientId: getDesktopSalesforceOauthClientId(stored.oauthClient),
      });
    } catch (ex) {
      // Switching apps revokes the old refresh token, which fails a refresh that was using it. Letting that through
      // would mark the org that was just reconnected as expired.
      const reconnectedTokens = getReconnectedTokens();
      if (reconnectedTokens) {
        logger.info('[TOKEN REFRESH] Refresh failed, but the org was reconnected meanwhile — using the reconnected tokens');
        return reconnectedTokens;
      }
      throw ex;
    }

    const { access_token: newAccessToken, refresh_token: rotatedRefreshToken } = refreshed;
    const newRefreshToken = rotatedRefreshToken ?? stored.refreshToken;
    const reconnectedTokens = getReconnectedTokens();
    if (reconnectedTokens) {
      logger.info('[TOKEN REFRESH] Org was reconnected during the refresh — keeping the reconnected tokens');
      return reconnectedTokens;
    }
    updateAccessTokens(org.uniqueId, { accessToken: newAccessToken, refreshToken: newRefreshToken });
    logger.info('[TOKEN REFRESH] Salesforce token rotated and persisted');
    return { accessToken: newAccessToken, refreshToken: newRefreshToken };
  };

  // Defense-in-depth fallback used by the legacy refresh path inside the adapter.
  const getFreshTokens = async () => {
    try {
      return readTokensFromStore();
    } catch (ex) {
      logger.error('[ORG][REFRESH] Error fetching fresh tokens for race condition check', getErrorMessage(ex));
      return null;
    }
  };

  const jetstreamConn = new ApiConnection(
    {
      apiRequestAdapter: getApiRequestFactoryFn(fetch),
      userId: org.userId,
      organizationId: org.organizationId,
      accessToken,
      apiVersion,
      callOptions,
      instanceUrl: org.instanceUrl,
      refreshToken,
      logger: logger as any,
      enableLogging: false,
      sfdcClientId,
      credentialRecordId: `${orgSessionId}:${org.uniqueId}`,
      refreshTokens,
      getFreshTokens,
    },
    handleRefresh,
    handleConnectionError,
  );

  return { org, jetstreamConn };
}
