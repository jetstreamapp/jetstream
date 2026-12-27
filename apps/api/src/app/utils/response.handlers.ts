import { ENV, errorTracker, getLogger, prisma, toSafeRequestBodyError } from '@jetstream/api-config';
import { AuthError, createCSRFToken, getCookieConfig, ProviderNotAllowed, StepUpAuthRequiredError } from '@jetstream/auth/server';
import { isPrismaError, Prisma, SalesforceOrg, toTypedPrismaError } from '@jetstream/prisma';
import { ApiRequestError } from '@jetstream/salesforce-api';
import { ERROR_MESSAGES, HTTP } from '@jetstream/shared/constants';
import { ApiResponseMetadata, Maybe } from '@jetstream/types';
import { stringifySetCookie } from 'cookie';
import * as express from 'express';
import { MulterError } from 'multer';
import type { ServerResponse } from 'node:http';
import { Duplex, Readable } from 'stream';
import * as salesforceOrgsDb from '../db/salesforce-org.db';
import type { Response } from '../types/route.types';
import { clearDeferredTimers, writeDeferredResponse, type DeferredResponseState } from './deferred-response.middleware';
import {
  AuthenticationError,
  isDatabaseError,
  NotAllowedError,
  NotFoundError,
  ServiceUnavailableError,
  UserFacingError,
} from './error-handler';

export async function healthCheck(_: express.Request, res: express.Response) {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({
      error: false,
      uptime: process.uptime(),
      message: 'Healthy',
    });
  } catch (ex) {
    // The driver's message can name the database host, port and user, and this route is public
    getLogger().error({ err: ex }, '[HEALTHZ] Database health check failed');
    // 503, not 500: the app is running but a dependency is down, which is what health checks and uptime monitors expect
    res.status(503).json({
      error: true,
      success: false,
      message: 'Unhealthy',
    });
  }
}

/**
 * ProviderNotAllowed is the only auth error where the error type alone leaves the user stuck - the
 * sign in screen cannot name the methods their team permits without being told. Every other auth
 * error maps to static copy on the client.
 */
function getLoginMethodDetails(err: AuthError) {
  if (err instanceof ProviderNotAllowed && err.allowedMethods?.length) {
    return { attemptedMethod: err.attemptedMethod, allowedMethods: err.allowedMethods };
  }
  return undefined;
}

/** Keep a document out of browser and proxy caches; Pragma and Expires cover HTTP/1.0 caches */
export function setNoStoreHeaders(res: Pick<ServerResponse, 'setHeader'>) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

/**
 * Files in the landing build that carry page content rather than hashed assets: the HTML documents and the
 * page-props JSON Next.js fetches on client-side navigation (`/_next/data/<buildId>/<page>.json`)
 */
export function isLandingDocumentFile(filePath: string) {
  const normalizedPath = filePath.replaceAll('\\', '/');
  return normalizedPath.endsWith('.html') || (normalizedPath.includes('/_next/data/') && normalizedPath.endsWith('.json'));
}

export function setCsrfCookie(res: Response) {
  const { csrfToken, cookie: csrfCookie } = createCSRFToken({ secret: ENV.JETSTREAM_AUTH_SECRET });
  const cookieConfig = getCookieConfig(ENV.USE_SECURE_COOKIES);
  res.locals.cookies = res.locals.cookies || {};
  res.locals.cookies[cookieConfig.csrfToken.name] = {
    name: cookieConfig.csrfToken.name,
    value: csrfCookie,
    options: cookieConfig.csrfToken.options,
  };
  return csrfToken;
}

/**
 * Sets all cookies stored in res.locals to actual headers
 * This is centralized here to ensure all cookies are set and to avoid clearing and setting the same cookie
 */
export function setCookieHeaders(res: Response) {
  try {
    Object.values(res.locals?.cookies || {}).forEach(({ name, options, clear, value }) => {
      try {
        if (clear) {
          // Max-Age takes precedence over Expires, so the configured maxAge must be overridden or the browser keeps an empty cookie
          res.appendHeader('Set-Cookie', stringifySetCookie({ name, value: '', ...options, maxAge: 0, expires: new Date(0) }));
          return;
        }
        res.appendHeader('Set-Cookie', stringifySetCookie({ name, value, ...options }));
      } catch (ex) {
        getLogger().error({ err: ex }, 'Error setting cookie: %s', name);
      }
    });
  } catch (ex) {
    getLogger().error({ err: ex }, 'Error setting cookies');
  }
}

