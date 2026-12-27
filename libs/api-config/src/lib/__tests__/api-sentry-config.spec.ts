import type * as Sentry from '@sentry/node';
import { describe, expect, it } from 'vitest';
import { scrubSensitiveEventData } from '../api-sentry-config';

describe('scrubSensitiveEventData', () => {
  it('redacts sensitive keys in event.extra (incl. forwarded req.body) while preserving the rest', () => {
    const event = {
      extra: {
        url: '/api/auth/callback/credentials',
        userId: 'user-1',
        requestId: 'req-1',
        body: {
          email: 'person@example.com',
          password: 'hunter2',
          csrfToken: 'abc.def',
          code: '123456',
          secretToken: 'totp-secret',
        },
      },
    } as unknown as Sentry.Event;

    const scrubbed = scrubSensitiveEventData(event);
    const body = (scrubbed.extra as any).body;

    expect(body.password).toBe('[REDACTED]');
    expect(body.csrfToken).toBe('[REDACTED]');
    expect(body.code).toBe('[REDACTED]');
    expect(body.secretToken).toBe('[REDACTED]');
    // non-sensitive values are preserved for debugging
    expect(body.email).toBe('person@example.com');
    expect((scrubbed.extra as any).url).toBe('/api/auth/callback/credentials');
    expect((scrubbed.extra as any).userId).toBe('user-1');
  });

  it('redacts sensitive query/params inside the request context', () => {
    const event = {
      contexts: {
        request: {
          method: 'GET',
          url: '/api/something',
          query: { token: 'leak-me', page: '2' },
          params: { id: 'abc' },
        },
      },
    } as unknown as Sentry.Event;

    const scrubbed = scrubSensitiveEventData(event);
    const request = (scrubbed.contexts as any).request;

    expect(request.query.token).toBe('[REDACTED]');
    expect(request.query.page).toBe('2');
    expect(request.params.id).toBe('abc');
  });

  it('drops query strings from url fields so OAuth codes and tokens never leave in a URL', () => {
    const event = {
      extra: { url: '/oauth/sfdc/callback?code=oauth-code&state=abc', message: 'keep ? this' },
      contexts: {
        request: {
          url: '/oauth/sfdc/callback?code=oauth-code',
          full_url: 'https://getjetstream.app/oauth/sfdc/callback?code=oauth-code#frag',
          query: { code: 'oauth-code', state: 'oauth-state', page: '2' },
        },
      },
      request: {
        url: 'https://getjetstream.app/api/verify?token=abc',
        headers: { referer: 'https://getjetstream.app/app/page?token=abc#frag' },
      },
    } as unknown as Sentry.Event;

    const scrubbed = scrubSensitiveEventData(event);
    const request = (scrubbed.contexts as any).request;

    expect((scrubbed.extra as any).url).toBe('/oauth/sfdc/callback');
    expect((scrubbed.extra as any).message).toBe('keep ? this');
    expect(request.url).toBe('/oauth/sfdc/callback');
    expect(request.full_url).toBe('https://getjetstream.app/oauth/sfdc/callback');
    expect(scrubbed.request?.url).toBe('https://getjetstream.app/api/verify');
    expect(scrubbed.request?.headers?.referer).toBe('https://getjetstream.app/app/page');
    // the query object is still sent, with sensitive keys redacted individually
    expect(request.query).toEqual({ code: '[REDACTED]', state: '[REDACTED]', page: '2' });
  });

  it('does not over-redact ambiguous short keys used as substrings (statusCode, osId)', () => {
    const event = {
      extra: { meta: { statusCode: 500, osId: 'mac', accessToken: 'x' } },
    } as unknown as Sentry.Event;

    const meta = (scrubSensitiveEventData(event).extra as any).meta;
    expect(meta.statusCode).toBe(500);
    expect(meta.osId).toBe('mac');
    // ...but real token keys are still caught via substring match
    expect(meta.accessToken).toBe('[REDACTED]');
  });

  it('scrubs event.request headers and data (Authorization, cookie, SAMLResponse)', () => {
    const event = {
      request: {
        method: 'POST',
        url: '/api/auth/sso/saml/t1/acs',
        headers: { authorization: 'Bearer tok', cookie: 'sessionid=abc', 'user-agent': 'UA' },
        data: { SAMLResponse: 'base64blob', RelayState: '/app', password: 'x' },
      },
    } as unknown as Sentry.Event;

    const request = scrubSensitiveEventData(event).request as any;
    expect(request.headers.authorization).toBe('[REDACTED]');
    expect(request.headers.cookie).toBe('[REDACTED]');
    expect(request.headers['user-agent']).toBe('UA');
    expect(request.data.SAMLResponse).toBe('[REDACTED]');
    expect(request.data.password).toBe('[REDACTED]');
    expect(request.data.RelayState).toBe('/app');
  });

  it('redacts subtrees deeper than the depth limit (fail-safe, not passed through)', () => {
    // 7 nested levels exceeds MAX_REDACT_DEPTH (6), so the deepest container is redacted wholesale.
    const event = { extra: { a: { b: { c: { d: { e: { f: { g: 'deep-secret' } } } } } } } } as unknown as Sentry.Event;
    const extra = scrubSensitiveEventData(event).extra as any;
    expect(extra.a.b.c.d.e.f).toBe('[REDACTED]');
  });

  it('handles arrays and circular references without throwing', () => {
    const circular: Record<string, unknown> = { password: 'secret' };
    circular.self = circular;
    const event = {
      extra: { list: [{ token: 'a' }, { ok: 'b' }], circular },
    } as unknown as Sentry.Event;

    const scrubbed = scrubSensitiveEventData(event);
    const extra = scrubbed.extra as any;

    expect(extra.list[0].token).toBe('[REDACTED]');
    expect(extra.list[1].ok).toBe('b');
    expect(extra.circular.password).toBe('[REDACTED]');
  });

  it('redacts the invitation token path segment wherever a URL lands on the event', () => {
    const tokenPath = '/api/teams/team-1/invitations/sentinel-token/verify';
    const event = {
      transaction: `GET ${tokenPath}?page=1`,
      extra: { url: tokenPath, message: `Request to ${tokenPath} failed`, nested: { originalUrl: `${tokenPath}?page=1` } },
      contexts: {
        request: {
          url: tokenPath,
          full_url: `https://getjetstream.app${tokenPath}`,
          params: { teamId: 'team-1', token: 'sentinel-token' },
        },
      },
      request: {
        url: `https://getjetstream.app/API/Teams/team-1/Invitations/sentinel-token/accept?x=1`,
        headers: { referer: `https://getjetstream.app${tokenPath}` },
      },
    } as unknown as Sentry.Event;

    const scrubbed = scrubSensitiveEventData(event);

    expect(JSON.stringify(scrubbed)).not.toContain('sentinel-token');
    expect(scrubbed.transaction).toBe('GET /api/teams/team-1/invitations/[REDACTED]/verify');
    expect(scrubbed.request?.url).toBe('https://getjetstream.app/API/Teams/team-1/Invitations/[REDACTED]/accept');
    expect((scrubbed.contexts as any).request.params.teamId).toBe('team-1');
  });

  it('leaves invitation id routes readable', () => {
    const event = { extra: { url: '/api/teams/team-1/invitations/invitation-id' } } as unknown as Sentry.Event;

    expect((scrubSensitiveEventData(event).extra as any).url).toBe('/api/teams/team-1/invitations/invitation-id');
  });

  it('redacts secrets in nested redirect urls', () => {
    const inviteUrl = '/app/teams/invite?teamId=team-1&token=sentinel-token';
    const event = {
      extra: { query: { action: 'team-invite', redirectUrl: inviteUrl } },
      contexts: {
        request: {
          query: { returnUrl: [inviteUrl, `/auth/login?returnUrl=${encodeURIComponent(inviteUrl)}`], redirectUrl: '/app/query?page=2' },
        },
      },
    } as unknown as Sentry.Event;

    const scrubbed = scrubSensitiveEventData(event);

    expect(JSON.stringify(scrubbed)).not.toContain('sentinel-token');
    expect((scrubbed.extra as any).query.redirectUrl).toBe('/app/teams/invite?teamId=team-1&token=REDACTED');
    expect((scrubbed.contexts as any).request.query.redirectUrl).toBe('/app/query?page=2');
  });

  it('redacts session ids from urls, params and cursors', () => {
    const event = {
      transaction: 'DELETE /api/me/profile/sessions/sentinel-session',
      extra: { url: '/api/teams/team-1/sessions/sentinel-session', params: { teamId: 'team-1', sessionId: 'sentinel-session' } },
      contexts: { request: { url: '/api/teams/team-1/sessions', query: { limit: '5', cursorId: 'sentinel-session' } } },
    } as unknown as Sentry.Event;

    const scrubbed = scrubSensitiveEventData(event);

    expect(JSON.stringify(scrubbed)).not.toContain('sentinel-session');
    expect((scrubbed.extra as any).url).toBe('/api/teams/team-1/sessions/[REDACTED]');
    expect((scrubbed.contexts as any).request.query.limit).toBe('5');
  });

  it('redacts url secrets from messages, exceptions and breadcrumbs', () => {
    const url = 'https://getjetstream.app/redirect?token=sentinel-token&page=2';
    const event = {
      message: `Failed: ${url}`,
      exception: { values: [{ type: 'Error', value: `Could not open ${url}` }] },
      breadcrumbs: [{ category: 'http', timestamp: 1, message: `GET ${url}`, data: { url, 'http.method': 'GET' } }],
    } as unknown as Sentry.Event;

    const scrubbed = scrubSensitiveEventData(event);

    expect(JSON.stringify(scrubbed)).not.toContain('sentinel-token');
    expect(scrubbed.exception?.values?.[0]).toEqual({
      type: 'Error',
      value: 'Could not open https://getjetstream.app/redirect?token=REDACTED&page=2',
    });
    expect(scrubbed.breadcrumbs?.[0]).toMatchObject({ category: 'http', timestamp: 1, data: { 'http.method': 'GET' } });
  });
});
