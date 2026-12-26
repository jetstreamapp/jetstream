import { toSafeDatabaseError } from '@jetstream/prisma';
import { HTTP } from '@jetstream/shared/constants';
import type express from 'express';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import pinoHttp, { type HttpLogger } from 'pino-http';
import { ENV } from './env-config';
import { getHttpLogLevel } from './logging-policy';
import { toSafeRequestBodyError } from './request-body-errors';
import { hashSessionId } from './session-id-hash';

const isLocalDevelopment = ENV.ENVIRONMENT === 'development' && !ENV.IS_LOCAL_DOCKER;

// The team invitation token is a bearer credential carried as a path segment
// (`/api/teams/:teamId/invitations/:token/verify|accept`). A segment after `/invitations/` that is followed by a
// further segment is always that token - the id routes (`/invitations/:id`) end at the id and are left readable.
const INVITATION_TOKEN_PATH_REGEX = /(\/invitations\/)[^/?#]+(?=\/)/gi;
export const REDACTED_PATH_SEGMENT = '[REDACTED]';

/**
 * Redact secrets carried in a URL's path (query-string secrets are handled by `sanitizeUrl`). Returns the input
 * unchanged when there is nothing to redact. Works on a path, a full URL or any string that embeds one.
 */
export function redactUrlPathSecrets(url: string): string {
  return url.replace(INVITATION_TOKEN_PATH_REGEX, `$1${REDACTED_PATH_SEGMENT}`);
}

const LOGGED_URL_FIELDS = ['url', 'path', 'originalUrl'] as const;

/**
 * Safety net for every log line: ad-hoc `logger.warn({ path: req.path })` style calls (CSRF, rate limit, team
 * role and error handlers) log request paths without going through the request serializer.
 */
export function redactLoggedUrlFields(logObject: Record<string, unknown>): Record<string, unknown> {
  let redactedLogObject = logObject;
  for (const field of LOGGED_URL_FIELDS) {
    const value = logObject[field];
    if (typeof value !== 'string') {
      continue;
    }
    const redactedValue = redactUrlPathSecrets(value);
    if (redactedValue !== value) {
      // copy on first change so the caller's object is never mutated
      redactedLogObject = redactedLogObject === logObject ? { ...logObject } : redactedLogObject;
      redactedLogObject[field] = redactedValue;
    }
  }
  return redactedLogObject;
}

// Secret keys are listed twice on purpose: a bare path (`token`) censors a top-level field, while
// `*.token` censors the same key one level deep (fast-redact wildcards match a single level only).
// `sessionId` is the raw session store key; log `sessionIdHash` (see hashSessionId) to correlate instead.
export const LOGGER_REDACT_PATHS = [
  'req.headers.cookie',
  'req.headers.authorization',
  'res.headers["set-cookie"]',
  'token',
  'accessToken',
  'refreshToken',
  'password',
  'sessionId',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.password',
  '*.sessionId',
];

/** The standard error serializer, with request body errors normalized and row values removed from database errors */
function serializeError(error: Error) {
  return pino.stdSerializers.err(toSafeDatabaseError(toSafeRequestBodyError(error)) as Error);
}

export const logger = pino({
  level: ENV.LOG_LEVEL,
  serializers: { err: serializeError },
  formatters: { log: redactLoggedUrlFields },
  redact: LOGGER_REDACT_PATHS,
  transport: isLocalDevelopment
    ? {
        targets: [
          ...(ENV.PRETTY_LOGS
            ? [
                {
                  target: 'pino-pretty',
                },
              ]
            : [
                {
                  target: 'pino/file',
                  options: {
                    destination: 1,
                  },
                },
              ]),
          {
            target: 'pino/file',
            options: {
              destination: 'logs/server.log',
              mkdir: true,
            },
          },
        ],
      }
    : undefined,
});

// Anchored to the end with no leading wildcard: the previous `.*\.(…)$` form made V8 retry the
// greedy prefix from every offset of an attacker-sized URL (quadratic, ~120ms for a 16KB request
// line), and this test runs on every request before any auth or rate limiting.
const STATIC_FILE_EXTENSION_REGEX = /\.(js|map|css|png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|eot|otf|json|xml|txt)$/;

/** Static-asset requests are not worth a log line. Matched on the path only, so a query string never hides the extension. */
export function isStaticFileRequest(url?: string): boolean {
  if (!url) {
    return false;
  }
  const queryIndex = url.indexOf('?');
  return STATIC_FILE_EXTENSION_REGEX.test(queryIndex === -1 ? url : url.slice(0, queryIndex));
}

/**
 * Strip the query string from a referer before logging. The path (e.g. `/oauth-link/`) keeps its
 * debugging value, while the query can carry encoded payloads with customer PII (name, email,
 * Salesforce org/instance URLs). Browsers never send the fragment in `referer`, so cutting at the
 * first `?` leaves exactly origin + path. Cheaper than `new URL()` and cannot throw.
 */
export function sanitizeReferer(referer?: string): string | undefined {
  if (!referer) {
    return referer;
  }
  const queryIndex = referer.indexOf('?');
  return redactUrlPathSecrets(queryIndex === -1 ? referer : referer.slice(0, queryIndex));
}

/**
 * Query-string parameters whose VALUES are redacted from a logged `req.url`. These carry OAuth
 * credentials (`code` is a single-use authorization code), CSRF/session state, or PII payloads
 * (`data` on the oauth-link flow). Unlike the referer we keep the rest of the URL — path and
 * non-sensitive params stay intact for debugging.
 */
const REDACTED_URL_PARAMS = ['code', 'state', 'token', 'data', 'access_token', 'refresh_token', 'id_token', 'client_secret'];

/** Parameters that hold a URL of their own, whose query string can carry the same secrets (team invitation links do) */
const NESTED_URL_PARAMS = ['redirectUrl', 'returnUrl'];

/**
 * Redact known-sensitive query parameter values and secret path segments (see `redactUrlPathSecrets`)
 * from a URL while preserving the rest of the path and any other params. Returns the input byte-for-byte
 * when there is nothing to redact, so untouched URLs are never re-encoded; only mutated URLs are re-serialized.
 */
export function sanitizeUrl(rawUrl?: string): string | undefined {
  // One level of nesting only: this runs on every request before any rate limiting, so the work must not grow with
  // how deeply a caller nests URLs
  return rawUrl ? redactUrlSecrets(rawUrl, NESTED_URL_PARAMS) : rawUrl;
}

function redactUrlSecrets(rawUrl: string, nestedUrlParams: readonly string[]): string {
  const url = redactUrlPathSecrets(rawUrl);
  const queryIndex = url.indexOf('?');
  if (queryIndex === -1) {
    return url;
  }
  const params = new URLSearchParams(url.slice(queryIndex + 1));
  let mutated = false;
  for (const param of REDACTED_URL_PARAMS) {
    if (params.has(param)) {
      params.set(param, 'REDACTED');
      mutated = true;
    }
  }
  for (const param of nestedUrlParams) {
    const nestedUrls = params.getAll(param);
    const redactedUrls = nestedUrls.map((nestedUrl) => redactUrlSecrets(nestedUrl, []));
    if (redactedUrls.some((redactedUrl, i) => redactedUrl !== nestedUrls[i])) {
      params.delete(param);
      redactedUrls.forEach((redactedUrl) => params.append(param, redactedUrl));
      mutated = true;
    }
  }
  return mutated ? `${url.slice(0, queryIndex)}?${params.toString()}` : url;
}

/**
 * Defensive upper bound on the oauth-link `data` payload we'll `JSON.parse`. URL length is already
 * bounded upstream (proxy/Express limits) and legit payloads are a few hundred bytes, so this only
 * guards against an oversized value ever turning the request-logger parse into a CPU/memory hotspot.
 */
const MAX_ORG_DATA_LENGTH = 10_000;

/**
 * Pull the Salesforce org unique id out of the oauth-link `data` payload so it survives as a
 * structured `orgUniqueId` log field after `sanitizeUrl` redacts the raw `data` param (the source is
 * the only place that payload still exists). Scoped to the oauth-link path so every other request
 * skips the JSON parse. Never throws — returns undefined on any absent/malformed payload.
 */
export function extractOrgUniqueId(url?: string): string | undefined {
  if (!url || !url.includes('/oauth-link/')) {
    return undefined;
  }
  const queryIndex = url.indexOf('?');
  if (queryIndex === -1) {
    return undefined;
  }
  const data = new URLSearchParams(url.slice(queryIndex + 1)).get('data');
  if (!data || data.length > MAX_ORG_DATA_LENGTH) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(data);
    return typeof parsed?.uniqueId === 'string' ? parsed.uniqueId : undefined;
  } catch {
    return undefined;
  }
}

