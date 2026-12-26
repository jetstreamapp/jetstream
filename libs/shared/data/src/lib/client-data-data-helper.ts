/* eslint-disable @typescript-eslint/no-explicit-any */
import { CSRF_TOKEN_INVALID_ERROR_TYPE, STEP_UP_AUTH_REQUIRED_ERROR_TYPE } from '@jetstream/auth/types';
import { logger } from '@jetstream/shared/client-logger';
import { HTTP } from '@jetstream/shared/constants';
import { delay } from '@jetstream/shared/utils';
import {
  ApiResponse,
  CacheItem,
  ListMetadataResult,
  ListMetadataResultRaw,
  Maybe,
  QueryResults,
  RetrieveResult,
  RetrieveResultRaw,
  SalesforceOrgUi,
} from '@jetstream/types';
import axios, {
  AxiosError,
  AxiosRequestConfig,
  AxiosResponse,
  AxiosResponseHeaders,
  InternalAxiosRequestConfig,
  RawAxiosResponseHeaders,
} from 'axios';
import { parseISO } from 'date-fns/parseISO';
import isEmpty from 'lodash/isEmpty';
import isObject from 'lodash/isObject';
import isString from 'lodash/isString';
import { v4 as uuid } from 'uuid';
import { getCacheItemHttp, getCacheKeyForHttp, saveCacheItemHttp, trackEntryRead } from './client-data-cache';
import { SOBJECT_DESCRIBE_CACHED_RESPONSES } from './client-data-data-cached-responses';
import { ApiRequestError, REQUEST_CANCELED_MESSAGE, StepUpRequiredError } from './client-data-errors';
import { CachedMetadata, publishIfOutOfDate, revalidateCacheItem, SendRevalidationRequest } from './client-data-revalidation';
import { errorMiddleware, notifyOrgActivity } from './middleware';

interface RequestOptions {
  org?: SalesforceOrgUi;
  targetOrg?: SalesforceOrgUi;
  mockHeaderKey?: string;
  useCache?: boolean;
  skipRequestCache?: boolean;
  skipCacheIfOlderThan?: number;
  useQueryParamsInCacheKey?: boolean;
  useBodyInCacheKey?: boolean;
  /**
   * When the response comes from the cache, ask Salesforce in the background whether it has changed. Set by
   * `handleCachedMetadataRequest`, which keeps the request and its cache key consistent.
   */
  revalidateInBackground?: CachedMetadata;
  retryCount?: number;
}

const RETRY_CONFIG = {
  /** Number of times to retry */
  retry: 2,
  /** Exponential Backoff */
  retryDelay: (retryCount: number) => {
    return retryCount * 1_000;
  },
  endpoints: [
    /^\/api\/metadata\/deploy\/([a-zA-Z0-9]+)$/,
    /^\/api\/metadata\/retrieve\/check-results$/,
    /^\/api\/bulk\/([a-zA-Z0-9]+)$/,
    /^\/api\/bulk\/([a-zA-Z0-9]+)\/([a-zA-Z0-9]+)$/,
    // Idempotent pagination — a transient failure mid-loop otherwise discards all previously fetched pages
    /^\/api\/query-more$/,
    // Fetched once during app boot and there is no second chance at it — a blip here costs the user
    // their entire session (see `fetchUserProfile`)
    /^\/api\/me$/,
  ],
  methods: new Set(['GET']),
  statusCodes: new Set([429, 500, 502, 503, 504]),
} as const;

export const AxiosAdapterConfig: { adapter?: (config: InternalAxiosRequestConfig) => Promise<AxiosResponse> } = {
  adapter: undefined,
};

function getHeader(headers: RawAxiosResponseHeaders | AxiosResponseHeaders, header: string) {
  if (!headers || !header) {
    return null;
  }
  const value = headers[header] || headers[header.toLowerCase()];
  if (!value && typeof headers.get === 'function') {
    return headers.get(header) || headers.get(header.toLowerCase());
  }
  return value;
}

