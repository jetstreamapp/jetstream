import { ENV } from '@jetstream/api-config';
import { getCookieConfig, PLACEHOLDER_USER_ID } from '@jetstream/auth/server';
import { parseSetCookie } from 'cookie';
import type express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { redirectIfNotAuthenticatedMiddleware } from '../route.middleware';

vi.mock('../../db/user.db', () => ({
  checkUserEntitlement: vi.fn(),
  findActiveTeamAccessProfile: vi.fn(),
}));

vi.mock('../../db/salesforce-org.db', () => ({
  findByUniqueId_UNSAFE: vi.fn(),
}));

const redirectCookieName = getCookieConfig(ENV.USE_SECURE_COOKIES).redirectUrl.name;

interface RequestOptions {
  originalUrl: string;
  userId?: string;
  method?: string;
  accept?: string;
}

async function runMiddleware({ originalUrl, userId, method = 'GET', accept = 'text/html,application/xhtml+xml' }: RequestOptions) {
  const next = vi.fn();
  const res = { redirect: vi.fn(), appendHeader: vi.fn() };
  const req = {
    method,
    originalUrl,
    session: { user: userId ? { id: userId } : undefined },
    get: () => accept,
  };

  await redirectIfNotAuthenticatedMiddleware(req as unknown as express.Request, res as unknown as express.Response, next);

  const setCookieHeaders: string[] = res.appendHeader.mock.calls.map(([, value]) => value);
  const redirectCookie = setCookieHeaders.map((header) => parseSetCookie(header)).find(({ name }) => name === redirectCookieName);
  return { next, res, redirectCookie: redirectCookie?.value };
}

describe('redirectIfNotAuthenticatedMiddleware', () => {
  it('remembers the requested page so login can return to it', async () => {
    const { res, redirectCookie, next } = await runMiddleware({ originalUrl: '/app/permissions-manager?tab=fields' });

    expect(res.redirect).toHaveBeenCalledWith(302, '/auth/login');
    expect(next).not.toHaveBeenCalled();
    expect(redirectCookie).toBe(`${ENV.JETSTREAM_SERVER_URL}/app/permissions-manager?tab=fields`);
  });

  it('remembers the requested page for a placeholder session', async () => {
    const { redirectCookie } = await runMiddleware({ originalUrl: '/app/query', userId: PLACEHOLDER_USER_ID });

    expect(redirectCookie).toBeDefined();
  });

  it.each(['/app', '/app/', '/app?utm_source=email'])('leaves an existing destination alone for the app root %s', async (originalUrl) => {
    const { res, redirectCookie } = await runMiddleware({ originalUrl });

    expect(res.redirect).toHaveBeenCalledWith(302, '/auth/login');
    expect(redirectCookie).toBeUndefined();
  });

  it('ignores requests that are not page navigations', async () => {
    const assetRequest = await runMiddleware({ originalUrl: '/app/missing-chunk.js', accept: '*/*' });
    const postRequest = await runMiddleware({ originalUrl: '/app/query', method: 'POST' });

    expect(assetRequest.redirectCookie).toBeUndefined();
    expect(postRequest.redirectCookie).toBeUndefined();
  });

  it('does not store a path that would leave the site', async () => {
    const { redirectCookie } = await runMiddleware({ originalUrl: '/app/\\evil.example.com' });

    expect(redirectCookie).toBeUndefined();
  });

  it('continues without touching cookies when logged in', async () => {
    const { next, res } = await runMiddleware({ originalUrl: '/app/query', userId: 'user-1' });

    expect(next).toHaveBeenCalledWith();
    expect(res.redirect).not.toHaveBeenCalled();
    expect(res.appendHeader).not.toHaveBeenCalled();
  });
});
