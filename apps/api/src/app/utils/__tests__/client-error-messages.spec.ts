/**
 * Which message reaches the client for each kind of error. Uses the real error classes, and checks every case for both a
 * normal response and a deferred one, since those are built separately.
 */
import { AuthError, StepUpAuthRequiredError } from '@jetstream/auth/server';
import { Prisma } from '@jetstream/prisma';
import { ApiRequestError } from '@jetstream/salesforce-api';
import { ERROR_MESSAGES } from '@jetstream/shared/constants';
import multer from 'multer';
import { DatabaseError } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AuthenticationError,
  NotAllowedError,
  NotFoundError,
  ServiceUnavailableError,
  toKnownError,
  UserFacingError,
} from '../error-handler';
import { uncaughtErrorHandler } from '../response.handlers';

const mocks = vi.hoisted(() => ({
  logger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@jetstream/api-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/api-config')>()),
  logger: mocks.logger,
  getLogger: () => mocks.logger,
}));

vi.mock('../../db/salesforce-org.db', () => ({ updateOrg_UNSAFE: vi.fn() }));

const REQUEST_ID = 'request-id-1';
const UNEXPECTED_ERROR_MESSAGE = `An unexpected error has occurred. Please try again or contact support with this request id: ${REQUEST_ID}`;
const DATABASE_ERROR_MESSAGE = 'An error occurred while processing your request.';

function createReq() {
  return { get: () => 'application/json', method: 'POST', originalUrl: '/api/test', url: '/api/test', params: {}, query: {}, session: {} };
}

async function sendNormalResponse(error: unknown, locals: Record<string, unknown> = { requestId: REQUEST_ID }) {
  const res = { headersSent: false, locals, set: vi.fn(), json: vi.fn(), status: vi.fn() };
  await uncaughtErrorHandler(error, createReq() as any, res as any, vi.fn());
  expect(res.json).toHaveBeenCalledTimes(1);
  return { body: res.json.mock.calls[0][0], status: res.status.mock.lastCall?.[0] };
}

async function sendDeferredResponse(error: unknown) {
  const chunks: string[] = [];
  const locals = {
    requestId: REQUEST_ID,
    _deferred: { active: true, timer: null, keepaliveInterval: null, startTime: 0, keepaliveCount: 1 },
  };
  const res = { headersSent: true, locals, once: vi.fn(), write: (chunk: string) => chunks.push(chunk), end: vi.fn() };
  await uncaughtErrorHandler(error, createReq() as any, res as any, vi.fn());
  return { body: JSON.parse(chunks.join('')) };
}

const createError = (message: string, props: object = {}) => Object.assign(new Error(message), props);
const createPrismaError = (message: string, code: string) =>
  new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: '0.0.0' });
const createPgError = (message: string) => Object.assign(new DatabaseError(message, 1, 'error'), { code: '28P01', severity: 'FATAL' });
const createSalesforceError = (message: string, status = 400, errorCode?: string) =>
  new ApiRequestError(message, new Response(null, { status }), errorCode);

function getThrownError(callback: () => unknown): Error {
  try {
    callback();
  } catch (ex) {
    return ex as Error;
  }
  throw new Error('Expected the callback to throw');
}

