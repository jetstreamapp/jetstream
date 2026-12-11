import { ERROR_MESSAGES, HTTP } from '@jetstream/shared/constants';
import { getErrorMessageAndStackObj } from '@jetstream/shared/utils';
import { parse } from '@jetstreamapp/simple-xml';
import isObject from 'lodash/isObject';
import {
  BulkProofScheme,
  captureDpopNonce,
  DPOP_NONCE_ERROR,
  DpopSigner,
  getBulkProofScheme,
  getOtherBulkProofScheme,
  isBulkV1Url,
  setBulkProofScheme,
  signRequestWithDpop,
} from './dpop';
import {
  ApiRequestOptions,
  ApiRequestOutputType,
  BulkXmlErrorResponse,
  ConditionalResponse,
  FetchFn,
  FetchOptions,
  FetchResponse,
  Logger,
  SoapErrorResponse,
} from './types';

const SOAP_API_AUTH_ERROR_REGEX = /<faultcode>[a-zA-Z]+:INVALID_SESSION_ID<\/faultcode>/;
// What SOAP answers instead when a DPoP-bound token's proof is refused, most often because its nonce is stale
const SOAP_API_DPOP_AUTH_ERROR_REGEX = /<faultcode>[a-zA-Z]+:INVALID_AUTH_HEADER<\/faultcode>/;
// Bulk API v1 reports session-auth failures as HTTP 400 with an XML body instead of a 401
const BULK_XML_AUTH_ERROR_REGEX = /<exceptionCode>InvalidSessionId<\/exceptionCode>/;
// Shows up for certain API requests, such as Identity
const BAS_ACCESS_TOKEN_403 = 'Bad_OAuth_Token';
/**
 * Salesforce's edge serves a full HTML page instead of a structured API error during maintenance windows,
 * upstream failures, and org-level outages. We have observed at least four distinct pages across 500/503
 * responses, so matching them by content is the only way to cover the class.
 *
 * Deliberately matched on the body rather than the `content-type` header: the header check would also
 * capture the HTML-bodied 420 handled below, which has its own message, and every one of these pages opens
 * with a doctype or `<html>` regardless of what headers the edge sets. No Salesforce API error body — JSON,
 * SOAP, or Bulk XML — starts this way, so a real error message can never be shadowed by this.
 */
const HTML_ERROR_PAGE_REGEX = /^\s*<(?:!doctype|html)/i;

/** Identifies a SOAP error for callers that request the raw text of a SOAP response, see `ApiMetadata.read()` */
const SOAP_ENVELOPE_REGEX = /^\s*(?:<\?xml[^>]*\?>\s*)?<(?:\w+:)?Envelope[\s>]/;

export class ApiRequestError extends Error {
  readonly status: number;
  readonly statusText?: string;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly type: string;
  /** Salesforce's machine-readable error code (e.g. `INVALID_FIELD`), when the error response included one */
  readonly errorCode?: string;
  /**
   * Picked up by the API's error handler and returned to the client as the response's `data`, so callers can key on
   * the Salesforce error code instead of matching on message text.
   */
  readonly additionalData?: { code: string };
  /** The credential record of the connection that failed, so a request that uses two orgs can tell which one it was */
  readonly credentialRecordId?: string;

  constructor(message: string | undefined, response: FetchResponse<unknown>, errorCode?: string, credentialRecordId?: string) {
    super(message);
    this.credentialRecordId = credentialRecordId;
    if (errorCode) {
      this.errorCode = errorCode;
      this.additionalData = { code: errorCode };
    }
    if (response) {
      this.status = response.status;
      this.statusText = response.statusText;
      this.ok = response.ok;
      this.headers = response.headers;
      this.type = response.type;
    }
  }
}

/**
 * Resolves the outbound request URL against the org's `instanceUrl` and asserts it stays on the
 * same origin over HTTPS before we attach the session's bearer/`X-SFDC-Session`. `url` on the
 * manual-request and stream-download endpoints is fully caller-controlled, so a value like
 * `@evil.com/x`, `//evil.com`, `https://evil.com`, or one using userinfo/backslash tricks could
 * otherwise override the authority and exfiltrate the org's credentials to an attacker host.
 *
 * Resolving with `new URL(url, instanceUrl)` and pinning `resolved.origin === instance origin`
 * neutralizes all of those regardless of the underlying fetch/undici runtime, and returning the
 * resolved string means the actual fetch parses the exact same value we validated.
 */
export function resolveSameOriginRequestUrl(url: string, instanceUrl: string): string {
  const instanceOrigin = new URL(instanceUrl).origin;
  const resolved = new URL(url, instanceUrl);
  if (resolved.origin !== instanceOrigin || resolved.protocol !== 'https:') {
    throw new Error(`Request URL must stay on the Salesforce instance origin over HTTPS: ${url}`);
  }
  return resolved.toString();
}

/** Redirect hops followed for one Salesforce request before it is abandoned, matching curl's conservative default. */
export const MAX_REDIRECT_HOPS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Headers that describe a request body, dropped when a redirect turns the request into a body-less GET. */
const BODY_HEADERS = new Set(['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location']);

