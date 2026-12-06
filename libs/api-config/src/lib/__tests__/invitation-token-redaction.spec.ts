import * as Sentry from '@sentry/node';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { httpLogger, logger } from '../api-logger';
import { errorTracker, sentryRequestContextMiddleware } from '../api-sentry-config';

// A value that cannot appear by accident, so "the token is nowhere in the output" is a meaningful assertion
const SENTINEL_TOKEN = 'SENTINELinvitationTOKEN9f8e7d6c5b4a';
const TEAM_ID = '0b9f7a52-51a7-4b1c-9a5e-0e3c7c1d2f10';
const VERIFY_PATH = `/api/teams/${TEAM_ID}/invitations/${SENTINEL_TOKEN}/verify`;
const ACCEPT_PATH = `/api/teams/${TEAM_ID}/invitations/${SENTINEL_TOKEN}/accept`;

const captured = vi.hoisted(() => ({
  logLines: [] as string[],
  sentryEnvelopes: [] as unknown[],
}));

vi.mock('../env-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../env-config')>();
  return {
    ...actual,
    ENV: {
      ...actual.ENV,
      ENVIRONMENT: 'production',
      IS_LOCAL_DOCKER: false,
      LOG_LEVEL: 'trace',
      DISABLE_ERROR_REPORTING: false,
      SENTRY_DSN: 'https://public@o0.ingest.invalid/1',
    },
  };
});

// The real pino, writing every serialized record to memory instead of stdout
vi.mock('pino', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pino')>();
  const destination = { write: (line: string) => void captured.logLines.push(line) };
  const pinoToMemory = Object.assign(
    (options: Parameters<typeof actual.default>[0]) => actual.default(options, destination),
    actual.default,
  );
  return { ...actual, default: pinoToMemory, pino: pinoToMemory };
});

// The real SDK with its real `beforeSend`, sending every serialized envelope to memory instead of the network
vi.mock('@sentry/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sentry/node')>();
  return {
    ...actual,
    init: (options: Parameters<typeof actual.init>[0]) =>
      actual.init({
        ...options,
        integrations: [],
        defaultIntegrations: false,
        transport: () => ({
          send: async (envelope) => {
            captured.sentryEnvelopes.push(envelope);
            return {};
          },
          flush: async () => true,
        }),
      }),
  };
});

describe('invitation token never reaches the logs or the error tracker', () => {
  const app = express();
  app.use(httpLogger);
  app.use(sentryRequestContextMiddleware);
  app.get('/api/teams/:teamId/invitations/:token/verify', (req, res) => {
    // the ad-hoc logging shapes used by the CSRF, rate limit and team role middleware and by the error handlers
    logger.warn({ path: req.path, method: req.method }, 'ad-hoc path log');
    logger.warn({ url: req.originalUrl }, 'ad-hoc url log');
    logger.warn({ originalUrl: req.originalUrl }, 'ad-hoc originalUrl log');
    // createRoute({ logErrorToBugTracker: true }) passes the raw request next to its extras
    errorTracker.error(new Error('verify failed'), req, { url: req.url, params: req.params, requestId: 'request-1' });
    // a capture without `req` inherits the isolation scope stamped by sentryRequestContextMiddleware
    errorTracker.warn('captured from a service that has no request');
    res.json({ success: true });
  });
  app.post('/api/teams/:teamId/invitations/:token/accept', (req, res) => {
    errorTracker.error(new Error('accept failed'), req);
    res.status(500).json({ error: true });
  });
  const server = app.listen(0);
  const baseUrl = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  beforeEach(() => {
    captured.logLines.length = 0;
    captured.sentryEnvelopes.length = 0;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  async function request(path: string, init?: RequestInit) {
    const response = await fetch(`${baseUrl()}${path}`, { ...init, headers: { referer: `${baseUrl()}${path}` } });
    await response.text();
    await Sentry.flush(2000);
    // pino-http logs on the response `finish` event
    await vi.waitFor(() => expect(captured.logLines.some((line) => line.includes('"responseTime"'))).toBe(true));
  }

  it('is redacted from every log record of a successful verify request', async () => {
    await request(VERIFY_PATH);

    const logOutput = captured.logLines.join('');
    expect(captured.logLines.length).toBeGreaterThanOrEqual(4);
    expect(logOutput).not.toContain(SENTINEL_TOKEN);
    // the rest of the path stays readable
    expect(logOutput).toContain(`/api/teams/${TEAM_ID}/invitations/[REDACTED]/verify`);
    const accessLog = JSON.parse(captured.logLines.find((line) => line.includes('"responseTime"')) as string);
    expect(accessLog.req.url).toBe(`/api/teams/${TEAM_ID}/invitations/[REDACTED]/verify`);
    expect(accessLog.msg).toBe(`GET /api/teams/${TEAM_ID}/invitations/[REDACTED]/verify`);
  });

  it('is redacted from the 404 log message when the suffix does not match a route', async () => {
    await request(`/api/teams/${TEAM_ID}/invitations/${SENTINEL_TOKEN}/nope?page=1`);

    const logOutput = captured.logLines.join('');
    expect(logOutput).toContain('[404]');
    expect(logOutput).not.toContain(SENTINEL_TOKEN);
  });

  it('is redacted from every serialized error tracker event', async () => {
    await request(VERIFY_PATH);
    await request(ACCEPT_PATH, { method: 'POST' });

    expect(captured.sentryEnvelopes).toHaveLength(3);
    const serializedEvents = JSON.stringify(captured.sentryEnvelopes);
    expect(serializedEvents).toContain('verify failed');
    expect(serializedEvents).toContain('captured from a service that has no request');
    expect(serializedEvents).toContain('accept failed');
    expect(serializedEvents).not.toContain(SENTINEL_TOKEN);
    expect(serializedEvents).toContain(`/api/teams/${TEAM_ID}/invitations/[REDACTED]/verify`);
  });

  it('is not left on the isolation scope by sentryRequestContextMiddleware', () => {
    const setContext = vi.spyOn(Sentry.getIsolationScope(), 'setContext');
    const req = {
      method: 'GET',
      url: VERIFY_PATH,
      originalUrl: VERIFY_PATH,
      protocol: 'https',
      headers: { host: 'getjetstream.app' },
      params: { teamId: TEAM_ID, token: SENTINEL_TOKEN },
      query: {},
      get: (name: string) => (name === 'host' ? 'getjetstream.app' : undefined),
    } as unknown as express.Request;

    sentryRequestContextMiddleware(req, {} as express.Response, () => undefined);

    expect(setContext).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(setContext.mock.calls)).not.toContain(SENTINEL_TOKEN);
    expect(setContext.mock.calls[0][1]).toMatchObject({
      url: `/api/teams/${TEAM_ID}/invitations/[REDACTED]/verify`,
      full_url: `https://getjetstream.app/api/teams/${TEAM_ID}/invitations/[REDACTED]/verify`,
      params: { teamId: TEAM_ID, token: '[REDACTED]' },
    });
  });
});
