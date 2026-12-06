/**
 * Which routes ask the caller to verify their identity again (step-up), read from the routers themselves.
 *
 * requireStepUpAuth is positional middleware: a route is only protected if the guard is listed on it, ahead of
 * the controller. Nothing else would notice it being dropped in a refactor or a merge, so the full set is pinned
 * here and each guard is run against a request that has not verified.
 */
import { StepUpAuthRequiredError } from '@jetstream/auth/server';
import type express from 'express';
import { describe, expect, it, vi } from 'vitest';
import apiRoutes from '../api.routes';
import { accountManagementRateLimit, teamInvitationRateLimit, teamMemberChangeRateLimit } from '../route.middleware';
import teamRoutes from '../team.routes';

const STEP_UP_MIDDLEWARE_NAME = 'requireStepUpAuthMiddleware';

interface RouteRequestShape {
  params?: Record<string, string>;
  body?: Record<string, unknown>;
}

/** `METHOD path` for every route on the router whose stack contains the step-up guard */
function getGuardedRoutes(router: express.Router) {
  return router.stack.flatMap(({ route }) => {
    if (!route) {
      return [];
    }
    const handlerNames = route.stack.map(({ handle }) => handle.name);
    const guardIndex = handlerNames.indexOf(STEP_UP_MIDDLEWARE_NAME);
    if (guardIndex < 0) {
      return [];
    }
    // The controller is always the last handler, so the guard has to come before it to have any effect
    expect(guardIndex, `${route.path} lists the guard after its controller`).toBeLessThan(handlerNames.length - 1);
    return route.stack
      .filter(({ handle }) => handle.name === STEP_UP_MIDDLEWARE_NAME)
      .map(({ method }) => `${String(method).toUpperCase()} ${route.path}`);
  });
}

/** Runs only the step-up guard of a route, as a signed-in session that has never verified */
function runGuard(router: express.Router, method: string, path: string, { params = {}, body = {} }: RouteRequestShape = {}) {
  const layer = router.stack.find(({ route }) => route?.path === path && route.stack.some((handler) => handler.method === method));
  const guard = layer?.route?.stack.find((handler) => handler.method === method && handler.handle.name === STEP_UP_MIDDLEWARE_NAME);
  if (!guard) {
    throw new Error(`${method.toUpperCase()} ${path} has no step-up guard`);
  }
  const req = { session: { user: { id: 'user-1' } }, params, body };
  const next = vi.fn();
  guard.handle(req as never, { locals: {} } as never, next);
  expect(next).toHaveBeenCalledTimes(1);
  return next.mock.calls[0][0] as unknown;
}

const ACCOUNT_ROUTES = [
  'DELETE /me',
  'DELETE /me/profile/identity',
  'POST /me/profile/password/init',
  'DELETE /me/profile/password',
  'POST /me/profile/step-up/check',
  'POST /me/profile/email-change',
  'POST /me/profile/2fa-otp/begin',
  'POST /me/profile/2fa/:type/:action',
  'DELETE /me/profile/2fa/:type',
];

const TEAM_ROUTES = [
  'POST /:teamId/login-configuration',
  'POST /:teamId/invitations',
  'PUT /:teamId/invitations/:id',
  'PUT /:teamId/members/:userId',
  'PUT /:teamId/members/:userId/status',
  'POST /:teamId/sso/saml/config',
  'DELETE /:teamId/sso/saml/config',
  'POST /:teamId/sso/oidc/config',
  'DELETE /:teamId/sso/oidc/config',
  'PUT /:teamId/sso/settings',
  'POST /:teamId/domain-verification',
  'POST /:teamId/domain-verification/:domainId/verify',
  'DELETE /:teamId/domain-verification/:domainId',
];

