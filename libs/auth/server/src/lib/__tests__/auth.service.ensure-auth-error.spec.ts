import * as oauth from 'oauth4webapi';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthError, InvalidCredentials, InvalidSession } from '../auth.errors';
import { ensureAuthError } from '../auth.service';

const loggerMock = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }));

vi.mock('@jetstream/api-config', () => ({
  ENV: {},
  getLogger: () => loggerMock,
  enrichRequestContext: vi.fn(),
  DbCacheProvider: class {},
}));

vi.mock('../auth.db.service', () => ({
  getTotpAuthenticationFactor: vi.fn(),
  findUserById_UNSAFE: vi.fn(),
  handleSignInOrRegistration: vi.fn(),
}));

function getLoggedError() {
  expect(loggerMock.error).toHaveBeenCalledTimes(1);
  const [{ err }, message] = loggerMock.error.mock.calls[0];
  expect(message).toBe('[AUTH][UNEXPECTED_ERROR]');
  return err;
}

describe('ensureAuthError', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns an AuthError unchanged without logging it as unexpected', () => {
    const error = new InvalidSession('expired');

    expect(ensureAuthError(error, new InvalidCredentials())).toBe(error);
    expect(loggerMock.error).not.toHaveBeenCalled();
    expect(loggerMock.warn).not.toHaveBeenCalled();
  });

  it('logs the original error but returns a generic one', () => {
    const error = Object.assign(new TypeError('"expectedNonce" argument must not be empty'), { code: 'ERR_INVALID_ARG_VALUE' });

    const result = ensureAuthError(error);

    expect(result).toBeInstanceOf(AuthError);
    expect(result.message).toBe('');
    expect(result.cause).toBeUndefined();
    expect(getLoggedError()).toMatchObject({
      type: 'TypeError',
      message: '"expectedNonce" argument must not be empty',
      code: 'ERR_INVALID_ARG_VALUE',
      stack: error.stack,
    });
  });

  it('logs the original error when a fallback is returned', () => {
    const fallback = new InvalidCredentials();

    expect(ensureAuthError(new Error('database is down'), fallback)).toBe(fallback);
    expect(getLoggedError().message).toBe('database is down');
  });

  it('logs the provider error code without the rest of the provider response', () => {
    ensureAuthError(
      new oauth.ResponseBodyError('server responded with an error in the response body', {
        cause: { error: 'invalid_client', error_description: 'secret-description', id_token: 'secret-token' },
        response: new Response(null, { status: 401 }),
      }),
    );

    const loggedError = getLoggedError();
    expect(loggedError.oauthError).toBe('invalid_client');
    expect(JSON.stringify(loggedError)).not.toContain('secret-');
  });

  it('logs the network error code from the cause', () => {
    ensureAuthError(new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) }));

    expect(getLoggedError()).toMatchObject({ message: 'fetch failed', causeCode: 'ECONNREFUSED' });
  });

  it('removes the values a database client error quotes from its message and stack', () => {
    const error = Object.assign(new Error('Value "secret-hash" cannot be encoded as pg/uuid@1\n  for parameter "secret-hash"'), {
      code: 'RUNTIME.ENCODE_FAILED',
      meta: { value: 'secret-hash' },
    });

    ensureAuthError(error);

    const loggedError = getLoggedError();
    expect(loggedError.message).toBe('Database client error RUNTIME.ENCODE_FAILED');
    expect(loggedError.code).toBe('RUNTIME.ENCODE_FAILED');
    expect(loggedError.stack).toMatch(/^\s+at /);
    expect(JSON.stringify(loggedError)).not.toContain('secret-hash');
  });

  it('removes the value a Postgres data exception echoes back', () => {
    const error = Object.assign(new Error('invalid input syntax for type uuid: "secret@example.com"'), {
      kind: 'sql_query',
      sqlState: '22P02',
      detail: 'secret@example.com',
    });

    ensureAuthError(error);

    const loggedError = getLoggedError();
    expect(loggedError).toMatchObject({ message: 'Database data exception 22P02', code: '22P02' });
    expect(JSON.stringify(loggedError)).not.toContain('secret');
  });

  it('logs which constraint a write violated without the duplicated values', () => {
    const error = Object.assign(new Error('duplicate key value violates unique constraint "User_email_key"'), {
      kind: 'sql_query',
      sqlState: '23505',
      constraint: 'User_email_key',
      detail: 'Key (email)=(secret@example.com) already exists.',
    });

    ensureAuthError(error);

    const loggedError = getLoggedError();
    expect(loggedError).toMatchObject({ code: '23505', constraint: 'User_email_key' });
    expect(JSON.stringify(loggedError)).not.toContain('secret');
  });

  it('does not log the value when something other than an Error is thrown', () => {
    expect(ensureAuthError('secret-value')).toBeInstanceOf(AuthError);
    expect(JSON.stringify(getLoggedError())).not.toContain('secret-value');
  });

  it('logs a sign in cancelled at the provider as a warning', () => {
    ensureAuthError(
      new oauth.AuthorizationResponseError('authorization response from the server is an error', {
        cause: new URLSearchParams({ error: 'access_denied' }),
      }),
    );

    expect(loggerMock.error).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.anything(), '[AUTH][PROVIDER_ACCESS_DENIED]');
  });

  it('logs a team OIDC sign in refused by the provider as a warning when the error is wrapped', () => {
    const providerError = new oauth.AuthorizationResponseError('authorization response from the server is an error', {
      cause: new URLSearchParams({ error: 'access_denied', error_description: 'secret-description' }),
    });

    ensureAuthError(new Error(`OIDC validation failed: ${providerError.message}`, { cause: providerError }));

    expect(loggerMock.error).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ oauthError: 'access_denied' }) },
      '[AUTH][PROVIDER_ACCESS_DENIED]',
    );
    expect(JSON.stringify(loggerMock.warn.mock.calls)).not.toContain('secret-');
  });

  it('logs the provider error code when the token endpoint error is wrapped', () => {
    const providerError = new oauth.ResponseBodyError('server responded with an error in the response body', {
      cause: { error: 'invalid_client', error_description: 'secret-description' },
      response: new Response(null, { status: 401 }),
    });

    ensureAuthError(new Error(`OIDC validation failed: ${providerError.message}`, { cause: providerError }));

    const loggedError = getLoggedError();
    expect(loggedError.oauthError).toBe('invalid_client');
    expect(JSON.stringify(loggedError)).not.toContain('secret-');
  });
});