const baseConfig: Partial<InternalAxiosRequestConfig> = {};

/** Use for API calls going to external locations */
export async function handleExternalRequest<T = any>(config: AxiosRequestConfig): Promise<AxiosResponse<T>> {
  const axiosInstance = axios.create({ ...baseConfig, ...config });
  axiosInstance.interceptors.response.use(
    (response) => {
      logger.info(`[HTTP][RES][${response.config.method?.toUpperCase()}][${response.status}]`, response.config.url, {
        response: response.data,
      });
      return response;
    },
    (error: AxiosError) => {
      logger.error('[HTTP][RESPONSE][ERROR]', {
        errorName: error.name,
        errorMessage: error.message,
      });
      let message = 'An unknown error has occurred';
      if (error.isAxiosError && error.response) {
        const response = error.response;
        message = error.message || 'An unknown error has occurred';
        logger.error(`[HTTP][RES][${response.config.method?.toUpperCase()}][${response.status}]`, response.config.url, {
          response: response.data,
        });
      }
      throw new Error(message);
    },
  );
  const response = await axiosInstance.request<T>(config);
  return response;
}

export async function handleRequest<T = any>(config: AxiosRequestConfig, options: RequestOptions = {}): Promise<ApiResponse<T>> {
  if (options.mockHeaderKey && isString(options.mockHeaderKey)) {
    config.headers = config.headers || {};
    config.headers[HTTP.HEADERS.X_MOCK_KEY] = options.mockHeaderKey;
  }
  options.retryCount = options.retryCount || 0;
  const axiosInstance = axios.create({ ...baseConfig, ...config, adapter: AxiosAdapterConfig.adapter });
  axiosInstance.interceptors.request.use(requestInterceptor(options));
  axiosInstance.interceptors.response.use(null, retryInterceptor(config, options));
  axiosInstance.interceptors.response.use(null, csrfRetryInterceptor(config, options));
  axiosInstance.interceptors.response.use(responseInterceptor(options), responseErrorInterceptor(options));
  const response = await axiosInstance.request<ApiResponse<T>>(config);
  return response.data;
}

const CSRF_TOKEN_URL = '/api/csrf-token';
const CSRF_SAFE_METHODS = new Set(['get', 'head', 'options']);

let sessionCsrfToken: string | null = null;
let pendingSessionCsrfToken: Promise<string | null> | null = null;

/**
 * The double-submit CSRF token for the logged in web session.
 *
 * The server keeps the token in an HttpOnly cookie, so the value is fetched from the server the first time a request
 * needs it and kept in memory; concurrent callers share one fetch. The server issues one token per session, so the
 * cached value stays valid until the session changes, which `csrfRetryInterceptor` recovers from.
 *
 * Desktop, the browser extension and canvas send requests through their own adapter without a session cookie, so
 * they have no token.
 */
export function getSessionCsrfToken(): Promise<string | null> {
  if (AxiosAdapterConfig.adapter) {
    return Promise.resolve(null);
  }
  if (sessionCsrfToken) {
    return Promise.resolve(sessionCsrfToken);
  }
  if (!pendingSessionCsrfToken) {
    pendingSessionCsrfToken = axios
      .get<ApiResponse<{ csrfToken: string }>>(CSRF_TOKEN_URL, {
        ...baseConfig,
        headers: { [HTTP.HEADERS.ACCEPT]: HTTP.CONTENT_TYPE.JSON },
      })
      .then(({ data }) => {
        sessionCsrfToken = data?.data?.csrfToken || null;
        return sessionCsrfToken;
      })
      .catch((ex) => {
        logger.warn('[CSRF] Failed to fetch CSRF token', ex);
        return null;
      })
      .finally(() => {
        pendingSessionCsrfToken = null;
      });
  }
  return pendingSessionCsrfToken;
}

/**
 * Forget the cached token so the next mutation fetches the one the server holds now. With `rejectedToken`, only that
 * token is dropped, so a rejection that arrives after another request already fetched the replacement keeps it.
 */
