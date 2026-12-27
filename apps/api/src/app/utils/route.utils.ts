import { ENV, errorTracker, getLogger } from '@jetstream/api-config';
import { getApiAddressFromReq } from '@jetstream/auth/server';
import { AuthenticatedUser, CookieOptions, UserProfileSession } from '@jetstream/auth/types';
import { ApiConnection } from '@jetstream/salesforce-api';
import { HTTP } from '@jetstream/shared/constants';
import { Maybe } from '@jetstream/types';
import { NextFunction } from 'express';
import { ipKeyGenerator, type ValueDeterminingMiddleware } from 'express-rate-limit';
import { z } from 'zod';
import { findByUniqueId_UNSAFE } from '../db/salesforce-org.db';
import { Request, Response } from '../types/route.types';
import { isKnownError, UserFacingError } from './error-handler';

const DEV_CI_MAX_REQUESTS = 10000;

/**
 * Scan mode (TEST_ENABLE_SCANNER_ROUTES=true) exposes the scanner routes and relaxes rate limits the same way dev/CI
 * already does. The X_DEV_NO_RATE_LIMIT_BYPASS header still opts out, so tests can verify rate-limit behavior even
 * in scan mode.
 *
 * It may run outside real production only: a flag left on there must not quietly lift every login and OTP limiter.
 * Staging behaves like prod (ENVIRONMENT='production') but is distinguished by STAGE='staging', so it is allowed;
 * real production has both set to 'production'.
 */
export function isScannerModeEnabled(): boolean {
  const isNonProduction = ENV.ENVIRONMENT !== 'production' || ENV.STAGE !== 'production';
  return isNonProduction && String(process.env.TEST_ENABLE_SCANNER_ROUTES || '').toLowerCase() === 'true';
}

export function rateLimitGetMaxRequests(maxRequests: number): ValueDeterminingMiddleware<number> {
  return (req) => {
    const isDevOrCi = ENV.ENVIRONMENT === 'development' || ENV.CI;
    const scannerModeEnabled = isScannerModeEnabled();
    const noDevBypass = req.header(HTTP.HEADERS.X_DEV_NO_RATE_LIMIT_BYPASS) === '1';
    // Higher limits in development / scanner mode unless header opts out (used in tests to verify rate limiting)
    if ((isDevOrCi || scannerModeEnabled) && !noDevBypass) {
      return DEV_CI_MAX_REQUESTS;
    }
    return maxRequests;
  };
}

export function rateLimitGetKeyGenerator(): ValueDeterminingMiddleware<string> {
  return (req) => {
    const isDevOrCi = ENV.ENVIRONMENT === 'development' || ENV.CI;
    const rateLimitKey = req.header(HTTP.HEADERS.X_DEV_RATE_LIMIT_KEY);
    if (isDevOrCi && rateLimitKey) {
      return rateLimitKey;
    }
    return ipKeyGenerator(req.ip || 'unknown');
  };
}

export type RouteValidator = Parameters<typeof createRoute>[0];

export type ControllerFunction<TParamsSchema extends z.ZodTypeAny, TBodySchema extends z.ZodTypeAny, TQuerySchema extends z.ZodTypeAny> = (
  data: {
    params: z.infer<TParamsSchema>;
    body: z.infer<TBodySchema>;
    query: z.infer<TQuerySchema>;
    setCookie: (name: string, value: string, options: CookieOptions) => void;
    clearCookie: (name: string, options: CookieOptions) => void;
    jetstreamConn: ApiConnection;
    targetJetstreamConn: ApiConnection;
    user: UserProfileSession;
    teamMembership?: Maybe<AuthenticatedUser['teamMembership']>;
    requestId: string;
    org: NonNullable<Awaited<ReturnType<typeof findByUniqueId_UNSAFE>>>;
    targetOrg: NonNullable<Awaited<ReturnType<typeof findByUniqueId_UNSAFE>>>;
  },
  req: Request<unknown, unknown, unknown>,
  res: Response,
  next: NextFunction,
) => Promise<void> | void;

/**
 * Refusals the product hands out routinely, such as a team with no free seat. They are ordinary 400
 * responses, and reporting them to the bug tracker would bury real failures under expected ones.
 */
function isExpectedRejection(ex: unknown): boolean {
  return ex instanceof Error && ex.name === 'SeatLimitError';
}

/**
 * Route params named `token` are bearer credentials (e.g. team invitation links), so keep them out of the error tracker
 * payload, both in `params` and where they appear inside the url path.
 */