describe.each([
  ['normal', sendNormalResponse],
  ['deferred', sendDeferredResponse],
])('client error message in a %s response', (_mode, send) => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['SOQL error', createSalesforceError("No such column 'Foo__c' on entity 'Account'", 400, 'INVALID_FIELD')],
    ['metadata error', createSalesforceError('INVALID_CROSS_REFERENCE_KEY: No package named foo found', 500)],
    ['Apex error', createSalesforceError("line 1, column 5: Unexpected token 'foo'.", 400)],
    ['bulk job error', createSalesforceError('InvalidBatchState : Job is not Open', 400)],
    ['connection failure', createSalesforceError('The connection to Salesforce failed (ECONNRESET).', 502)],
  ])('keeps the Salesforce text of a %s, wrapped or not', async (_name, error) => {
    expect((await send(error)).body.message).toBe(error.message);
    expect((await send(new UserFacingError(error))).body.message).toBe(error.message);
  });

  it.each([
    [new UserFacingError('Your plan does not include this')],
    [new AuthError('Pending verification token')],
    [new StepUpAuthRequiredError('Please verify your identity to continue')],
    [new AuthenticationError('Unauthorized')],
    [new NotFoundError('An org with the provided id does not exist')],
    [new NotAllowedError('You are not allowed to assign the specified role')],
    [new ServiceUnavailableError('Unable to verify your session, please try again later')],
    [new multer.MulterError('LIMIT_FILE_SIZE')],
    [createError('invalid csrf token', { status: 403, expose: true })],
    [createError(ERROR_MESSAGES.SFDC_EXPIRED_TOKEN)],
    [createError('getaddrinfo ENOTFOUND acme.my.salesforce.com', { code: 'ENOTFOUND', syscall: 'getaddrinfo' })],
    [toKnownError(createError('getaddrinfo ENOTFOUND acme.my.salesforce.com', { code: 'ENOTFOUND', syscall: 'getaddrinfo' }))],
    // Shared libraries throw plain errors with text for the user, and createRoute wraps them
    [toKnownError(new Error('The total size of the files exceeds the maximum allowed size of 500 MB.'))],
    [toKnownError(new Error('Invalid SAML metadata: missing required fields'))],
    [toKnownError(getThrownError(() => new URL('not a url')))],
    [toKnownError(getThrownError(() => z.object({ jobId: z.string() }).parse({})))],
  ])('keeps the message of %s', async (error) => {
    expect((await send(error)).body.message).toBe(error.message);
  });

  it.each([
    [createError("Cannot read properties of undefined (reading 'id')")],
    [createError('connect ECONNREFUSED 10.0.0.1:5432', { code: 'ECONNREFUSED', syscall: 'connect' })],
    [createPgError('password authentication failed for user "app"')],
    [new Prisma.PrismaClientInitializationError("Can't reach database server at `db:5432`", '0.0.0')],
    [createError("ENAMETOOLONG: name too long, stat '/app/dist/x'", { status: 404, expose: true, syscall: 'stat' })],
    [createError('upstream detail', { status: 502, expose: false, data: { detail: 'internal' } })],
  ])('sends a generic message with the request id and no data for %s, and logs the error', async (error) => {
    const { body } = await send(error);

    expect(body).toEqual({ error: true, success: false, message: UNEXPECTED_ERROR_MESSAGE });
    expect(mocks.logger.error).toHaveBeenCalledWith(expect.objectContaining({ err: error }), expect.any(String));
  });

  it.each([
    [createPrismaError('Invalid `prisma.user.create()` invocation', 'P2002'), 'A record with the same unique field already exists.'],
    [createPrismaError('Invalid `prisma.user.update()` invocation', 'P2025'), 'The requested record does not exist.'],
    [createPrismaError('Invalid `prisma.user.findFirst()` invocation', 'P1001'), DATABASE_ERROR_MESSAGE],
    [new Prisma.PrismaClientValidationError('Argument `id` is missing', { clientVersion: '0.0.0' }), DATABASE_ERROR_MESSAGE],
  ])('sends the mapped message for %s, wrapped or not', async (error, message) => {
    expect((await send(error)).body.message).toBe(message);
    expect((await send(new UserFacingError(error))).body.message).toBe(message);
    expect((await send(new UserFacingError(new UserFacingError(error)))).body.message).toBe(message);
  });

  it.each([
    [createPgError('password authentication failed for user "app"')],
    [new Prisma.PrismaClientInitializationError("Can't reach database server at `db:5432`", '0.0.0')],
    [createError('connect ECONNREFUSED 10.0.0.1:5432', { code: 'ECONNREFUSED', syscall: 'connect' })],
    [createError('getaddrinfo ENOTFOUND db.internal', { code: 'ENOTFOUND', syscall: 'getaddrinfo' })],
    [createError('Connection terminated unexpectedly')],
    [createError('Connection terminated due to connection timeout')],
    [createError('timeout exceeded when trying to connect')],
    [new TypeError("Cannot read properties of undefined (reading 'id')")],
    [new ReferenceError('internalName is not defined')],
    [new RangeError('Invalid time value')],
    [getThrownError(() => JSON.parse('<html>'))],
    [createError("ENOENT: no such file or directory, open '/app/dist/x'", { code: 'ENOENT', syscall: 'open' })],
    [createError('read ECONNRESET', { code: 'ECONNRESET', syscall: 'read' })],
  ])('sends a generic message for a UserFacingError that wraps %s', async (error) => {
    expect((await send(new UserFacingError(error))).body.message).toBe(UNEXPECTED_ERROR_MESSAGE);
    expect((await send(new UserFacingError(new UserFacingError(error)))).body.message).toBe(UNEXPECTED_ERROR_MESSAGE);
  });
});

describe('client error message details', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('logs a wrapped database error with its original message above debug level', async () => {
    const { status } = await sendNormalResponse(new UserFacingError(createPgError('relation "foo" does not exist')));

    expect(status).toBe(400);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.objectContaining({ message: 'relation "foo" does not exist' }) }),
      '[RESPONSE][ERROR]',
    );
  });

  it('logs the original of a wrapped internal error above debug level, and keeps the status', async () => {
    const error = new TypeError('fetch failed', { cause: new Error('certificate has expired') });
    const { status } = await sendNormalResponse(new UserFacingError(error));

    expect(status).toBe(400);
    expect(mocks.logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: error }), '[RESPONSE][ERROR]');
  });

  it('leaves the request id out of the message when there is none', async () => {
    const { body } = await sendNormalResponse(new Error('internal detail'), {});

    expect(body.message).toBe('An unexpected error has occurred. Please try again or contact support.');
  });

  it('handles a thrown value that is not an error', async () => {
    const { body, status } = await sendNormalResponse('just a string');

    expect(status).toBe(500);
    expect(body.message).toBe(UNEXPECTED_ERROR_MESSAGE);
  });
});