/**
 * Whether a request body is a one-shot stream that is gone once the first attempt has started sending it.
 * Strings, buffers, blobs and form data can be sent again, so they are deliberately not matched here: only the
 * stream types that cannot be rewound change how a retry behaves.
 */
export function isConsumableStreamBody(body: unknown): boolean {
  if (!body || typeof body !== 'object') {
    return false;
  }
  const candidate = body as { getReader?: unknown; pipe?: unknown; [Symbol.asyncIterator]?: unknown };
  return (
    typeof candidate.getReader === 'function' ||
    typeof candidate.pipe === 'function' ||
    typeof candidate[Symbol.asyncIterator] === 'function'
  );
}

const STREAM_RESUBMIT_MESSAGE =
  'Your Salesforce connection was refreshed, but the upload could not be resent automatically. Please try the upload again.';

/** The retry after a token refresh cannot reuse a stream the first attempt already consumed, so the user has to resubmit. */
function createStreamResubmitError(message = STREAM_RESUBMIT_MESSAGE) {
  return new ApiRequestError(message, new Response(null, { status: 409, statusText: 'Conflict' }));
}

type RedirectableFetchOptions = Omit<FetchOptions, 'headers'> & { headers: Record<string, string> };

/**
 * Adds the org's credentials to a request that is about to be sent. Called once per attempt, redirect hops included,
 * because a DPoP proof is bound to one URL and can only be used once.
 */
type AddCredentialsFn = (url: string, options: RedirectableFetchOptions) => Promise<RedirectableFetchOptions> | RedirectableFetchOptions;

/**
 * The request to send for a redirect, following the Fetch standard: a 303 always becomes a body-less GET,
 * a 301/302 does so for a POST, and a 307/308 re-sends the same method and body.
 */
function getRedirectedRequestOptions(status: number, options: RedirectableFetchOptions): RedirectableFetchOptions {
  const method = options.method || 'GET';
  const becomesGet = status === 303 || ((status === 301 || status === 302) && method === 'POST');
  if (!becomesGet) {
    return options;
  }
  const headers = Object.fromEntries(Object.entries(options.headers).filter(([name]) => !BODY_HEADERS.has(name.toLowerCase())));
  return { ...options, method: 'GET', body: undefined, duplex: undefined, headers };
}

/**
 * Issues the request with `redirect: 'manual'` and follows redirects itself so that every hop is checked
 * against the org's instance origin before the session credentials are sent again. The runtime's own
 * redirect handling only strips `Authorization` when the origin changes and keeps every other header,
 * so a caller-chosen Salesforce path that answers with a cross-origin redirect would otherwise carry
 * `X-SFDC-Session` to the foreign host. Same-origin redirects keep working; cross-origin ones are refused.
 *
 * In a browser fetch (web extension) a manual redirect comes back as an `opaqueredirect` response with
 * no `Location` to validate, so it is refused outright. Canvas is not covered: its adapter sends requests
 * through the Canvas SDK's XHR, which ignores `redirect` and follows redirects itself. A 3xx without a
 * `Location` header is handed back to the caller like any other non-ok response.
 */
async function fetchFollowingSameOriginRedirects(
  fetch: FetchFn,
  url: string,
  options: RedirectableFetchOptions,
  instanceUrl: string,
  logger: Logger,
  addCredentials: AddCredentialsFn,
): Promise<FetchResponse> {
  let currentUrl = url;
  let currentOptions: RedirectableFetchOptions = { ...options, redirect: 'manual' };
  for (let hop = 0; ; hop++) {
    const requestUrl = currentUrl;
    const requestMethod = currentOptions.method || 'GET';
    const response = await fetch(requestUrl, await addCredentials(requestUrl, currentOptions)).catch((ex) =>
      handleFetchFailure(ex, requestUrl, requestMethod, logger),
    );
    if (response.type === 'opaqueredirect') {
      throw new Error('Salesforce responded with a redirect that cannot be followed securely');
    }
    const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('Location') : null;
    if (!location) {
      return response;
    }
    if (hop >= MAX_REDIRECT_HOPS) {
      throw new Error(`Salesforce redirected more than ${MAX_REDIRECT_HOPS} times, giving up: ${requestUrl}`);
    }
    // The redirect body is never read; draining it releases the connection back to the pool.
    response.text().catch(() => undefined);
    // `Location` is relative to the URL that was just requested, which is already on the instance origin.
    currentUrl = resolveSameOriginRequestUrl(new URL(location, requestUrl).toString(), instanceUrl);
    currentOptions = getRedirectedRequestOptions(response.status, currentOptions);
    if (isConsumableStreamBody(currentOptions.body)) {
      throw createStreamResubmitError(
        'Salesforce redirected an upload that was already being sent, so it cannot be resent. Please try the upload again.',
      );
    }
    logger.debug({ status: response.status, from: requestUrl, to: currentUrl }, '[API REQUEST] Following same-origin redirect');
  }
}

export const CALLOUT_ADAPTER_PARSE_OPTIONS = {
  trimValues: true,
  ignoreAttributes: false,
  removeNSPrefix: true,
  attributeNamePrefix: '@_',
  processEntities: false,
  parseTagValue: true,
} as const;