export function redirect(res: Response, url: string, status = 302) {
  setCookieHeaders(res);
  res.redirect(status, url);
}

export function sendHtml(res: Response, html: string, status = 200) {
  setCookieHeaders(res);
  res.status(status);
  res.send(html);
}

export function sendJson<ResponseType = unknown>(res: Response, content?: ResponseType, status = 200, metadata?: ApiResponseMetadata) {
  const deferred = res.locals._deferred;

  // Deferred response mode: write body to the existing chunked stream
  if (deferred?.active) {
    const elapsedMs = Date.now() - deferred.startTime;
    getLogger().info({ elapsedMs }, '[DEFERRED][BODY_READY] Controller produced response body, writing to deferred stream');
    writeDeferredResponse(res, { data: content || {}, ...metadata });
    return;
  }

  // Clear the deferred timer on fast responses to avoid holding req/res references for 45s
  if (deferred) {
    clearDeferredTimers(deferred);
  }

  if (res.headersSent) {
    getLogger().warn('Response headers already sent');
    try {
      errorTracker.warn('Response not handled by sendJson, headers already sent', new Error('headers already sent'), {
        context: `route#sendJson`,
        requestId: res.locals.requestId,
        status,
      });
    } catch (ex) {
      getLogger().error({ err: ex }, 'Error sending to error tracker');
    }
    return;
  }
  setCookieHeaders(res);
  res.status(status);
  return res.json({ data: content || {}, ...metadata });
}

/**
 * The client can disconnect while a route is still awaiting Salesforce. The response's `close` event has then
 * already fired, so a listener added afterwards never runs - check up front and cancel the source instead.
 *
 * @returns true if the client was already gone and the source was cancelled
 */
export function cancelIfClientDisconnected(res: express.Response, webStream: ReadableStream<Uint8Array>): boolean {
  if (!res.destroyed) {
    return false;
  }
  webStream.cancel('client disconnected').catch(() => undefined);
  return true;
}

/**
 * Stream a web ReadableStream (e.x. a Salesforce response body) to the client.
 *
 * A source failure before anything was sent becomes a normal error response. Once headers are sent the status
 * can no longer change, so the response is destroyed and the client sees a network error instead of a truncated
 * file that looks complete. If the client goes away first, the source is cancelled so the upstream request stops.
 */
