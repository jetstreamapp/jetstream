/** Runs the real body parsers, error handler and pino together, set up the same way as in main.ts */
import { errorTracker } from '@jetstream/api-config';
import { json, raw, urlencoded } from 'body-parser';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { uncaughtErrorHandler } from '../response.handlers';

const BODY_VALUE = 'SENTINELbodyVALUE1f2e3d';

const captured = vi.hoisted(() => ({ logLines: [] as string[] }));

vi.mock('@jetstream/api-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jetstream/api-config')>();
  const { default: pino } = await import('pino');
  // The standard serializer, so this covers the handler on its own and not the serializer in api-logger
  const logger = pino(
    { level: 'trace', serializers: { err: pino.stdSerializers.err } },
    { write: (line: string) => void captured.logLines.push(line) },
  );
  return { ...actual, logger, getLogger: () => logger, errorTracker: { ...actual.errorTracker, warn: vi.fn() } };
});

vi.mock('../../db/salesforce-org.db', () => ({ updateOrg_UNSAFE: vi.fn() }));

describe('request body errors', () => {
  const app = express();
  app.use('/committed', (_req, res, next) => {
    res.write(' ');
    next();
  });
  app.use((req, _res, next) => {
    (req as unknown as { session: object }).session = {};
    next();
  });
  app.use(raw({ limit: 50, type: ['text/csv'], inflate: false }));
  app.use(json({ limit: 200, type: ['json'], inflate: false }));
  app.use(urlencoded({ extended: true, inflate: false }));
  app.use(uncaughtErrorHandler);
  const server = app.listen(0);

  function post(path: string, contentType: string, body: string, headers: Record<string, string> = {}) {
    return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: 'POST',
      body,
      headers: { accept: 'application/json', 'content-type': contentType, ...headers },
    });
  }

  beforeEach(() => {
    captured.logLines.length = 0;
    vi.mocked(errorTracker.warn).mockClear();
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it.each([
    ['application/json', `{"name":"${BODY_VALUE}"`, {}, 400, 'The request body could not be parsed.'],
    ['application/json', `{"a":${BODY_VALUE}}`, {}, 400, 'The request body could not be parsed.'],
    ['application/json', `"${BODY_VALUE.repeat(20)}"`, {}, 413, 'The request body is too large.'],
    ['application/json', BODY_VALUE, { 'content-encoding': 'gzip' }, 415, 'The request body encoding is not supported.'],
    ['application/x-www-form-urlencoded', `a${'[b]'.repeat(40)}=${BODY_VALUE}`, {}, 400, 'The request body could not be parsed.'],
    ['text/csv', BODY_VALUE.repeat(20), {}, 413, 'The request body is too large.'],
  ])('returns a fixed message and logs no body content (%s %#)', async (contentType, body, headers, status, message) => {
    const response = await post('/', contentType, body, headers);

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: true, success: false, message });
    expect(captured.logLines).toHaveLength(1);
    expect(captured.logLines[0]).toContain('RequestBodyError');
    expect(captured.logLines[0]).not.toContain(BODY_VALUE.slice(0, 8));
  });

  it('reports no body content to the error tracker when the response was already started', async () => {
    await post('/committed', 'application/json', `{"a":${BODY_VALUE}}`);
    await vi.waitFor(() => expect(errorTracker.warn).toHaveBeenCalledTimes(1));

    const [, , error] = vi.mocked(errorTracker.warn).mock.calls[0] as unknown[];
    expect(error).toMatchObject({ name: 'RequestBodyError', message: 'The request body could not be parsed.' });
    expect(error).not.toHaveProperty('body');
    expect((error as Error).stack).not.toContain(BODY_VALUE.slice(0, 8));
  });
});