function parseXml(value: string) {
  return parse(value, CALLOUT_ADAPTER_PARSE_OPTIONS);
}

// Headers that must always come from the server-bound session — caller-supplied values are dropped
// so the proxy cannot be coerced into using a different bearer/session/cookie/host.
const DENIED_CALLER_HEADERS = new Set(['authorization', 'cookie', 'dpop', 'host', 'x-sfdc-session']);

export function sanitizeCallerHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) {
    return headers;
  }
  const sanitized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!DENIED_CALLER_HEADERS.has(name.toLowerCase())) {
      sanitized[name] = value;
    }
  }
  return sanitized;
}

export interface RefreshedTokens {
  accessToken: string;
  refreshToken: string;
}

/**
 * Caller-supplied refresh orchestrator. Owns:
 *  - cross-process coordination (e.g. Postgres advisory lock on web; in-memory check on desktop)
 *  - the optimistic re-read against the source of truth
 *  - the Salesforce `exchangeRefreshToken` call (only when this caller is the chosen refresher)
 *  - persistence of the rotated tokens
 *
 * Invoked at most once concurrently per credential record (or per adapter if unpersisted) via the single-flight
 * cache below — concurrent callers within the same process share the same in-flight promise.
 */
export type RefreshTokensFn = (currentAccessToken: string) => Promise<RefreshedTokens>;

export interface ApiRequestFactoryOptions {
  logger?: Logger;
  /**
   * Primary refresh entrypoint. When provided, takes precedence over the legacy `onRefresh`
   * path and is wrapped in an in-process single-flight cache so that N concurrent 401s on the
   * same connection collapse to one Salesforce token exchange.
   */
  refreshTokens?: RefreshTokensFn;
  /** Trusted persisted credential record ID. Omit to coalesce only within this adapter. */
  credentialRecordId?: string;
  onConnectionError?: (error: string) => void;
  /** Trace-level request/response body logging. Refresh-flow logs are always emitted. */
  enableLogging?: boolean;
  /**
   * Defense-in-depth fallback. Only fires when `refreshTokens` is not provided AND the
   * legacy `onRefresh` path's Salesforce call rejected (i.e. another worker won the rotation
   * race before this one wrote). Returns the canonical tokens from the source of truth so
   * the loser can retry without re-calling Salesforce.
   */
  getFreshTokens?: () => Promise<RefreshedTokens | null>;
  /**
   * Set when the org's tokens are DPoP-bound. Every request is then signed with this key instead of being sent as a
   * plain bearer request, which Salesforce refuses for a bound token.
   */
  dpop?: DpopSigner;
  /**
   * @deprecated Use `refreshTokens` instead. Retained for callers that have not yet migrated
   * to the single-flight refresh pattern. Will be removed once all callers are migrated.
   */
  onRefresh?: (accessToken: string, refreshToken?: string, skipPersistence?: boolean) => Promise<void> | void;
}

// Concurrent 401 handlers (e.g. Promise.all over batched metadata reads) share one refresh, because with refresh-token
// rotation each extra Salesforce call invalidates the losers' refresh token.
// Keyed by credential record id, NOT Salesforce identity: independent Jetstream accounts can connect the same
// Salesforce identity with different grants. An adapter without a record id uses a per-adapter Symbol, so it only
// coalesces within itself.
const REFRESH_IN_FLIGHT = new Map<string | symbol, Promise<RefreshedTokens>>();

async function runSingleFlightRefresh(
  key: string | symbol,
  currentAccessToken: string,
  refreshTokens: RefreshTokensFn,
  logger: Logger,
): Promise<RefreshedTokens> {
  const inFlight = REFRESH_IN_FLIGHT.get(key);
  if (inFlight) {
    logger.debug({ key }, '[TOKEN REFRESH] Joining in-flight refresh');
    return inFlight;
  }
  const promise = refreshTokens(currentAccessToken).finally(() => {
    REFRESH_IN_FLIGHT.delete(key);
  });
  REFRESH_IN_FLIGHT.set(key, promise);
  return promise;
}

const NOOP_LOGGER: Logger = {
  trace: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
};

/**
 * Factory function to get api request
 * Requires a fetch compatible function to avoid relying any specific fetch implementation
 */