export function clearSessionCsrfToken(rejectedToken?: unknown) {
  if (!rejectedToken || rejectedToken === sessionCsrfToken) {
    sessionCsrfToken = null;
  }
}

/**
 * Handle requests
 * Add authentication and org info
 * Optionally returned cached response instead of actual response
 */
function requestInterceptor<T>(options: RequestOptions) {
  return async (config: InternalAxiosRequestConfig) => {
    const {
      org,
      targetOrg,
      useCache,
      skipRequestCache,
      skipCacheIfOlderThan,
      useQueryParamsInCacheKey,
      useBodyInCacheKey,
      revalidateInBackground,
    } = options;
    // add request headers
    config.headers = config.headers || ({} as any);
    config.headers[HTTP.HEADERS.X_CLIENT_REQUEST_ID] = config.headers[HTTP.HEADERS.X_CLIENT_REQUEST_ID] || uuid();

    if (!config.headers[HTTP.HEADERS.ACCEPT]) {
      config.headers[HTTP.HEADERS.ACCEPT] = HTTP.CONTENT_TYPE.JSON;
    }

    // Double-submit CSRF protection: the server checks this header against its HttpOnly cookie on every mutation
    if (config.url && !CSRF_SAFE_METHODS.has((config.method || 'get').toLowerCase())) {
      const csrfToken = await getSessionCsrfToken();
      if (csrfToken) {
        config.headers[HTTP.HEADERS.X_CSRF_TOKEN] = csrfToken;
      }
    }

    if (org) {
      config.headers[HTTP.HEADERS.X_SFDC_ID] = org.uniqueId || '';
    }

    if (targetOrg) {
      config.headers[HTTP.HEADERS.X_SFDC_ID_TARGET] = targetOrg.uniqueId || '';
    }

    // IF mock response header exists and mock response exists, return data instead of making actual request
    if (config.headers[HTTP.HEADERS.X_MOCK_KEY] && SOBJECT_DESCRIBE_CACHED_RESPONSES[config.headers[HTTP.HEADERS.X_MOCK_KEY] as string]) {
      config.adapter = (config: InternalAxiosRequestConfig) => {
        return new Promise((resolve) => {
          resolve({
            data: SOBJECT_DESCRIBE_CACHED_RESPONSES[config.headers?.[HTTP.HEADERS.X_MOCK_KEY] as string],
            status: 200,
            statusText: 'OK',
            headers: {},
            config,
          });
        });
      };
    } else if (useCache && org && !skipRequestCache) {
      // return cached response if available
      const cachedResults = await getCacheItemHttp<T>(config, org, useQueryParamsInCacheKey, useBodyInCacheKey);
      if (cachedResults) {
        // if skipCacheIfOlderThan is provided, then see if cache is older than provided date and skip cache if so
        if (!skipCacheIfOlderThan || (Number.isFinite(skipCacheIfOlderThan) && cachedResults.age >= skipCacheIfOlderThan)) {
          if (revalidateInBackground) {
            const { method, url, params, data } = config;
            trackServedEntry(org, cachedResults, revalidateInBackground);
            revalidateCacheItem(
              org,
              cachedResults,
              revalidateInBackground,
              getRevalidationSender<T>({ method, url, params, data }, org, revalidateInBackground),
            );
          }
          config.adapter = async (config: InternalAxiosRequestConfig) => {
            return new Promise((resolve) => {
              resolve({
                config,
                data: {
                  data: cachedResults.data,
                  cache: {
                    age: cachedResults.age,
                    exp: cachedResults.exp,
                    key: cachedResults.key,
                  },
                },
                headers: {
                  [HTTP.HEADERS.X_CACHE_RESPONSE]: '1',
                  [HTTP.HEADERS.X_CACHE_KEY]: cachedResults.key,
                  [HTTP.HEADERS.X_CACHE_AGE]: `${cachedResults.age}`,
                  [HTTP.HEADERS.X_CACHE_EXP]: `${cachedResults.exp}`,
                },
                status: 200,
                statusText: 'OK (CACHED)',
                request: {},
              });
            });
          };
        }
      }
    }

    logger.info(`[HTTP][REQ][${config.method?.toUpperCase()}]`, config.url, {
      request: {
        headers: config.headers.toJSON(),
        params: config.params,
        data: config.data,
      },
    });

    return config;
  };
}

