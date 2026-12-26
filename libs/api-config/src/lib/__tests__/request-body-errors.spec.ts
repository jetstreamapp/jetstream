import { json, raw, urlencoded } from 'body-parser';
import express from 'express';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { httpLogger, logger } from '../api-logger';
import { RequestBodyError, toSafeRequestBodyError } from '../request-body-errors';

const BODY_VALUE = 'SENTINELbodyVALUE1f2e3d';

const captured = vi.hoisted(() => ({ logLines: [] as string[] }));

vi.mock('../env-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../env-config')>();
  return { ...actual, ENV: { ...actual.ENV, ENVIRONMENT: 'production', IS_LOCAL_DOCKER: false, LOG_LEVEL: 'trace' } };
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

describe('request body errors', () => {
  const parserErrors: unknown[] = [];
  const app = express();
  app.use(httpLogger);
  app.use(raw({ type: 'text/csv', limit: 50, inflate: false }));
  app.use(json({ limit: 200, inflate: false }));
  app.use(urlencoded({ extended: true, parameterLimit: 5, inflate: false }));
  app.use(((err, req, res, _next) => {
    parserErrors.push(err);
    logger.error({ err }, 'logged with the base logger');
    // the request logger has its own copy of the serializers
    (req as unknown as { log: typeof logger }).log.error({ err }, 'logged with the request logger');
    const safeError = toSafeRequestBodyError(err) as RequestBodyError;
    res.status(safeError.status).json({ type: safeError.type, message: safeError.message });
  }) as express.ErrorRequestHandler);
  const server = app.listen(0);
  const getPort = () => (server.address() as AddressInfo).port;

  beforeEach(() => {
    captured.logLines.length = 0;
    parserErrors.length = 0;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  function expectBodyIsNotLogged() {
    const logOutput = captured.logLines.join('');
    expect(logOutput).toContain('logged with the base logger');
    expect(logOutput).toContain('logged with the request logger');
    // V8 only quotes the start of the input, so check a prefix as well as the whole value
    expect(logOutput).not.toContain(BODY_VALUE.slice(0, 8));
  }

  it.each([
    ['truncated JSON', 'application/json', `{"name":"${BODY_VALUE}"`, {}, 400, 'entity.parse.failed'],
    ['JSON quoted by the parser message', 'application/json', `{"a":${BODY_VALUE}}`, {}, 400, 'entity.parse.failed'],
    ['a JSON primitive', 'application/json', BODY_VALUE, {}, 400, 'entity.parse.failed'],
    ['JSON over the limit', 'application/json', JSON.stringify({ a: BODY_VALUE.repeat(20) }), {}, 413, 'entity.too.large'],
    ['an unsupported charset', 'application/json; charset=nope', `{"a":"${BODY_VALUE}"}`, {}, 415, 'charset.unsupported'],
    ['a compressed body', 'application/json', BODY_VALUE, { 'content-encoding': 'gzip' }, 415, 'encoding.unsupported'],
    ['raw data over the limit', 'text/csv', BODY_VALUE.repeat(20), {}, 413, 'entity.too.large'],
    ['too many form fields', 'application/x-www-form-urlencoded', `a=${BODY_VALUE}&b=1&c=1&d=1&e=1&f=1`, {}, 413, 'parameters.too.many'],
    [
      'a deeply nested form field',
      'application/x-www-form-urlencoded',
      `a${'[b]'.repeat(40)}=${BODY_VALUE}`,
      {},
      400,
      'querystring.parse.rangeError',
    ],
  ])('keeps the body out of the logs and the response for %s', async (_, contentType, body, headers, status, type) => {
    const response = await fetch(`http://127.0.0.1:${getPort()}/`, {
      method: 'POST',
      body,
      headers: { 'content-type': contentType, ...headers },
    });

    expect(response.status).toBe(status);
    const responseBody = await response.json();
    expect(responseBody.type).toBe(type);
    expect(responseBody.message).toMatch(/^The request body [a-z ]+\.$/);
    expectBodyIsNotLogged();
  });

  it('keeps the body out of the logs when the client disconnects part way', async () => {
    const socket = connect(getPort(), '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    socket.write(`POST / HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 150\r\n\r\n{"a":"${BODY_VALUE}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket.destroy();

    await vi.waitFor(() => expect(parserErrors).toHaveLength(1));
    expect(toSafeRequestBodyError(parserErrors[0])).toMatchObject({ type: 'request.aborted', status: 400 });
    expectBodyIsNotLogged();
  });

  it('replaces a client error with an unlisted type when it carries a body', () => {
    const error = Object.assign(new Error(BODY_VALUE), { type: 'custom.failure', status: 403, expose: true, body: BODY_VALUE });

    const safeError = toSafeRequestBodyError(error);

    expect(safeError).toBeInstanceOf(RequestBodyError);
    expect(safeError).toMatchObject({ status: 403, message: 'The request body could not be processed.' });
    expect(safeError).not.toHaveProperty('body');
  });

  it('keeps the size details, which explain a rejected upload', () => {
    const error = Object.assign(new Error('request entity too large'), { type: 'entity.too.large', status: 413, limit: 10, length: 20 });

    expect(toSafeRequestBodyError(error)).toMatchObject({ sizeInfo: { limit: 10, length: 20 } });
  });

  it('leaves other errors untouched, including when they are logged', () => {
    const error = Object.assign(new Error('Something else'), { type: 'default', status: 400, code: 'E_OTHER' });

    expect(toSafeRequestBodyError(error)).toBe(error);
    expect(toSafeRequestBodyError('not an error')).toBe('not an error');
    logger.error({ err: error }, 'other error');
    expect(JSON.parse(captured.logLines[0]).err).toMatchObject({ message: 'Something else', code: 'E_OTHER', type: 'Error' });
  });
});