// Explicit annotation required: the inferred type references express/qs internals that cannot be
// named in the emitted declaration file (TS2883).
export const httpLogger: HttpLogger<express.Request, express.Response> = pinoHttp<express.Request, express.Response>({
  logger,
  genReqId: (_, res) => res.locals.requestId || randomUUID(),
  customLogLevel: getHttpLogLevel,
  autoLogging: {
    // ignore static files based on file extension
    ignore: (req) => isStaticFileRequest(req.url) || req.url === '/healthz' || req.url === '/api/heartbeat',
  },
  customSuccessMessage(req, res) {
    if (res.statusCode === 404) {
      // 404s log the full URL (incl. query) rather than `req.path`, so sanitize it here too
      return `[404] [${req.method}] ${sanitizeUrl(req.url)}`;
    }
    return `${req.method} ${redactUrlPathSecrets(req.path)}`;
  },
  serializers: {
    // pino-http passes the output of the standard serializer, which keeps the original error on `raw`
    err: (serializedError) => serializeError(serializedError?.raw ?? serializedError),
    req: pino.stdSerializers.wrapRequestSerializer((req) => {
      try {
        return {
          id: req.raw.id,
          method: req.raw.method,
          url: sanitizeUrl(req.raw.url),
          orgUniqueId: extractOrgUniqueId(req.raw.url),
          headers: {
            host: req.raw.headers.host,
            'user-agent': req.raw.headers['user-agent'],
            referer: sanitizeReferer(req.raw.headers.referer),
            'cf-ray': req.raw.headers['cf-ray'],
            'rndr-id': req.raw.headers['rndr-id'],
            'x-sfdc-id': req.raw.headers[HTTP.HEADERS.X_SFDC_ID.toLowerCase()],
            'x-client-request-id': req.raw.headers[HTTP.HEADERS.X_CLIENT_REQUEST_ID.toLowerCase()],
            'x-retry': req.raw.headers[HTTP.HEADERS.X_RETRY.toLowerCase()],
            'x-ext-id': req.raw.headers[HTTP.HEADERS.X_EXT_DEVICE_ID.toLowerCase()],
            'x-app-version': req.raw.headers[HTTP.HEADERS.X_APP_VERSION.toLowerCase()],
            'x-source': req.raw.headers[HTTP.HEADERS.X_SOURCE.toLowerCase()],
            'x-client-platform': req.raw.headers[HTTP.HEADERS.X_CLIENT_PLATFORM.toLowerCase()],
            'x-client-os-version': req.raw.headers[HTTP.HEADERS.X_CLIENT_OS_VERSION.toLowerCase()],
            'x-client-arch': req.raw.headers[HTTP.HEADERS.X_CLIENT_ARCH.toLowerCase()],
            'x-client-runtime': req.raw.headers[HTTP.HEADERS.X_CLIENT_RUNTIME.toLowerCase()],
            'x-client-install': req.raw.headers[HTTP.HEADERS.X_CLIENT_INSTALL.toLowerCase()],
            ip: req.raw.headers['cf-connecting-ip'] || req.raw.headers['x-forwarded-for'] || req.raw.socket.remoteAddress,
            country: req.headers['cf-ipcountry'],
          },
        };
      } catch {
        // A serializer that throws escapes as a 500 (see res serializer note below). None of the
        // current helpers throw, but this keeps a future field from crashing request logging:
        // degrade to the essentials (still redacting the url, which can't throw) and flag for alerting.
        return { id: req.raw?.id, method: req.raw?.method, url: sanitizeUrl(req.raw?.url), serializerError: true };
      }
    }),
    res: pino.stdSerializers.wrapResponseSerializer((res) => {
      // `wrapResponseSerializer` wraps to `{ statusCode, headers, raw }` where `raw` is the
      // original value. For live Express responses `raw.headers` exists; for plain objects
      // logged explicitly (e.g. `{ res: { statusCode: 401 } }` from uncaughtErrorHandler)
      // it doesn't — without this guard, reading `raw.headers[...]` throws during logging
      // and escapes into the outer error handler as a 500.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawHeaders: Record<string, string> | undefined = (res.raw as any)?.headers;
      return {
        statusCode: res.raw?.statusCode ?? res.statusCode,
        headers: rawHeaders
          ? {
              'content-type': rawHeaders['content-type'],
              'content-length': rawHeaders['content-length'],
            }
          : undefined,
        // Set by the API error handler when Salesforce rejected the request (omitted from the log line otherwise).
        // pino-http wraps this serializer a second time, so for request log lines `raw` is pino's wrapped response
        // and the Express response (with `locals`) is one level further down.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        sfdcErrorCode: ((res.raw as any)?.raw?.locals ?? (res.raw as any)?.locals)?.sfdcErrorCode as string | undefined,
      };
    }),
  },
  customProps(req) {
    return {
      userId: (req as any).session?.user?.id,
      sessionIdHash: hashSessionId((req as any).session?.id),
    };
  },
});