/** The request that loads cached metadata, which is also what identifies it in the cache */
export function getCachedMetadataRequest(metadata: CachedMetadata) {
  const { type, isTooling } = metadata;
  switch (type) {
    case 'describeGlobal':
      return { method: 'get', url: '/api/describe', params: { isTooling } };
    case 'describeSObject':
      return { method: 'get', url: `/api/describe/${metadata.sobject}`, params: { isTooling } };
    case 'query':
      return {
        method: 'post',
        url: '/api/query',
        params: { isTooling, includeDeletedRecords: false, useCompositeApi: true },
        data: { query: metadata.soql },
      };
  }
}

/**
 * Loads metadata from the cache if possible, and checks in the background that the cached response is still current.
 * The cache key flags have to match the ones that `recheckCachedMetadata` uses.
 */
export function handleCachedMetadataRequest<T>(
  metadata: CachedMetadata,
  options: Pick<RequestOptions, 'org' | 'skipRequestCache' | 'mockHeaderKey'>,
): Promise<ApiResponse<T>> {
  return handleRequest<T>(getCachedMetadataRequest(metadata), {
    ...options,
    useCache: true,
    useQueryParamsInCacheKey: true,
    useBodyInCacheKey: true,
    revalidateInBackground: metadata,
  });
}

/**
 * Remember which version of an entry the pages are showing. Pages that were given another version are told, since the
 * entry can have been replaced by another tab, or been requested again, without them knowing.
 */
function trackServedEntry(org: SalesforceOrgUi, item: CacheItem, metadata: CachedMetadata) {
  publishIfOutOfDate(org, item.key, item, metadata);
  trackEntryRead(org, item);
}

/**
 * Cached query metadata always holds every record. A cached first page would refer to the other pages with a locator that
 * expires long before the cache does, and comparing only the first page would miss changes to the others.
 */
async function completeQueryResults<T>(
  results: QueryResults<T>,
  fetchPage: (nextRecordsUrl: string) => Promise<QueryResults<T>>,
): Promise<QueryResults<T>> {
  let { done, nextRecordsUrl, records } = results.queryResults;
  if (done || !nextRecordsUrl) {
    return results;
  }
  while (!done && nextRecordsUrl) {
    const page = await fetchPage(nextRecordsUrl);
    records = records.concat(page.queryResults.records);
    ({ done, nextRecordsUrl } = page.queryResults);
  }
  return { ...results, queryResults: { ...results.queryResults, records, nextRecordsUrl: undefined, done: true } };
}

function getQueryMoreRequest(nextRecordsUrl: string, isTooling: boolean) {
  return { method: 'get', url: '/api/query-more', params: { nextRecordsUrl, isTooling } };
}

function getRevalidationSender<T>(
  request: Pick<AxiosRequestConfig, 'method' | 'url' | 'params' | 'data'>,
  org: SalesforceOrgUi,
  metadata: CachedMetadata,
): SendRevalidationRequest<T> {
  return async (lastModified) => {
    const response = await sendRevalidationRequest<T>(request, org, lastModified);
    if (metadata.type !== 'query' || !response.data) {
      return response;
    }
    const data = await completeQueryResults(response.data as unknown as QueryResults, async (nextRecordsUrl) => {
      const page = await sendRevalidationRequest<QueryResults>(getQueryMoreRequest(nextRecordsUrl, metadata.isTooling), org);
      return page.data;
    });
    return { ...response, data: data as T };
  };
}

/**
 * Checks metadata that a page already shows, without reading it again. Pages are told if it is out of date, see
 * `onCachedMetadataChanged`. Never rejects.
 */