export function getApiRequestFactoryFn(fetch: FetchFn) {
  return (options: ApiRequestFactoryOptions = {}) => {
    const { logger = NOOP_LOGGER, refreshTokens, onConnectionError, enableLogging, getFreshTokens, onRefresh, dpop } = options;
    const refreshKey = options.credentialRecordId ?? Symbol();
    const apiRequest = async <Response = unknown>(
      requestOptions: ApiRequestOptions,
      attemptRefresh = true,
      /** Internal: set on the one retry that signs a Bulk API 1.0 proof with the other URL scheme */
      bulkProofSchemeOverride?: BulkProofScheme,
    ): Promise<Response> => {
      // eslint-disable-next-line prefer-const
      let { url, body, outputType, duplex } = requestOptions;
      const { method = 'GET', sessionInfo, headers, rawBody = false } = requestOptions;
      const { accessToken, instanceUrl } = sessionInfo;
      // Resolve + assert same-origin/HTTPS before attaching session credentials so a caller-controlled
      // `url` cannot redirect the org's bearer token to an attacker host (SSRF / credential exfiltration).
      url = resolveSameOriginRequestUrl(url, instanceUrl);
      outputType = outputType || 'json';
      if (isObject(body) && !rawBody) {
        body = JSON.stringify(body);
      }
      // A stream body is consumed by the first attempt, so a retry after a token refresh cannot resend it
      const isBodyConsumable = isConsumableStreamBody(body);
      /**
       * Retries the request with refreshed credentials, or refuses when the body was a stream the first attempt consumed.
       * The refusal is a returned rejected promise and must never become a `throw`: every caller sits inside a `try` whose
       * `catch` treats a thrown error as a failed refresh and would mark the connection expired.
       */
      const retryWithRefreshedSession = (nextSessionInfo: ApiRequestOptions['sessionInfo']): Promise<Response> => {
        // replace token in body for SOAP requests that embed the bearer
        if (typeof requestOptions.body === 'string' && requestOptions.body.includes(accessToken)) {
          requestOptions.body = requestOptions.body.replace(accessToken, nextSessionInfo.accessToken);
        }
        if (isBodyConsumable) {
          return Promise.reject(createStreamResubmitError());
        }
        return apiRequest<Response>({ ...requestOptions, sessionInfo: nextSessionInfo }, false);
      };

      const bulkProofScheme = bulkProofSchemeOverride ?? getBulkProofScheme();
      const addCredentials: AddCredentialsFn = (requestUrl, fetchOptions) => {
        if (dpop) {
          return signRequestWithDpop(dpop, { accessToken, url: requestUrl, bulkScheme: bulkProofScheme }, fetchOptions);
        }
        return {
          ...fetchOptions,
          headers: { ...fetchOptions.headers, Authorization: `Bearer ${accessToken}`, [HTTP.HEADERS.X_SFDC_Session]: accessToken },
        };
      };

      if (enableLogging) {
        logger.trace(`[API REQUEST]: ${method} ${url}`);
      }

      // Redirects are followed by hand so each hop is re-checked against the instance origin before the
      // credentials below are sent again (see fetchFollowingSameOriginRedirects).
      return fetchFollowingSameOriginRedirects(
        fetch,
        url,
        {
          method,
          body,
          duplex,
          // Salesforce marks describe responses as cacheable, and where Salesforce is called straight from the
          // browser (Canvas, web extension) the HTTP cache kept serving a stale describe even after an explicit
          // refresh, so new objects/fields never appeared. Jetstream keeps its own cache, so always go to the network.
          cache: 'no-store',
          headers: {
            // default headers, can be overridden by caller
            [HTTP.HEADERS.CONTENT_TYPE]: 'application/json; charset=UTF-8',
            [HTTP.HEADERS.ACCEPT]: 'application/json; charset=UTF-8',
            // caller-provided overrides (auth/session/cookie/host stripped)
            ...sanitizeCallerHeaders(headers),
          },
        },
        instanceUrl,
        logger,
        // Server-bound credentials are added AFTER caller headers so they always win
        addCredentials,
      )
        .then(async (response) => {
          if (dpop) {
            captureDpopNonce(dpop, response);
          }
          if (enableLogging) {
            logger.trace(`[API RESPONSE]: ${response.status}`);
            if (response.status !== 204) {
              response
                .clone()
                .text()
                .then((responseBody) => logger.trace({ responseBody }))
                // eslint-disable-next-line @typescript-eslint/no-empty-function
                .catch(() => {});
            }
          }
          if (outputType === 'conditionalJson') {
            // Without a date to compare against there is nothing "not modified" could refer to
            const isNotModified = response.status === 304 && !!headers?.[HTTP.HEADERS.IF_MODIFIED_SINCE];
            if (response.ok || isNotModified) {
              return getConditionalResponse(response);
            }
          }
          if (response.ok) {
            if (bulkProofSchemeOverride) {
              setBulkProofScheme(bulkProofSchemeOverride);
            }
            // Raw-response callers must get the response even for 204 No Content — the early
            // return below would hand them `undefined`, which surfaced successful report
            // DELETEs as 400 errors through /api/request-manual.
            if (outputType === 'response') {
              return response;
            }
            if (response.status === 204) {
              return;
            }
            if (outputType === 'text') {
              return response.text();
            } else if (outputType === 'arrayBuffer') {
              return response.arrayBuffer();
            } else if (outputType === 'stream') {
              return response.body;
            } else if (outputType === 'xml') {
              return response.text().then((text) => parseXml(text));
            } else if (outputType === 'soap') {
              return response.text().then((text) => parseXml(text));
            } else if (outputType === 'void') {
              return;
            } else {
              return response.text().then(parseJsonResponse);
            }
          }

          let responseText = await response.clone().text();
          let refreshFailedTransiently = false;

          const isBulkAuthFailure = response.status === 400 && BULK_XML_AUTH_ERROR_REGEX.test(responseText);

          // A refused Bulk API 1.0 proof may only mean Salesforce expects the other URL scheme in it (see `dpop.ts`),
          // so that is tried once before the token is refreshed.
          const canRetryBulkProofScheme = !bulkProofSchemeOverride && !isBodyConsumable && outputType !== 'response' && isBulkV1Url(url);
          if (dpop && isBulkAuthFailure && canRetryBulkProofScheme) {
            try {
              return await apiRequest<Response>(requestOptions, false, getOtherBulkProofScheme(bulkProofScheme));
            } catch {
              // Not the scheme, continue with the original response
            }
          }

          if (
            attemptRefresh &&
            (response.status === 401 ||
              isBulkAuthFailure ||
              (response.status === 403 && responseText === BAS_ACCESS_TOKEN_403) ||
              (response.status === 500 && SOAP_API_AUTH_ERROR_REGEX.test(responseText)) ||
              (!!dpop && response.status === 500 && SOAP_API_DPOP_AUTH_ERROR_REGEX.test(responseText))) &&
            sessionInfo.sfdcClientId &&
            sessionInfo.refreshToken
          ) {
            const logContext = {
              url,
              method,
              orgId: sessionInfo.organizationId,
              userId: sessionInfo.userId,
              status: response.status,
            };

            // Preferred path: single-flight + caller-owned refresh orchestrator. The closure handles
            // optimistic re-read, the Salesforce token exchange, and persistence. Losers within the
            // same process await the winner's promise rather than racing on Salesforce.
            if (refreshTokens) {
              try {
                logger.debug(logContext, '[TOKEN REFRESH] Attempting refresh via injected closure');
                const refreshed = await runSingleFlightRefresh(refreshKey, accessToken, refreshTokens, logger);
                logger.debug(
                  { ...logContext, tokenRotated: refreshed.refreshToken !== sessionInfo.refreshToken },
                  '[TOKEN REFRESH] Refresh resolved',
                );
                // sessionInfo is a shared reference with ApiConnection — mutating it here updates the
                // connection's canonical state for all future requests without an extra callback hop.
                sessionInfo.accessToken = refreshed.accessToken;
                sessionInfo.refreshToken = refreshed.refreshToken;
                return retryWithRefreshedSession({ ...sessionInfo, accessToken: refreshed.accessToken });
              } catch (ex) {
                if (isTransientRefreshFailure(ex)) {
                  logger.warn(
                    { ...logContext, ...getRefreshFailureLogFields(ex) },
                    '[TOKEN REFRESH] Refresh failed temporarily — connection left as is',
                  );
                  refreshFailedTransiently = true;
                } else {
                  logger.warn(
                    { ...logContext, ...getRefreshFailureLogFields(ex) },
                    '[TOKEN REFRESH] Refresh closure failed — marking connection invalid',
                  );
                  responseText = ERROR_MESSAGES.SFDC_EXPIRED_TOKEN;
                  onConnectionError?.(ERROR_MESSAGES.SFDC_EXPIRED_TOKEN);
                }
              }
            } else {
              // Legacy path retained for callers not yet migrated to `refreshTokens`. Still vulnerable
              // to the rotation race; the `getFreshTokens` fallback below is best-effort recovery.
              try {
                logger.debug(logContext, '[TOKEN REFRESH] Attempting token refresh (legacy path)');
                const { access_token: newAccessToken, refresh_token: newRefreshToken } = await exchangeRefreshToken(fetch, sessionInfo, {
                  dpop,
                });
                logger.debug({ ...logContext, tokenRotated: !!newRefreshToken }, '[TOKEN REFRESH] Token refresh successful (legacy path)');
                await onRefresh?.(newAccessToken, newRefreshToken);
                return retryWithRefreshedSession({ ...sessionInfo, accessToken: newAccessToken });
              } catch (ex) {
                logger.warn({ ...logContext, ...getRefreshFailureLogFields(ex) }, '[TOKEN REFRESH] Unable to refresh accessToken');

                // Check if another worker already refreshed (race condition on token rotation).
                // If the DB has a different access token, a concurrent request won the race — retry with fresh tokens.
                // `return await` (not bare `return`) is deliberate: it keeps the recursive retry inside this
                // try/catch so a second failure still falls through to onConnectionError below.
                if (getFreshTokens) {
                  try {
                    const freshTokens = await getFreshTokens();
                    if (freshTokens && freshTokens.accessToken !== accessToken) {
                      logger.info(logContext, '[TOKEN REFRESH] Concurrent refresh detected — retrying with tokens from another worker');
                      // Sync the connection's canonical session state without re-persisting (DB already has these
                      // tokens — that's how we got them). Also mutates the shared sessionInfo reference so
                      // subsequent requests on this connection stop hitting the stale token path.
                      await onRefresh?.(freshTokens.accessToken, freshTokens.refreshToken, true);
                      const retry = retryWithRefreshedSession({ ...sessionInfo, ...freshTokens });
                      // A refused stream retry is returned, not awaited: awaiting would send it to the catch below
                      return isBodyConsumable ? retry : await retry;
                    }
                  } catch (freshEx) {
                    logger.warn(
                      { ...logContext, ...getErrorMessageAndStackObj(freshEx) },
                      '[TOKEN REFRESH] Failed to retrieve fresh tokens for race condition check',
                    );
                  }
                }

                if (isTransientRefreshFailure(ex)) {
                  refreshFailedTransiently = true;
                } else {
                  responseText = ERROR_MESSAGES.SFDC_EXPIRED_TOKEN;
                  onConnectionError?.(ERROR_MESSAGES.SFDC_EXPIRED_TOKEN);
                }
              }
            }
          } else if (response.status === 420 && response.headers.get(HTTP.HEADERS.CONTENT_TYPE) === 'text/html') {
            // Keeps its own message ahead of the generic HTML-page handling in `handleSalesforceApiError`,
            // which no longer sees a markup body once this replaces it.
            responseText = 'An unexpected response was received from Salesforce. Please try again.';
          }
          // don't throw if caller wants the response back
          if (outputType === 'response') {
            return response as Response;
          }

          if (refreshFailedTransiently) {
            throw new TransientRefreshError();
          }

          const { message, errorCode } = handleSalesforceApiError(outputType || 'json', responseText, response.status);
          throw new ApiRequestError(message, response, errorCode, options.credentialRecordId);
        })
        .then((response) => {
          return response as Response;
        });
    };
    return apiRequest;
  };
}

