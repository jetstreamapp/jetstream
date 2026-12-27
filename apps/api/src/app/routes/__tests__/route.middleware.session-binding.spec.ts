import type express from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkAuth, checkTokenExchangeRequest } from '../route.middleware';

const mocks = vi.hoisted(() => ({ notifySessionsRevoked: vi.fn() }));

vi.mock('@jetstream/auth/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/auth/server')>()),
  notifySessionsRevoked: mocks.notifySessionsRevoked,
}));

vi.mock('@jetstream/api-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jetstream/api-config')>();
  return {
    ...actual,
    ENV: {
      ...actual.ENV,
      ENVIRONMENT: 'production',
      JETSTREAM_CLIENT_URL: 'https://jetstream.test/app',
      JETSTREAM_SERVER_URL: 'https://jetstream.test',
    },
  };
});

const CHROME_120 = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CHROME_121 = CHROME_120.replace('Chrome/120', 'Chrome/121');
const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0';

async function invoke(
  middleware: typeof checkAuth,
  { session, userAgent, origin }: { session?: Record<string, unknown>; userAgent?: string; origin?: string },
) {
  const headers: Record<string, string | undefined> = { 'user-agent': userAgent, origin };
  const destroy = vi.fn((callback: (err?: unknown) => void) => callback());
  const req = {
    get: (name: string) => headers[name.toLowerCase()],
    session: { id: 'session-1', user: { id: 'user-1' }, userAgent: CHROME_120, destroy, ...session },
  } as unknown as express.Request;
  const next = vi.fn();
  await middleware(req, {} as express.Response, next);
  expect(next).toHaveBeenCalledTimes(1);
  return { destroy, error: next.mock.calls[0][0] };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe.each([
  ['checkAuth', checkAuth],
  ['checkTokenExchangeRequest', checkTokenExchangeRequest],
])('%s session User-Agent', (_name, middleware) => {
  it.each([
    ['the same browser', { userAgent: CHROME_120 }],
    ['a newer version of the same browser', { userAgent: CHROME_121 }],
    ['a session without a recorded User-Agent', { userAgent: FIREFOX, session: { userAgent: undefined } }],
    ['a scanner session', { userAgent: FIREFOX, session: { isScannerSession: true } }],
  ])('accepts %s', async (_description, request) => {
    const { destroy, error } = await invoke(middleware, request);

    expect(error).toBeUndefined();
    expect(destroy).not.toHaveBeenCalled();
  });

  it.each([
    ['a different browser', FIREFOX],
    ['a missing User-Agent', undefined],
  ])('ends the session and its sockets for %s', async (_description, userAgent) => {
    const { destroy, error } = await invoke(middleware, { userAgent });

    expect(error).toMatchObject({ status: 401 });
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(mocks.notifySessionsRevoked).toHaveBeenCalledWith({ type: 'session', sessionId: 'session-1' });
  });
});

describe('checkTokenExchangeRequest origin', () => {
  it.each([
    ["Jetstream's own page", 'https://jetstream.test'],
    ['no Origin header', undefined],
  ])('accepts %s', async (_description, origin) => {
    const { error } = await invoke(checkTokenExchangeRequest, { userAgent: CHROME_120, origin });

    expect(error).toBeUndefined();
  });

  it.each(['https://other.test', 'https://jetstream.test.other.test', 'http://localhost:4200', 'null'])(
    'refuses %s without ending the session',
    async (origin) => {
      const { destroy, error } = await invoke(checkTokenExchangeRequest, { userAgent: FIREFOX, origin });

      expect(error).toMatchObject({ status: 403 });
      expect(destroy).not.toHaveBeenCalled();
    },
  );
});