export async function recheckCachedMetadata(org: SalesforceOrgUi, metadata: CachedMetadata): Promise<void> {
  const request = getCachedMetadataRequest(metadata);
  const item = await getCacheItemHttp<unknown>(request, org, true, true);
  await publishIfOutOfDate(org, getCacheKeyForHttp(request, true, true), item, metadata);
  if (!item) {
    return;
  }
  await revalidateCacheItem(org, item, metadata, getRevalidationSender(request, org, metadata));
}

/**
 * Requests a cached response again. With `lastModified`, only if it changed since then.
 *
 * Deliberately has none of the response interceptors that `handleRequest` adds: nobody is waiting for this response, so
 * it must not be cached as if it were one, retried, reported as an org connection error or sign the user out.
 */
async function sendRevalidationRequest<T>(
  config: Pick<AxiosRequestConfig, 'method' | 'url' | 'params' | 'data'>,
  org: SalesforceOrgUi,
  lastModified?: string,
): Promise<ApiResponse<T>> {
  const axiosInstance = axios.create({ ...baseConfig, adapter: AxiosAdapterConfig.adapter });
  axiosInstance.interceptors.request.use(requestInterceptor({ org }));
  const response: AxiosResponse = await axiosInstance
    .request({ ...config, headers: lastModified ? { [HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE]: lastModified } : {} })
    .catch((error) => {
      if (axios.isAxiosError(error) && error.response) {
        return error.response;
      }
      throw error;
    });

  notifyOrgActivityFromResponse(response, { org });

  const body: Maybe<ApiResponse<T> & { error?: boolean; message?: string }> = response.data;
  // A deferred response reports its error in the body of a 200
  if (response.status >= 400 || body?.error) {
    const errorData = body?.data as Maybe<Record<string, unknown>>;
    throw new ApiRequestError(body?.message || `HTTP ${response.status}`, response.status, errorData ?? undefined);
  }
  return body ?? { data: undefined as T };
}

/**
 * Retry error responses if needed
 * Caller must set options.retry to true to enable retry
 */
function retryInterceptor(config: AxiosRequestConfig, options: RequestOptions = {}) {
  return async (error: AxiosError) => {
    let { retryCount } = options;
    retryCount = retryCount || 0;
    const { endpoints, retry, retryDelay, methods, statusCodes } = RETRY_CONFIG;
    // Network-level failures (no response at all — connection drop, proxy kill) are retryable for the
    // same idempotent GET endpoints as 429/5xx responses; canceled requests are never retried.
    const isRetryableNetworkError = !error.response && error.code !== AxiosError.ERR_CANCELED;
    if (
      retryCount <= retry &&
      methods.has(config.method || '') &&
      (statusCodes.has(error.response?.status || -1) || isRetryableNetworkError) &&
      endpoints.some((endpoint) => endpoint.test(config.url || ''))
    ) {
      /**
       * The response about to be discarded may already carry recorded activity - the org is resolved
       * before the handler that failed. The retry replaces it, so nothing downstream would ever see it.
       */
      if (error.response) {
        notifyOrgActivityFromResponse(error.response, options);
      }

      retryCount++;
      await delay(retryDelay(retryCount));
      logger.warn(`[HTTP][RETRYING REQUEST]`, config.url, { retryCount, error: error.message });

      options = { ...options, retryCount };
      config.headers = { ...config.headers, [HTTP.HEADERS.X_RETRY]: String(retryCount) };
      // The adapter must be carried over from `handleRequest`, otherwise the retry falls back to the
      // browser transport and skips the desktop/extension/canvas message-passing bridge entirely.
      const axiosInstance = axios.create({ ...config, adapter: AxiosAdapterConfig.adapter });
      axiosInstance.interceptors.request.use(requestInterceptor(options));
      axiosInstance.interceptors.response.use(responseInterceptor(options), responseErrorInterceptor(options));
      return await axiosInstance.request(config);
    }
    return Promise.reject(error);
  };
}