/**
 * For failures where Salesforce gave us no HTTP error to pass through, so they are reported as a 502 and attributed
 * upstream instead of surfacing as an unexplained Jetstream 500.
 */
function createBadGatewayError(message: string | undefined) {
  return new ApiRequestError(message, new Response(null, { status: 502, statusText: 'Bad Gateway' }));
}

/**
 * TLS failures where the certificate chain does not lead to a trusted root. Behind a proxy that inspects TLS traffic,
 * every request fails this way until the proxy's certificate authority is trusted, so retrying never helps.
 */
const UNTRUSTED_CERTIFICATE_ERROR_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

/**
 * A user-facing message for a Node fetch that failed because the server's certificate is not trusted, or `null` for any
 * other failure. Undici keeps the TLS error code on the `cause` of its `TypeError: fetch failed`. In the desktop app the
 * message points to the setting that trusts the operating system's certificate store, which is where IT teams install
 * their inspection certificate.
 */
export function getUntrustedCertificateErrorMessage(ex: unknown, hostname: string): string | null {
  if (!(ex instanceof TypeError)) {
    return null;
  }
  const code = (ex.cause as { code?: unknown } | undefined)?.code;
  if (typeof code !== 'string' || !UNTRUSTED_CERTIFICATE_ERROR_CODES.has(code)) {
    return null;
  }
  const message = `The security certificate for ${hostname} is not trusted (${code}).`;
  const isDesktopApp = typeof process !== 'undefined' && !!process.versions?.electron;
  if (!isDesktopApp) {
    return message;
  }
  return `${message} This usually means a proxy or firewall on your network is inspecting traffic. Turn on "Trust certificates installed on this computer" in Settings, or ask your IT team to install their certificate authority on this computer.`;
}