function getRedactedRouteContext(req: Pick<Request<unknown, unknown, unknown>, 'url' | 'params'>) {
  const params: Record<string, unknown> = { ...(req.params as Record<string, unknown>) };
  let url = req.url;
  const { token } = params;
  if (typeof token === 'string' && token) {
    params.token = '[REDACTED]';
    url = url.split(encodeURIComponent(token)).join('[REDACTED]').split(token).join('[REDACTED]');
  }
  return { url, params };
}

export function createRoute<TParamsSchema extends z.ZodTypeAny, TBodySchema extends z.ZodTypeAny, TQuerySchema extends z.ZodTypeAny>(
  {
    params,
    body,
    query,
    hasSourceOrg = true,
    hasTargetOrg = false,
    logErrorToBugTracker = false,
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
     * If provided, this message will be logged to the bug tracker along with the error when an unknown error occurs
     */
    logErrorToBugTracker?: boolean;
  },
  controllerFn: ControllerFunction<TParamsSchema, TBodySchema, TQuerySchema>,
  /**
   * If provided, this callback will be called instead of calling next(error) when an error occurs.
   */
  onErrorHandler?: (error: unknown, req: Request<unknown, unknown, unknown>, res: Response, next: NextFunction) => void,
) {
  return async (req: Request<unknown, unknown, unknown>, res: Response, next: NextFunction) => {
    try {
      res.locals.ipAddress = getApiAddressFromReq(req);
      res.locals.cookies = res.locals.cookies || {};
      const data = {
        params: params ? params.parse(req.params) : undefined,
        body: body ? body.parse(req.body) : undefined,
        query: query ? query.parse(req.query) : undefined,
        jetstreamConn: res.locals.jetstreamConn,
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        targetJetstreamConn: res.locals.targetJetstreamConn!,
        org: res.locals.org as NonNullable<Awaited<ReturnType<typeof findByUniqueId_UNSAFE>>>,
        // this will exist if targetJetstreamConn exists, otherwise will throw
        targetOrg: res.locals.targetOrg as NonNullable<Awaited<ReturnType<typeof findByUniqueId_UNSAFE>>>,
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        user: req.externalAuth?.user || req.session.user!, // It is possible this is null, but middleware asserts it exists so this is easier to work with
        teamMembership: req.session.user?.teamMembership,
        requestId: res.locals.requestId,
        setCookie: (name: string, value: string, options: CookieOptions) => {
          res.locals.cookies = res.locals.cookies || {};
          res.locals.cookies[name] = { name, value, options };
        },
        clearCookie: (name: string, options: CookieOptions) => {
          res.locals.cookies = res.locals.cookies || {};
          res.locals.cookies[name] = {
            clear: true,
            name,
            options,
          };
        },
      };
      if (hasSourceOrg && !data.jetstreamConn) {
        getLogger().warn('[INIT-ORG][ERROR] A source org did not exist on locals');
        return next(new UserFacingError('An org is required for this action'));
      }
      if (hasTargetOrg && !data.targetJetstreamConn) {
        getLogger().warn('[INIT-ORG][ERROR] A target org did not exist on locals');
        return next(new UserFacingError('A source and target org are required for this action'));
      }
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await controllerFn(data as any, req, res, next);
      } catch (ex) {
        if (logErrorToBugTracker && !isExpectedRejection(ex)) {
          getLogger().error({ err: ex }, 'Logging error to bug tracker');
          errorTracker.error(ex, req, {
            ...getRedactedRouteContext(req),
            query: req.query,
            userId: req.session.user?.id,
            requestId: res.locals.requestId,
          });
        }
        if (isKnownError(ex)) {
          return next(ex);
        }
        // The client only receives a generic message when this wraps an internal error, see `UserFacingError.internalError`
        next(new UserFacingError(ex));
      }
    } catch (ex) {
      getLogger().warn({ err: ex }, '[ROUTE][VALIDATION ERROR]');
      if (logErrorToBugTracker) {
        errorTracker.error(ex, req, {
          ...getRedactedRouteContext(req),
          query: req.query,
          userId: req.session.user?.id,
          requestId: res.locals.requestId,
        });
      }
      if (typeof onErrorHandler === 'function') {
        return onErrorHandler(ex, req, res, next);
      } else {
        // TODO: format zod errors nicely
        // TODO: introduce a validation class to handle?
        next(new UserFacingError(ex));
      }
    }
  };
}