describe('step-up route wiring', () => {
  it('guards exactly the expected account routes', () => {
    expect(getGuardedRoutes(apiRoutes).sort()).toEqual([...ACCOUNT_ROUTES].sort());
  });

  it('guards exactly the expected team routes', () => {
    expect(getGuardedRoutes(teamRoutes).sort()).toEqual([...TEAM_ROUTES].sort());
  });

  it.each(ACCOUNT_ROUTES.map((route) => route.split(' ')))('%s %s refuses a session that has not verified', (method, path) => {
    // Disabling a factor is the guarded case of the one account route that has an exception
    const error = runGuard(apiRoutes, method.toLowerCase(), path, { params: { type: '2fa-otp', action: 'disable' } });
    expect(error).toBeInstanceOf(StepUpAuthRequiredError);
  });

  it.each(TEAM_ROUTES.map((route) => route.split(' ')))('%s %s refuses a session that has not verified', (method, path) => {
    // The member routes are guarded when the request carries a role, the invitation routes when it is a privileged one
    const error = runGuard(teamRoutes, method.toLowerCase(), path, { body: { role: 'ADMIN', status: 'ACTIVE' } });
    expect(error).toBeInstanceOf(StepUpAuthRequiredError);
  });

  describe('exceptions', () => {
    it('lets email two-factor be turned on without verifying, but not turned off', () => {
      const path = '/me/profile/2fa/:type/:action';
      expect(runGuard(apiRoutes, 'post', path, { params: { type: '2fa-email', action: 'enable' } })).toBeUndefined();
      expect(runGuard(apiRoutes, 'post', path, { params: { type: '2fa-email', action: 'disable' } })).toBeInstanceOf(
        StepUpAuthRequiredError,
      );
      expect(runGuard(apiRoutes, 'post', path, { params: { type: '2fa-otp', action: 'enable' } })).toBeInstanceOf(StepUpAuthRequiredError);
    });

    it('/:teamId/members/:userId only asks when the request would change the role', () => {
      const path = '/:teamId/members/:userId';
      expect(runGuard(teamRoutes, 'put', path, { body: { accessProfileId: null } })).toBeUndefined();
      expect(runGuard(teamRoutes, 'put', path, { body: { role: '' } })).toBeUndefined();
      expect(runGuard(teamRoutes, 'put', path, { body: { role: 'ADMIN' } })).toBeInstanceOf(StepUpAuthRequiredError);
      expect(runGuard(teamRoutes, 'put', path, { body: { role: 'MEMBER' } })).toBeInstanceOf(StepUpAuthRequiredError);
    });

    it('/:teamId/members/:userId/status asks for a role change and for any reactivation', () => {
      const path = '/:teamId/members/:userId/status';
      // Deactivating a member as they are takes access away
      expect(runGuard(teamRoutes, 'put', path, { body: { status: 'INACTIVE' } })).toBeUndefined();
      expect(runGuard(teamRoutes, 'put', path, { body: { status: 'INACTIVE', role: 'ADMIN' } })).toBeInstanceOf(StepUpAuthRequiredError);
      // Reactivating restores the role the member had, which may be admin
      expect(runGuard(teamRoutes, 'put', path, { body: { status: 'ACTIVE' } })).toBeInstanceOf(StepUpAuthRequiredError);
      expect(runGuard(teamRoutes, 'put', path, { body: { status: 'ACTIVE', role: 'ADMIN' } })).toBeInstanceOf(StepUpAuthRequiredError);
      // Anything that is not a plain deactivation is treated as needing it
      expect(runGuard(teamRoutes, 'put', path, { body: {} })).toBeInstanceOf(StepUpAuthRequiredError);
      expect(runGuard(teamRoutes, 'put', path, { body: { status: 'inactive' } })).toBeInstanceOf(StepUpAuthRequiredError);
    });

    it.each([
      ['post', '/:teamId/invitations'],
      ['put', '/:teamId/invitations/:id'],
    ])('%s %s only asks when the invitation carries more than the member role', (method, path) => {
      // An omitted role is MEMBER for a new invitation and "unchanged" for an existing one
      expect(runGuard(teamRoutes, method, path, { body: { email: 'person@example.com' } })).toBeUndefined();
      expect(runGuard(teamRoutes, method, path, { body: {} })).toBeUndefined();
      expect(runGuard(teamRoutes, method, path, { body: { email: 'person@example.com', role: 'MEMBER' } })).toBeUndefined();
      expect(runGuard(teamRoutes, method, path, { body: { email: 'person@example.com', role: 'ADMIN' } })).toBeInstanceOf(
        StepUpAuthRequiredError,
      );
      expect(runGuard(teamRoutes, method, path, { body: { role: 'BILLING' } })).toBeInstanceOf(StepUpAuthRequiredError);
      // Not a role the schema accepts, but it must not be a way around the guard
      expect(runGuard(teamRoutes, method, path, { body: { role: 'member' } })).toBeInstanceOf(StepUpAuthRequiredError);
      expect(runGuard(teamRoutes, method, path, { body: { role: ['ADMIN'] } })).toBeInstanceOf(StepUpAuthRequiredError);
    });
  });
});

describe('rate limiting ahead of the step-up guard', () => {
  // The guard answers every request that has not verified, so it must not be reachable without a ceiling
  const rateLimiters: unknown[] = [accountManagementRateLimit, teamInvitationRateLimit, teamMemberChangeRateLimit];

  it.each([
    ['api.routes', apiRoutes],
    ['team.routes', teamRoutes],
  ])('every guarded route on %s has a rate limiter before the guard', (_label, router) => {
    const guardedRoutes = router.stack.flatMap(({ route }) =>
      route && route.stack.some(({ handle }) => handle.name === STEP_UP_MIDDLEWARE_NAME) ? [route] : [],
    );
    expect(guardedRoutes.length).toBeGreaterThan(0);

    for (const route of guardedRoutes) {
      const guardIndex = route.stack.findIndex(({ handle }) => handle.name === STEP_UP_MIDDLEWARE_NAME);
      const hasRateLimiterFirst = route.stack.slice(0, guardIndex).some(({ handle }) => rateLimiters.includes(handle));
      expect(hasRateLimiterFirst, `${route.path} reaches the step-up guard without a rate limiter`).toBe(true);
    }
  });
});