/**
 * Node's fetch (undici) rejects with a bare `TypeError: fetch failed` when the connection to Salesforce fails, and keeps
 * the reason (ECONNRESET, EAI_AGAIN, UND_ERR_SOCKET, ...) only on `cause`. These are reported as a 502 so they are
 * attributed upstream and retried by clients like any other gateway failure, and the reason is logged because nothing
 * downstream sees it. A domain that does not resolve means the org itself is gone (most often a deleted sandbox), so it
 * gets a message the user can act on and a 404: retrying never helps, and a page that fans out requests against a dead
 * org would otherwise look like a 5xx outage. Anything else, including browser and Electron transports, is rethrown
 * unchanged.
 */
function handleFetchFailure(ex: unknown, url: string, method: string, logger: Logger): never {
  if (!(ex instanceof TypeError) || ex.message !== 'fetch failed') {
    throw ex;
  }
  const cause = ex.cause as { code?: string; message?: string; name?: string } | undefined;
  const code = cause?.code || cause?.name || 'unknown';
  const { hostname, pathname } = new URL(url);
  logger.warn({ code, cause: cause?.message, method, hostname, pathname }, '[SALESFORCE][CONNECTION FAILED]');

  if (code === 'ENOTFOUND') {
    throw new ApiRequestError(
      `The Salesforce domain ${hostname} could not be found, so the org may have been deleted. Reconnect the org if it still exists, otherwise remove it from Jetstream.`,
      new Response(null, { status: 404, statusText: 'Not Found' }),
    );
  }
  const untrustedCertificateMessage = getUntrustedCertificateErrorMessage(ex, hostname);
  if (untrustedCertificateMessage) {
    throw createBadGatewayError(untrustedCertificateMessage);
  }
  throw createBadGatewayError(`The connection to Salesforce failed (${code}). This is usually temporary - please try again.`);
}

/**
 * Salesforce occasionally answers a JSON API call with a 2xx HTML page (maintenance, login interstitials), which would
 * otherwise escape as a raw `SyntaxError` from JSON parsing.
 */
function parseJsonResponse(responseText: string) {
  try {
    return JSON.parse(responseText);
  } catch (ex) {
    if (HTML_ERROR_PAGE_REGEX.test(responseText)) {
      throw createBadGatewayError(handleSalesforceApiError('json', responseText).message);
    }
    throw ex;
  }
}