/**
 * Resend a request once when the server rejected it with a CSRF error.
 *
 * The CSRF check runs before any route handler, so the rejected request had no effect and is safe to
 * send again, mutations included. The cached token is dropped first, so the resend fetches the token the
 * server holds now: it replaces a cookie that was dropped by the browser or issued for another session.
 *
 * The resend instance carries no response interceptors at all: it has no CSRF interceptor, so a second
 * rejection is reported rather than retried, and whatever it returns goes back through the outer chain
 * registered by `handleRequest`, which processes the response exactly once.
 */
function csrfRetryInterceptor(config: AxiosRequestConfig, options: RequestOptions = {}) {
  return async (error: AxiosError) => {
    const errorBody = error.response?.data as Maybe<{ errorType?: string }>;
    if (error.response?.status !== 403 || errorBody?.errorType !== CSRF_TOKEN_INVALID_ERROR_TYPE) {
      return Promise.reject(error);
    }
    logger.warn(`[HTTP][CSRF][RETRYING REQUEST]`, config.url);
    clearSessionCsrfToken(
      error.config?.headers ? getHeader(error.config.headers as RawAxiosResponseHeaders, HTTP.HEADERS.X_CSRF_TOKEN) : null,
    );

    // The rejected attempt reached the server, so it was a cache miss and a second lookup would miss too
    const retryOptions: RequestOptions = { ...options, skipRequestCache: true };
    // The adapter must be carried over for the same reason as in `retryInterceptor`
    const axiosInstance = axios.create({ ...config, adapter: AxiosAdapterConfig.adapter });
    axiosInstance.interceptors.request.use(requestInterceptor(retryOptions));
    return await axiosInstance.request(config);
  };
}

/**
 * Tell the app about orgs whose inactivity deadline the server just pushed back.
 *
 * The server resolves an org - and resets its deadline - in middleware that runs before the route
 * handler, so this is reported on failed responses just as much as successful ones, and is checked on
 * both. Reading it from a header rather than inferring it from a 2xx also means responses the client
 * served itself, from its own cache or a local mock, correctly count as no activity at all.
 */
function notifyOrgActivityFromResponse(response: AxiosResponse, options: RequestOptions) {
  const header = getHeader(response.headers, HTTP.HEADERS.X_SFDC_ORG_ACTIVITY);
  if (!isString(header) || !header) {
    return;
  }
  const uniqueIdsWithActivity = header.split(',');
  [options.org, options.targetOrg].forEach((org) => {
    if (org && uniqueIdsWithActivity.includes(org.uniqueId)) {
      notifyOrgActivity(org);
    }
  });
}

/**
 * Handle successful responses
 */
