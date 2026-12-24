/**
 * What the security-sensitive limiters count against, and where they are mounted. A limiter keyed on something the
 * caller controls (a request body, the raw text of a route param) can be given a fresh budget at will.
 */
import type express from 'express';
import { describe, expect, it, vi } from 'vitest';
import apiRoutes from '../api.routes';
import { routes as authRoutes } from '../auth.routes';
import teamRoutes from '../team.routes';

type KeyGenerator = (req: express.Request, res: express.Response) => string;
type MaxRequests = (req: express.Request, res: express.Response) => number;

const limiters = vi.hoisted(
  () =>
    new Map<
      string,
      {
        options: {
          handler: express.RequestHandler;
          windowMs: number;
          limit: (...args: never[]) => number;
          keyGenerator: (...args: never[]) => string;
        };
        distributed: boolean;
      }
    >(),
);

// Record how each limiter is configured and hand back a pass-through middleware tagged with its store prefix
vi.mock('@jetstream/api-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/api-config')>()),
  createRateLimit: (prefix: string, options: never, { distributed = false }: { distributed?: boolean } = {}) => {
    limiters.set(prefix, { options, distributed });
    return Object.assign((_req: express.Request, _res: express.Response, next: express.NextFunction) => next(), {
      rateLimitPrefix: prefix,
    });
  },
}));

const TEAM_ID = '3f0c2f6e-8a4b-4d1e-9c57-2b6d8e1a4f90';
const USER_ID = '7a6b5c4d-3e2f-4a1b-8c9d-0e1f2a3b4c5d';

function makeReq(overrides: Record<string, unknown> = {}) {
  return {
    ip: '203.0.113.7',
    params: {},
    body: {},
    header: () => '1',
    session: { user: { id: USER_ID, teamMembership: { teamId: TEAM_ID, role: 'ADMIN', status: 'ACTIVE' } } },
    ...overrides,
  } as unknown as express.Request;
}

function getLimiterOptions(prefix: string) {
  const limiter = limiters.get(prefix);
  if (!limiter) {
    throw new Error(`No limiter was created with the prefix ${prefix}`);
  }
  return limiter.options;
}

function getKey(prefix: string, req: express.Request) {
  return (getLimiterOptions(prefix).keyGenerator as unknown as KeyGenerator)(req, {} as express.Response);
}

function getLimit(prefix: string) {
  // the header stub opts out of the development/CI bypass, so this is the production limit
  return (getLimiterOptions(prefix).limit as unknown as MaxRequests)(makeReq(), {} as express.Response);
}

/** The store prefixes of the limiters mounted on a route, in order, with every other handler shown as `handler` */
function getRouteChain(router: express.Router, method: string, path: string) {
  const layer = router.stack.find(
    ({ route }) => route?.path === path && (route as unknown as { methods: Record<string, boolean> }).methods[method],
  );
  if (!layer?.route) {
    throw new Error(`${method.toUpperCase()} ${path} is not registered`);
  }
  return layer.route.stack.map(({ handle }) => (handle as { rateLimitPrefix?: string }).rateLimitPrefix ?? 'handler');
}

describe('team invitation limiter', () => {
  const PREFIX = 'api_team_invitation';

  it('is a distributed limit of 100 sends an hour', () => {
    expect(limiters.get(PREFIX)).toMatchObject({ distributed: true, options: { windowMs: 60 * 60 * 1000 } });
    expect(getLimit(PREFIX)).toBe(100);
  });

  it('counts against the team loaded by the role middleware, whatever spelling of the id is in the url', () => {
    const expectedKey = `team:${TEAM_ID}`;

    expect(getKey(PREFIX, makeReq({ params: { teamId: TEAM_ID } }))).toBe(expectedKey);
    expect(getKey(PREFIX, makeReq({ params: { teamId: TEAM_ID.toUpperCase() } }))).toBe(expectedKey);
    expect(getKey(PREFIX, makeReq({ params: { teamId: `{${TEAM_ID}}` } }))).toBe(expectedKey);
    expect(getKey(PREFIX, makeReq({ params: { teamId: TEAM_ID.replaceAll('-', '') } }))).toBe(expectedKey);
  });

  it('falls back to the user, never to route text, when no membership was loaded', () => {
    const req = makeReq({ params: { teamId: 'anything' }, session: { user: { id: USER_ID } } });

    expect(getKey(PREFIX, req)).toBe(USER_ID);
  });

  it('runs after the role check on invitation create and resend, and nowhere it is not needed', () => {
    // Position rather than the exact chain, so another guard on these routes does not break the assertion: the
    // limiter must sit after the role check (first, it loads the team the key is built from) and before the controller
    for (const chain of [
      getRouteChain(teamRoutes, 'post', '/:teamId/invitations'),
      getRouteChain(teamRoutes, 'put', '/:teamId/invitations/:id'),
    ]) {
      expect(chain[0]).toBe('handler');
      expect(chain.indexOf(PREFIX)).toBeGreaterThan(0);
      expect(chain.indexOf(PREFIX)).toBeLessThan(chain.length - 1);
      expect(chain.filter((name) => name === PREFIX)).toHaveLength(1);
    }
    expect(getRouteChain(teamRoutes, 'delete', '/:teamId/invitations/:id')).not.toContain(PREFIX);
  });
});