async function getConditionalResponse(response: FetchResponse): Promise<ConditionalResponse<unknown>> {
  const limitInfo = response.headers.get(HTTP.HEADERS.SFORCE_LIMIT_INFO) || undefined;
  if (response.status === 304) {
    return { notModified: true, limitInfo };
  }
  return {
    notModified: false,
    data: parseJsonResponse(await response.text()),
    lastModified: response.headers.get(HTTP.HEADERS.LAST_MODIFIED) || undefined,
    limitInfo,
  };
}

/**
 * Pulls the message and error code out of a Salesforce error body. Each API reports these in its own shape - REST as
 * `[{ message, errorCode }]`, SOAP as a fault, Bulk v1 as an XML `error` element - and anything that does not parse
 * falls back to the raw body as the message.
 */
export function handleSalesforceApiError(
  outputType: ApiRequestOutputType,
  responseText?: string,
  status?: number,
): { message: string | undefined; errorCode?: string } {
  // Checked ahead of the per-format parsing: each branch below falls back to the raw body when parsing
  // fails, which would otherwise surface an entire HTML document as the error message.
  if (typeof responseText === 'string' && HTML_ERROR_PAGE_REGEX.test(responseText)) {
    return {
      message: `Salesforce returned an error page instead of a response${
        status ? ` (HTTP ${status})` : ''
      }. The org may be temporarily unavailable or undergoing maintenance - please try again shortly.`,
    };
  }
  if (typeof responseText !== 'string') {
    return { message: responseText };
  }
  try {
    if (outputType === 'json' || outputType === 'conditionalJson') {
      const tempResult = JSON.parse(responseText) as SalesforceJsonError | SalesforceJsonError[];
      const error = Array.isArray(tempResult) ? tempResult[0] : tempResult;
      return { message: error?.message || responseText, errorCode: asErrorCode(error?.errorCode) };
    }
    if (outputType === 'soap' || (outputType === 'text' && SOAP_ENVELOPE_REGEX.test(responseText))) {
      const { faultstring, faultcode } = (parseXml(responseText) as unknown as SoapErrorResponse).Envelope.Body.Fault;
      // Fault codes are namespace-qualified (`sf:INVALID_SESSION_ID`), which is noise to anything keying on the code
      return { message: faultstring || responseText, errorCode: asErrorCode(faultcode)?.replace(/^[^:]+:/, '') };
    }
    if (outputType === 'xml' && responseText.includes(`xmlns="http://www.force.com/2009/06/asyncapi/dataload"`)) {
      const { exceptionMessage, exceptionCode } = (parseXml(responseText) as unknown as BulkXmlErrorResponse).error;
      return { message: exceptionMessage || responseText, errorCode: asErrorCode(exceptionCode) };
    }
  } catch {
    // unparseable body - fall through to the raw text
  }
  return { message: responseText };
}

interface SalesforceJsonError {
  message?: string;
  errorCode?: unknown;
}

function asErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * The token endpoint answered with an error. Only a definitive rejection of the grant (for example `invalid_grant` for a
 * revoked or expired refresh token) means the connection is dead. A 5xx, timeout-style 408, or rate limit says nothing about
 * the grant, so callers must not persist an expired connection for those.
 */
export class RefreshTokenExchangeError extends Error {
  readonly status: number;
  /** OAuth `error` code from the response body (e.g. `invalid_grant`), when Salesforce sent one */
  readonly oauthError?: string;
  readonly isTransient: boolean;

  constructor(status: number, oauthError?: string) {
    const isTransient = status >= 500 || status === 408 || status === 429;
    super(isTransient ? TRANSIENT_REFRESH_FAILURE_MESSAGE : ERROR_MESSAGES.SFDC_EXPIRED_TOKEN);
    this.name = 'RefreshTokenExchangeError';
    this.status = status;
    this.oauthError = oauthError;
    this.isTransient = isTransient;
  }
}

async function readOAuthError(response: FetchResponse): Promise<string | undefined> {
  try {
    const { error } = JSON.parse(await response.text()) as { error?: unknown };
    return asErrorCode(error);
  } catch {
    return undefined;
  }
}

/** Network failures that say nothing about the grant. `ENOTFOUND` is left out: it means the org's domain is gone. */
const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/**
 * Prisma codes for the database being unreachable, timing out, out of connections or hitting a transaction conflict.
 * Matched by code rather than by importing Prisma, because this library also runs in browsers and the extension.
 * Anything else (a missing row, a constraint violation, a validation error) is not an outage and is left unclassified.
 */
const TRANSIENT_DATABASE_ERROR_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034']);

/**
 * Whether a failed token refresh says nothing about the grant itself: a timeout, a network failure, a 5xx from the token
 * endpoint, or a database outage while persisting. Deliberately an allow-list: anything not recognised here keeps being
 * treated as an expired connection, as it always has been.
 */