function responseInterceptor<T>(options: RequestOptions): (response: AxiosResponse) => Promise<AxiosResponse<T>> {
  return async (response: AxiosResponse) => {
    const { org, useCache, useQueryParamsInCacheKey, useBodyInCacheKey, revalidateInBackground } = options;
    const cachedResponse = getHeader(response.headers, HTTP.HEADERS.X_CACHE_RESPONSE) === '1';
    if (cachedResponse) {
      logger.info(`[HTTP][RES][${response.config.method?.toUpperCase()}][CACHE]`, response.config.url, { response: response.data });
    } else {
      logger.info(`[HTTP][RES][${response.config.method?.toUpperCase()}][${response.status}]`, response.config.url, {
        clientRequestId: response.headers['x-client-request-id'],
        requestId: response.headers['x-request-id'],
        response: response.data,
      });
    }

    notifyOrgActivityFromResponse(response, options);

    // Deferred response mode: server returned 200 but body may contain an error
    // (status code was committed before the SF call completed)
    const isDeferredResponse = getHeader(response.headers, HTTP.HEADERS.X_DEFERRED_RESPONSE) === '1';
    if (isDeferredResponse) {
      logger.info(`[HTTP][RES][DEFERRED]`, response.config.url);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const deferredBody = response.data as any;
      if (deferredBody && deferredBody.error === true) {
        // Handle org connection errors that would normally come via X-SFDC-ORG-CONNECTION-ERROR header
        // Synthesize the header so errorMiddleware can read it in the same way as non-deferred responses
        if (deferredBody.orgConnectionError && org) {
          response.headers[HTTP.HEADERS.X_SFDC_ORG_CONNECTION_ERROR.toLowerCase()] = deferredBody.orgConnectionError;
          errorMiddleware.forEach((middleware) => middleware(response, org));
        }
        // Handle auth errors that would normally trigger logout via X-AUTH-LOGOUT header
        if (deferredBody.logout) {
          window.location.href = deferredBody.logoutUrl || '/auth/login';
          throw new Error(deferredBody.message || 'Session expired');
        }
        throw new Error(deferredBody.message || 'An unknown error has occurred');
      }
    }

    const body: ApiResponse<T> = response.data;
    if (org && !cachedResponse && body?.data && revalidateInBackground?.type === 'query') {
      body.data = (await completeQueryResults(body.data as unknown as QueryResults, async (nextRecordsUrl) => {
        const page = await handleRequest<QueryResults>(getQueryMoreRequest(nextRecordsUrl, revalidateInBackground.isTooling), { org });
        return page.data;
      })) as T;
    }
    const responseData = body ? body.data : undefined;

    // if response should be cached and response came from server, save
    if (useCache && responseData && !cachedResponse) {
      // promise results are ignored from critical path
      const cacheItem = await saveCacheItemHttp<T>(
        responseData,
        response.config,
        org,
        useQueryParamsInCacheKey,
        useBodyInCacheKey,
        body.lastModified,
      );
      if (cacheItem) {
        if (org && revalidateInBackground) {
          trackServedEntry(org, cacheItem, revalidateInBackground);
        }
        body.cache = {
          age: new Date().getTime(),
          exp: cacheItem.exp,
          key: cacheItem.key,
        };
      }
    }

    return response;
  };
}

/**
 * Handle error responses
 */
function responseErrorInterceptor(options: RequestOptions) {
  return (error: AxiosError | Error) => {
    // Re-throw non-Axios errors (e.g., deferred response errors thrown from responseInterceptor)
    if (!axios.isAxiosError(error)) {
      throw error instanceof Error ? error : new Error('An unknown error has occurred');
    }
    const { org } = options;
    logger.error('[HTTP][RESPONSE][ERROR]', error.name, error.message);
    let message = 'An unknown error has occurred';
    let additionalData: Record<string, unknown> | undefined;
    if (error.response) {
      const response = error.response as AxiosResponse<{ error: boolean; message: string; data?: unknown }>;
      logger.error(`[HTTP][RES][${response.config.method?.toUpperCase()}][${response.status}]`, response.config.url, {
        clientRequestId: response.headers['x-client-request-id'],
        requestId: response.headers['x-request-id'],
        response: response.data,
      });
      // Run middleware for error responses
      errorMiddleware.forEach((middleware) => middleware(response, org));
      notifyOrgActivityFromResponse(response, options);
      // An empty body must not inject a message here — it would mask the HTTP-status fallback below.
      const responseBody: { error: boolean; message: string } = response.data || { error: true, message: '' };
      // Include the HTTP status in the fallback so non-JSON error responses (e.g. Cloudflare 524 HTML pages)
      // and empty bodies surface a diagnosable message instead of the generic literal.
      message = responseBody?.message || `An unknown error has occurred (HTTP ${response.status})`;
      // The API puts a failure's structured context under `data`; forward it so call sites can branch
      // on it instead of matching on message text
      const errorData = (responseBody as { data?: unknown }).data;
      if (errorData && typeof errorData === 'object' && !Array.isArray(errorData)) {
        additionalData = errorData as Record<string, unknown>;
      }
      // take user to login page
      const shouldLogout =
        getHeader(response.headers, HTTP.HEADERS.X_LOGOUT) === '1' ||
        ((response.status === 401 || response.status === 403) && response.config.url?.endsWith('/api/heartbeat'));

      if (shouldLogout) {
        // LOG USER OUT
        const logoutUrl = getHeader(response.headers, HTTP.HEADERS.X_LOGOUT_URL) || '/auth/login';
        window.location.href = logoutUrl;
      }

      // Checked after shouldLogout so the heartbeat 403 keeps its existing behavior. A step-up
      // response never carries the logout header, so the two cannot both apply.
      const errorBody = response.data as Maybe<{ errorType?: string }>;
      if (response.status === 403 && errorBody?.errorType === STEP_UP_AUTH_REQUIRED_ERROR_TYPE) {
        throw new StepUpRequiredError(message);
      }
    } else if (error.code === AxiosError.ERR_CANCELED) {
      // Keep the capitalized form the error tracker's ignore list matches (axios's default is lowercase 'canceled')
      message = REQUEST_CANCELED_MESSAGE;
    } else {
      // No HTTP response at all (connection drop, offline, proxy kill). Surface the network-level detail
      // so these are distinguishable from genuinely unknown failures in the UI and in error tracking.
      message =
        error.code === AxiosError.ERR_NETWORK || error.message === 'Network Error'
          ? 'A network error occurred - check your connection and try again.'
          : error.message || message;
    }
    // Carries the status so callers can distinguish a rejection by the server from a request that
    // never completed — a plain `Error` in every other respect.
    throw new ApiRequestError(message, error.response?.status ?? null, additionalData);
  };
}