describe('authenticated password reset limiter', () => {
  const PREFIX = 'api_session_password_reset_email';
  const PUBLIC_PREFIX = 'api_password_reset_email';

  it('is a distributed limit of 3 emails per 15 minutes with its own store prefix', () => {
    expect(limiters.get(PREFIX)).toMatchObject({ distributed: true, options: { windowMs: 15 * 60 * 1000 } });
    expect(getLimit(PREFIX)).toBe(3);
    expect(limiters.has(PUBLIC_PREFIX)).toBe(true);
  });

  it('counts against the session user and ignores an email in the body', () => {
    // The route always mails the session user, so a body email must neither dodge the limit nor spend someone
    // else's budget on the public route
    expect(getKey(PREFIX, makeReq({ body: { email: 'victim@example.com' } }))).toBe(USER_ID);
    expect(getKey(PREFIX, makeReq({ body: { email: 'another@example.com' } }))).toBe(USER_ID);
    expect(getKey(PUBLIC_PREFIX, makeReq({ body: { email: 'Victim@Example.com ' } }))).toBe('email:victim@example.com');
  });

  it('is the limiter on the authenticated reset route, in place of the public one', () => {
    const chain = getRouteChain(apiRoutes, 'post', '/me/profile/password/reset');

    expect(chain).toContain(PREFIX);
    expect(chain).not.toContain(PUBLIC_PREFIX);
  });
});

describe('verification code resend limiter', () => {
  const PREFIX = 'auth_verification_resend';
  const PLACEHOLDER_USER_ID = '00000000-0000-0000-0000-000000000000';

  function makePendingReq(user: { id: string; email: string }, ...types: string[]) {
    return makeReq({ session: { user, pendingVerification: types.map((type) => ({ type, exp: 0, token: '123456' })) } });
  }

  it('is a distributed limit of 5 codes per 15 minutes that sends no RateLimit-* headers', () => {
    expect(limiters.get(PREFIX)).toMatchObject({ distributed: true, options: { windowMs: 15 * 60 * 1000, standardHeaders: false } });
    expect(getLimit(PREFIX)).toBe(5);
  });

  it('counts a new account and a sign-up with a registered address the same way', () => {
    const newAccountKey = getKey(PREFIX, makePendingReq({ id: USER_ID, email: 'user@example.com' }, 'email'));
    const existingAddressKey = getKey(PREFIX, makePendingReq({ id: PLACEHOLDER_USER_ID, email: 'User@Example.com ' }, 'email'));

    expect(existingAddressKey).toBe(newAccountKey);
  });

  it('does not let sign-up sessions use up the login codes of an account', () => {
    const user = { id: USER_ID, email: 'user@example.com' };
    const signUpKey = getKey(PREFIX, makePendingReq(user, 'email'));

    expect(getKey(PREFIX, makePendingReq(user, '2fa-email'))).not.toBe(signUpKey);
    expect(getKey(PREFIX, makePendingReq(user, '2fa-otp', '2fa-email'))).not.toBe(signUpKey);
  });

  it('falls back to the IP address without a session user', () => {
    expect(getKey(PREFIX, makeReq({ session: {}, header: () => '203.0.113.7' }))).toContain('203.0.113.7');
  });

  it('runs between the IP limiter and the controller of the resend route', () => {
    expect(getRouteChain(authRoutes, 'post', '/verify/resend')).toEqual(['auth_strict_2x', PREFIX, 'handler']);
  });
});

describe('limiters keyed on an address from the request body', () => {
  // The key is caller-supplied, so RateLimit-Remaining/Reset on these would reveal whether that address was targeted
  // recently, even from another IP. The IP limiter mounted ahead of them keeps its standard headers.
  it.each(['api_password_reset_email', 'api_email_change_request'])('%s does not send RateLimit-* headers', (prefix) => {
    expect(getLimiterOptions(prefix)).toMatchObject({ standardHeaders: false });
  });

  it.each(['api_password_reset_email', 'api_email_change_request'])(
    '%s lets the controller validate the request but suppresses delivery',
    (prefix) => {
      const res = { locals: {} } as express.Response;
      const next = vi.fn();
      getLimiterOptions(prefix).handler(makeReq(), res, next);
      expect(res.locals.emailSendThrottled).toBe(true);
      expect(next).toHaveBeenCalledOnce();
    },
  );

  it('keeps standard headers on a limiter keyed on the caller itself', () => {
    expect(getLimiterOptions('api_session_password_reset_email')).not.toHaveProperty('standardHeaders', false);
  });
});