export function isTransientRefreshFailure(ex: unknown): boolean {
  if (ex instanceof RefreshTokenExchangeError) {
    return ex.isTransient;
  }
  if (!(ex instanceof Error)) {
    return false;
  }
  if (ex.name === 'TimeoutError' || ex.name === 'AbortError' || ex.name === 'PrismaClientInitializationError') {
    return true;
  }
  const code = (ex as { code?: unknown }).code ?? (ex.cause as { code?: unknown } | undefined)?.code;
  if (typeof code === 'string' && (TRANSIENT_NETWORK_ERROR_CODES.has(code) || TRANSIENT_DATABASE_ERROR_CODES.has(code))) {
    return true;
  }
  return isConnectionFailureTypeError(ex);
}

/**
 * Node's fetch (undici) and browser fetch both reject with a bare TypeError when the connection itself fails. Two of those
 * are not temporary: an untrusted certificate chain, a domain that no longer resolves, and the token endpoint's
 * `redirect: 'error'` rejection.
 */
function isConnectionFailureTypeError(ex: Error): boolean {
  if (!(ex instanceof TypeError) || !/^(fetch failed|failed to fetch|load failed|networkerror)/i.test(ex.message)) {
    return false;
  }
  const { code, message } = (ex.cause ?? {}) as { code?: unknown; message?: unknown };
  const isRedirectRejection = typeof message === 'string' && /redirect/i.test(message);
  // A domain that does not resolve means the org itself is gone, which `handleFetchFailure` reports separately
  return code !== 'ENOTFOUND' && !isRedirectRejection && !getUntrustedCertificateErrorMessage(ex, '');
}

function getRefreshFailureLogFields(ex: unknown) {
  return {
    ...getErrorMessageAndStackObj(ex),
    ...(ex instanceof RefreshTokenExchangeError ? { tokenEndpointStatus: ex.status, oauthError: ex.oauthError } : {}),
  };
}

/** A temporary refresh failure for which the existing org credentials should be kept. */
export class TransientRefreshError extends ApiRequestError {
  constructor() {
    super(TRANSIENT_REFRESH_FAILURE_MESSAGE, new Response(null, { status: 502, statusText: 'Bad Gateway' }));
  }
}

const TRANSIENT_REFRESH_FAILURE_MESSAGE =
  'Unable to refresh your Salesforce connection right now. This is usually temporary - please try again.';

/**
 * Bounds the Salesforce token exchange so a stalled `/services/oauth2/token` endpoint can't
 * pin a DB connection (held by `refreshTokensWithLock`'s transaction) indefinitely. SF's auth
 * endpoint is normally <500ms; 15s is comfortably above any healthy response time and well
 * below the surrounding transaction timeout so the abort fires first and we get a clean error.
 */
export const REFRESH_TOKEN_EXCHANGE_TIMEOUT_MS = 15_000;

/**
 * Exchanges a refresh token for a new access token (and possibly rotated refresh token).
 *
 * Exported so caller-supplied `RefreshTokensFn` closures (web middleware, desktop main process)
 * can invoke it from inside their own coordination (advisory lock, in-memory check, etc).
 *
 * The fetch is bounded by an `AbortSignal.timeout` so the call cannot hang forever — important
 * because the web path holds a Postgres advisory-lock transaction across this call.
 */
export async function exchangeRefreshToken(
  fetch: FetchFn,
  sessionInfo: ApiRequestOptions['sessionInfo'],
  { timeoutMs = REFRESH_TOKEN_EXCHANGE_TIMEOUT_MS, dpop }: { timeoutMs?: number; dpop?: DpopSigner } = {},
): Promise<{ access_token: string; refresh_token?: string }> {
  const searchParams = new URLSearchParams({
    grant_type: 'refresh_token',
  });
  if (sessionInfo.sfdcClientId) {
    searchParams.set('client_id', sessionInfo.sfdcClientId);
  }
  if (sessionInfo.sfdcClientSecret) {
    searchParams.set('client_secret', sessionInfo.sfdcClientSecret);
  }
  if (sessionInfo.refreshToken) {
    searchParams.set('refresh_token', sessionInfo.refreshToken);
  }
  const tokenUrl = `${sessionInfo.instanceUrl}/services/oauth2/token`;

  const requestTokens = async () => {
    const response = await fetch(tokenUrl, {
      method: 'POST',
      body: searchParams.toString(),
      headers: {
        [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.FORM_URL,
        [HTTP.HEADERS.ACCEPT]: HTTP.CONTENT_TYPE.JSON,
        // A bound refresh token is only honored with a proof signed by the key it was bound to
        ...(dpop ? { DPoP: await dpop.createProof({ method: 'POST', url: tokenUrl }) } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
      // The token endpoint never redirects; a 307/308 would otherwise re-POST the refresh token and client secret elsewhere.
      redirect: 'error',
    });
    if (dpop) {
      captureDpopNonce(dpop, response);
    }
    return response;
  };

  let response = await requestTokens();
  // Salesforce asks for a new nonce by refusing the request and sending the nonce to use, which is not a rejected grant
  if (dpop && response.status === 400 && (await readOAuthError(response.clone())) === DPOP_NONCE_ERROR) {
    response = await requestTokens();
  }
  if (!response.ok) {
    throw new RefreshTokenExchangeError(response.status, await readOAuthError(response));
  }
  return (await response.json()) as { access_token: string; refresh_token?: string };
}