export function pipeWebStreamToResponse(res: express.Response, webStream: ReadableStream<Uint8Array>, next: express.NextFunction) {
  if (cancelIfClientDisconnected(res, webStream)) {
    return;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const source = Readable.fromWeb(webStream as any);

  source.on('error', (err) => {
    if (!res.headersSent) {
      next(new UserFacingError(err));
      return;
    }
    getLogger().warn({ err }, 'Error streaming response after headers were sent');
    res.destroy(err);
  });

  res.on('close', () => {
    if (!res.writableFinished) {
      source.destroy();
    }
  });

  source.pipe(res);
}

/**
 * Given a CSV parse stream, stream as JSON to the client.
 * The parser is paused while the client is not keeping up, so unsent rows do not pile up in memory.
 */
export function streamParsedCsvAsJson(res: express.Response, csvParseStream: Duplex) {
  let isFirstChunk = true;
  const _logger = getLogger();

  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  csvParseStream.on('data', (data) => {
    data = JSON.stringify(data);
    if (isFirstChunk) {
      isFirstChunk = false;
      data = `{"data":[${data}`;
    } else {
      data = `,${data}`;
    }
    if (!res.write(data)) {
      csvParseStream.pause();
    }
  });

  res.on('drain', () => csvParseStream.resume());

  // Not `finish`, which fires once the CSV is fully written to the parser while rows can still be waiting to be read
  csvParseStream.on('end', () => {
    res.write(isFirstChunk ? '{"data":[]}' : ']}');
    res.end();
    _logger.debug('Finished streaming CSV');
  });

  csvParseStream.on('error', (err) => {
    _logger.warn({ err }, 'Error streaming CSV.');
    if (!res.headersSent) {
      res.status(400).json({ error: true, success: false, message: 'Error streaming CSV' });
    } else {
      // Ending here would send truncated JSON with a 200 - destroying it makes the client see a network error
      res.destroy(err);
    }
  });
}

/**
 * Cloudflare replaces the body of an origin 502 or 504 with its own branded error page, so a JSON error sent with
 * either status never reaches the client and the user only sees a generic "unknown error". 503 is passed through
 * untouched and is still a retryable upstream failure, so both are sent as 503 instead.
 */
export function getEdgeSafeErrorStatus(statusCode: number): number {
  return statusCode === 502 || statusCode === 504 ? 503 : statusCode;
}

/** Whether a Salesforce error came from the target org of a request that uses two orgs (e.g. retrieve then deploy) */
function isErrorFromTargetOrg(err: unknown, res: express.Response): boolean {
  const apiRequestError = err instanceof UserFacingError ? err.apiRequestError : err;
  if (!(apiRequestError instanceof ApiRequestError) || !apiRequestError.credentialRecordId) {
    return false;
  }
  const { org, targetOrg } = (res.locals ?? {}) as { org?: SalesforceOrg; targetOrg?: SalesforceOrg };
  const { credentialRecordId } = apiRequestError;
  return !!targetOrg && String(targetOrg.id) === credentialRecordId && String(org?.id) !== credentialRecordId;
}

/** Errors whose message is written for the user, or that carry Salesforce's own explanation of what went wrong */
const CLIENT_SAFE_ERROR_CLASSES = [
  ApiRequestError,
  AuthenticationError,
  AuthError,
  MulterError,
  NotAllowedError,
  NotFoundError,
  ServiceUnavailableError,
  StepUpAuthRequiredError,
  UserFacingError,
];

/**
 * The message to send to the client. Anything not known to be written for the user gets a generic message with the
 * request id, which leads to the full error in the server log.
 */
function getClientSafeErrorMessage(
  err: unknown,
  { requestId, isKnownConnectionError }: { requestId?: string; isKnownConnectionError: boolean },
): string {
  const originalError = err instanceof UserFacingError ? err.internalError : err;
  if (isPrismaError(originalError)) {
    return getPrismaErrorMessage(originalError);
  }
  const isInternalError = err instanceof UserFacingError ? !!err.internalError : isDatabaseError(err);
  if (!isInternalError && err instanceof Error) {
    // http-errors also marks a wrapped file system error as `expose`, but those are not written for the user
    const { expose, syscall } = err as { expose?: unknown; syscall?: unknown };
    const isExposedHttpError = expose === true && !syscall;
    if (isKnownConnectionError || isExposedHttpError || CLIENT_SAFE_ERROR_CLASSES.some((errorClass) => err instanceof errorClass)) {
      return err.message;
    }
  }
  return requestId
    ? `An unexpected error has occurred. Please try again or contact support with this request id: ${requestId}`
    : 'An unexpected error has occurred. Please try again or contact support.';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars
export async function uncaughtErrorHandler(err: any, req: express.Request, res: express.Response, next: express.NextFunction) {
  // Normalize request body errors first, everything below logs, reports or returns this error
  err = toSafeRequestBodyError(err);
  try {
    // Only set cookies if headers haven't been committed yet (e.g., not in deferred mode)
    if (!res.headersSent) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      setCookieHeaders(res as any);
    }
    // Logger is not added to the response object in all cases depending on where error is encountered
    const responseLogger = getLogger();

    // Written to the request's log line by the `res` serializer in api-logger. Error responses are otherwise not
    // logged because their messages can contain customer data, but the code is a fixed Salesforce value.
    if (err instanceof UserFacingError && err.apiRequestError?.errorCode) {
      res.locals.sfdcErrorCode = err.apiRequestError.errorCode;
    }

    // Known Salesforce connection/auth errors mean the org's stored credentials are dead (or the org is
    // unreachable) and the user must reconnect. The callout adapter surfaces these as specific error
    // messages, which we match to (1) mark the org invalid + signal the client and (2) normalize the
    // response status below. Detection is message-based (independent of `res.locals.org`) so the status is
    // normalized even when the error can't be attributed to a specific org.
    const sfdcErrorMessage = typeof err?.message === 'string' ? err.message : '';
    const isSfdcConnectionError =
      sfdcErrorMessage === ERROR_MESSAGES.SFDC_EXPIRED_TOKEN ||
      sfdcErrorMessage === ERROR_MESSAGES.SFDC_EXPIRED_SESSION ||
      sfdcErrorMessage === ERROR_MESSAGES.SFDC_EXPIRED_TOKEN_VALIDITY ||
      sfdcErrorMessage === ERROR_MESSAGES.SFDC_INVALID_SESSION_ID ||
      ERROR_MESSAGES.SFDC_ORG_DOES_NOT_EXIST.test(sfdcErrorMessage);
    const isSfdcRestApiNotEnabled = ERROR_MESSAGES.SFDC_REST_API_NOT_ENABLED.test(sfdcErrorMessage);
    // Salesforce reports the same auth failure with different HTTP statuses depending on the API (REST is
    // 401, but a SOAP INVALID_SESSION_ID is HTTP 500). We pass Salesforce's upstream status through by
    // default, so without this an auth failure surfaces as a 500 — mislabeling it as a server error and
    // tripping 5xx alerting. Pin known connection errors to a deterministic 4xx instead.
    const sfdcConnectionErrorStatus = isSfdcConnectionError ? 401 : isSfdcRestApiNotEnabled ? 403 : undefined;

    const connectionErrorMessage = isSfdcConnectionError
      ? ERROR_MESSAGES.SFDC_EXPIRED_TOKEN
      : isSfdcRestApiNotEnabled
        ? ERROR_MESSAGES.SFDC_REST_API_NOT_ENABLED_MSG
        : undefined;
    const isTargetOrgError = isErrorFromTargetOrg(err, res);
    const clientMessage = getClientSafeErrorMessage(err, {
      requestId: res.locals?.requestId,
      isKnownConnectionError: !!connectionErrorMessage,
    });

    // If org had a connection error, ensure that the database is updated
    // This runs before the headersSent/deferred checks so the DB side effect always happens
    const failedOrg = (isTargetOrgError ? res.locals?.targetOrg : res.locals?.org) as SalesforceOrg | undefined;
    if (connectionErrorMessage && failedOrg) {
      try {
        // The client applies this header to the source org, so it is left off when the target org is the one that failed
        if (!res.headersSent && !isTargetOrgError) {
          res.set(HTTP.HEADERS.X_SFDC_ORG_CONNECTION_ERROR, connectionErrorMessage);
        }
        await salesforceOrgsDb.updateOrg_UNSAFE(failedOrg, { connectionError: connectionErrorMessage });
      } catch (ex) {
        responseLogger.warn({ err: ex }, '[RESPONSE][ERROR UPDATING INVALID ORG]');
      }
    }

    // Deferred response mode: write error body to the existing chunked stream
    // Headers are already committed (200), so error details must go in the body
    const deferred = (res.locals as { _deferred?: DeferredResponseState })?._deferred;
    if (deferred?.active) {
      const elapsedMs = Date.now() - deferred.startTime;
      responseLogger.error(
        {
          method: req.method,
          url: req.originalUrl,
          elapsedMs,
          errorMessage: err?.message,
          err: err instanceof UserFacingError ? (err.internalError ?? err) : err,
        },
        '[DEFERRED][ERROR_BODY_READY] Error produced, writing to deferred stream',
      );

      // Build deferred error body with fields that would normally be sent as headers
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const deferredErrorBody: Record<string, any> = {
        error: true,
        success: false,
        message: clientMessage || 'An unknown error has occurred',
        data:
          err instanceof UserFacingError || err instanceof AuthenticationError || err instanceof NotFoundError
            ? err.additionalData
            : undefined,
      };

      // Include org connection error info that would normally be sent via X-SFDC-ORG-CONNECTION-ERROR header
      if (connectionErrorMessage && !isTargetOrgError) {
        deferredErrorBody.orgConnectionError = connectionErrorMessage;
      }

      // Step-up prompts must NOT set logout - checked first so the branches below cannot claim it.
      if (err instanceof StepUpAuthRequiredError) {
        deferredErrorBody.errorType = err.errorType;
      } else if (err instanceof AuthenticationError && !err.skipLogout) {
        deferredErrorBody.logout = true;
        let logoutUrl = `${ENV.JETSTREAM_SERVER_URL}/auth/login`;
        if (req.session?.pendingVerification && req.session.pendingVerification.some(({ exp }) => exp > Date.now())) {
          logoutUrl = `${ENV.JETSTREAM_SERVER_URL}/auth/verify?type=${req.session.pendingVerification[0].type}`;
        }
        deferredErrorBody.logoutUrl = logoutUrl;
      } else if (err instanceof AuthError) {
        deferredErrorBody.errorType = err.type;
        deferredErrorBody.logout = true;
        deferredErrorBody.logoutUrl = `${ENV.JETSTREAM_SERVER_URL}/auth/login/?${new URLSearchParams({ error: err.type }).toString()}`;
      }

      writeDeferredResponse(res, deferredErrorBody);
      return;
    }

    // Clear the deferred timer on fast responses to avoid holding req/res references for 45s
    if (deferred) {
      clearDeferredTimers(deferred);
    }

    if (res.headersSent) {
      responseLogger.warn('Response headers already sent');
      try {
        errorTracker.warn('Error not handled by error handler, headers already sent', req, err, {
          context: `route#errorHandler`,
          url: req.url,
          params: req.params,
          query: req.query,
          userId: req.session.user?.id,
          requestId: res.locals.requestId,
        });
      } catch (ex) {
        responseLogger.error({ err: ex }, 'Error sending to error tracker');
      }
      return;
    }

    const isJson = (req.get(HTTP.HEADERS.ACCEPT) || '').includes(HTTP.CONTENT_TYPE.JSON);

    let status = err.status as Maybe<number>;
    if (typeof err?.status === 'number') {
      res.status(err.status);
    }

    if (err instanceof StepUpAuthRequiredError) {
      // Must be handled BEFORE the AuthError branch below, and must never set X-AUTH-LOGOUT or
      // redirect: the whole point is to prompt for re-authentication, not to end the session.
      responseLogger.debug({ err }, '[RESPONSE][STEP_UP_REQUIRED]');
      res.status(err.status);
      return res.json({
        error: true,
        success: false,
        errorType: err.errorType,
        message: err.message,
      });
    } else if (err instanceof AuthError) {
      res.status(status || 400);
      // These errors are emitted during the authentication process
      responseLogger.warn({ err, type: err.type }, '[RESPONSE][AUTH_ERROR]');
      const loginMethodDetails = getLoginMethodDetails(err);
      if (isJson) {
        return res.json({
          error: true,
          success: false,
          errorType: err.type,
          // The app's HTTP client surfaces the top-level message; `data` is the shape the sign in
          // screens read. Without this, an auth error on an in-app route (e.g. a rejected email
          // change) reaches the user as a generic "unknown error".
          message: err.message,
          data: {
            error: true,
            success: false,
            errorType: err.type,
            message: err.message,
            ...loginMethodDetails,
          },
        });
      }
      const params = new URLSearchParams({ error: err.type });
      if (loginMethodDetails) {
        params.set('allowedMethods', loginMethodDetails.allowedMethods.join(','));
        if (loginMethodDetails.attemptedMethod) {
          params.set('attemptedMethod', loginMethodDetails.attemptedMethod);
        }
      }
      return res.redirect(`${ENV.JETSTREAM_SERVER_URL}/auth/login/?${params.toString()}`);
    } else if (err instanceof UserFacingError) {
      // Prefer the normalized connection-error status over Salesforce's upstream status (which can be a
      // 5xx, e.g. SOAP INVALID_SESSION_ID) so an auth failure is reported as a 4xx; otherwise fall back to
      // the 3rd-party request status when available.
      const statusCode = getEdgeSafeErrorStatus(sfdcConnectionErrorStatus ?? (err.apiRequestError?.status || status || 400));
      res.status(statusCode);
      if (statusCode >= 500 || err.internalError) {
        // The original error also has the details that wrapping drops, such as its `cause` and `code`
        responseLogger.warn(
          { err: err.internalError ?? err, res: { statusCode }, sfdcStatusCode: err.apiRequestError?.status },
          '[RESPONSE][ERROR]',
        );
      } else {
        responseLogger.debug({ err, res: { statusCode } }, '[RESPONSE][ERROR]');
      }
      return res.json({
        error: true,
        success: false,
        message: clientMessage,
        data: err.additionalData,
      });
    } else if (isPrismaError(err)) {
      // P2034 is a Serializable-transaction write conflict (a fail-safe outcome, e.g. two admins
      // mutating team membership at once). Surface it as 409 Conflict so the client can retry,
      // rather than a generic 400/500.
      const isWriteConflict = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2034';
      const statusCode = isWriteConflict ? 409 : status || 400;
      responseLogger.warn({ err, res: { statusCode } }, '[RESPONSE][ERROR][DATABASE]');
      res.status(statusCode);
      return res.json({
        error: true,
        success: false,
        message: clientMessage,
      });
    } else if (err instanceof AuthenticationError) {
      // This error is emitted when a user attempts to make a request that requires authentication, but the user is not logged in
      responseLogger.warn({ err, res: { statusCode: 401 } }, '[RESPONSE][ERROR]');
      res.status(status || 401);
      if (!err.skipLogout) {
        res.set(HTTP.HEADERS.X_LOGOUT, '1');
        let redirectUrl = `${ENV.JETSTREAM_SERVER_URL}/auth/login`;
        if (req.session?.pendingVerification && req.session.pendingVerification.some(({ exp }) => exp > Date.now())) {
          redirectUrl = `${ENV.JETSTREAM_SERVER_URL}/auth/verify?type=${req.session.pendingVerification[0].type}`;
        }
        res.set(HTTP.HEADERS.X_LOGOUT_URL, redirectUrl);
      }
      if (isJson) {
        return res.json({
          error: true,
          success: false,
          message: err.message,
          data: err.additionalData,
        });
      } else {
        const params = new URLSearchParams({
          error: `Your session is invalid or expired, please login again. Error code: ${err.message}`,
        }).toString();
        return res.redirect(`/?${params}`); // TODO: can we show an error message to the user on this page or redirect to alternate page?
      }
    } else if (err instanceof NotFoundError) {
      responseLogger.debug({ err, res: { statusCode: 404 } }, '[RESPONSE][ERROR]');
      res.status(status || 404);
      if (isJson) {
        return res.json({
          error: true,
          success: false,
          message: err.message,
          data: err.additionalData,
        });
      }
      // Serve the landing 404 page inline with a real 404 status so the URL stays
      // visible in the access log (previously a 302 → /404/ redirect masked it).
      const notFoundHtml = req.app.locals.notFoundHtml as string | null | undefined;
      res.setHeader('Cache-Control', 'no-store');
      if (notFoundHtml) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(notFoundHtml);
      }
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.send('404');
    }

    // A known Salesforce connection/auth error that reached the generic handler (i.e. was not wrapped in a
    // typed error class) still normalizes to 4xx instead of defaulting to 500.
    if (sfdcConnectionErrorStatus) {
      status = sfdcConnectionErrorStatus;
    } else if (!status || status < 100 || status > 599) {
      status = 500;
    }
    status = getEdgeSafeErrorStatus(status);
    res.status(status);
    responseLogger.error({ err, res: { statusCode: status } }, '[RESPONSE][ERROR]');
    // Return JSON error response for all other scenarios
    return res.json({
      error: true,
      success: false,
      message: clientMessage,
    });
  } catch (ex) {
    try {
      errorTracker.warn('Exception in error handler', req, ex, {
        context: `route#errorHandler`,
        originalError: err,
        url: req.url,
        params: req.params,
        query: req.query,
        userId: req.session.user?.id,
        requestId: res.locals.requestId,
      });
    } catch (trackerEx) {
      getLogger().error({ err: trackerEx }, 'Error sending to error tracker');
    }
    getLogger().error({ err: ex }, 'Error in uncaughtErrorHandler');
    res.status(500).json({ error: true, success: false, message: 'Internal Server Error' });
  }
}

function getPrismaErrorMessage(
  error: Prisma.PrismaClientKnownRequestError | Prisma.PrismaClientUnknownRequestError | Prisma.PrismaClientValidationError,
) {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const prismaError = toTypedPrismaError(error);
    getLogger().warn({ error: error.message, code: error.code }, '[DB][PRISMA][WARN]');
    if (prismaError.code === 'P2002') {
      return `A record with the same unique field already exists.`;
    } else if (prismaError.code === 'P2022') {
      return `The requested record is ambiguous.`;
    } else if (prismaError.code === 'P2025') {
      return `The requested record does not exist.`;
    } else if (prismaError.code === 'P2034') {
      return `This operation conflicted with a concurrent change. Please try again.`;
    }
  }
  return `An error occurred while processing your request.`;
}