export function transformListMetadataResponse(items: ListMetadataResultRaw[]): ListMetadataResult[] {
  // metadata responses have variable return types because XML parsing is sketchy
  if (!Array.isArray(items)) {
    items = isEmpty(items) ? [] : [items];
  }
  return items.map((item) => ({
    ...item,
    createdDate: parseISO(item.createdDate),
    lastModifiedDate: parseISO(item.lastModifiedDate),
    // Some items, such as Settings do not include the property manageableState
    manageableState: item.manageableState || 'unmanaged',
  }));
}

export function transformRetrieveRequestResponse(item: RetrieveResultRaw): RetrieveResult {
  return {
    ...item,
    done: item.done === 'true',
    success: item.success === 'true',
    zipFile: isObject(item.zipFile) ? null : item.zipFile,
  };
}

export async function createMultipartFromFormData(formData: FormData): Promise<{ body: ArrayBuffer; boundary: string }> {
  const boundary = '----jetstreamBoundary' + Math.random().toString(16).slice(2);
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];

  const escapeName = (name: string) => {
    return name.replace(
      /[\r\n"]/g,
      (match) =>
        ({
          '\r': '%0D',
          '\n': '%0A',
          '"': '%22',
        })[match] || match,
    );
  };

  function pushString(str: string) {
    chunks.push(encoder.encode(str));
  }

  for (const [name, value] of formData.entries()) {
    pushString(`--${boundary}\r\n`);

    if (typeof value === 'string') {
      // Plain string field
      pushString(`Content-Disposition: form-data; name="${escapeName(name)}"\r\n\r\n`);
      pushString(value + '\r\n');
    } else {
      // File/Blob field - The only use-case we have for multipart with files + json is for Salesforce, and they have specific requirements
      // around the Content-Disposition and Content-Type headers. This logic is robust enough for our current needs.
      // Only the record metadata part goes without a filename, an attachment can also be a JSON file.
      const filename = name === 'collection' ? '' : ` filename="${escapeName(value.name || 'blob')}"`;
      const type = value.type || 'application/octet-stream';

      pushString(`Content-Disposition: form-data; name="${escapeName(name)}";${filename}\r\n`);
      pushString(`Content-Type: ${type}\r\n\r\n`);
      chunks.push(new Uint8Array(await value.arrayBuffer()));
      pushString('\r\n');
    }
  }

  // Closing boundary
  pushString(`--${boundary}--\r\n`);

  // Concatenate into buffer
  const size = chunks.reduce((s, c) => s + c.byteLength, 0);
  const byteArray = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    byteArray.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { body: byteArray.buffer, boundary };
}
