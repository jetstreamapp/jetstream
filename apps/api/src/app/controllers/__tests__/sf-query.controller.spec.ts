import { ApiConnection, type FetchResponse, getApiRequestFactoryFn } from '@jetstream/salesforce-api';
import { HTTP } from '@jetstream/shared/constants';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferredResponseMiddleware } from '../../utils/deferred-response.middleware';
import { routeDefinition } from '../sf-query.controller';

const { mockEnv, mockLogger } = vi.hoisted(() => ({
  mockEnv: { DEFERRED_RESPONSE_ENABLED: false, DEFERRED_RESPONSE_THRESHOLD_MS: 1, DEFERRED_RESPONSE_KEEPALIVE_MS: 25_000 },
  mockLogger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: mockEnv,
  logger: mockLogger,
  getLogger: () => mockLogger,
  errorTracker: { error: vi.fn(), warn: vi.fn(), critical: vi.fn(), info: vi.fn() },
  prisma: {},
}));

vi.mock('@jetstream/auth/server', () => ({
  AuthError: class AuthError extends Error {},
  ProviderNotAllowed: class ProviderNotAllowed extends Error {},
  StepUpAuthRequiredError: class StepUpAuthRequiredError extends Error {},
  createCSRFToken: vi.fn(),
  getCookieConfig: vi.fn(),
  getApiAddressFromReq: vi.fn(() => '127.0.0.1'),
}));

vi.mock('@jetstream/prisma', () => ({ isPrismaError: () => false, Prisma: {}, toTypedPrismaError: vi.fn() }));

vi.mock('../../db/salesforce-org.db', () => ({ findByUniqueId_UNSAFE: vi.fn(), updateOrg_UNSAFE: vi.fn() }));

const LAST_MODIFIED = 'Thu, 24 Dec 2026 19:11:14 GMT';
const LIMIT_INFO = { 'Sforce-Limit-Info': 'api-usage=183/15000' };

describe('describe routes', () => {
  const salesforceFetch = vi.fn<(url: string, options: { headers?: unknown }) => Promise<FetchResponse>>();
  let server: ReturnType<express.Express['listen']> | undefined;

  async function request(path: string, headers: Record<string, string> = {}) {
    const app = express();
    const jetstreamConn = new ApiConnection({
      apiRequestAdapter: getApiRequestFactoryFn(salesforceFetch),
      accessToken: 'test',
      apiVersion: '65.0',
      instanceUrl: 'https://test.my.salesforce.com',
      organizationId: '00D000000000001AAA',
      userId: '005000000000001AAA',
      logger: mockLogger,
    });
    app.use(
      (req, res, next) => {
        Object.assign(res.locals, { jetstreamConn, requestId: 'request-1' });
        (req as unknown as { session: object }).session = {};
        next();
      },
      deferredResponseMiddleware as unknown as express.RequestHandler,
    );
    app.get('/api/describe', routeDefinition.describe.controllerFn() as unknown as express.RequestHandler);
    app.get('/api/describe/:sobject', routeDefinition.describeSObject.controllerFn() as unknown as express.RequestHandler);
    server = app.listen(0);
    await new Promise((resolve) => server?.once('listening', resolve));
    return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers, signal: AbortSignal.timeout(5000) });
  }

  const getSentDate = () => new Headers(salesforceFetch.mock.calls[0][1].headers as HeadersInit).get('If-Modified-Since');
  const getConditionalLogs = () => mockLogger.info.mock.calls.filter(([, message]) => message === '[DESCRIBE][CONDITIONAL]');

  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.DEFERRED_RESPONSE_ENABLED = false;
    salesforceFetch.mockImplementation(
      async () => new Response('{"name":"Account"}', { headers: { 'Last-Modified': LAST_MODIFIED, ...LIMIT_INFO } }),
    );
  });

  afterEach(async () => {
    await new Promise((resolve) => server?.close(resolve));
    server = undefined;
  });

  it.each(['/api/describe', '/api/describe/Account'])('returns Last-Modified next to the data of %s', async (path) => {
    const response = await request(path);

    expect(await response.json()).toEqual({ data: { name: 'Account' }, lastModified: LAST_MODIFIED });
    expect(getSentDate()).toBeNull();
    expect(getConditionalLogs()).toEqual([]);
  });

  it.each([
    ['/api/describe', '/services/data/v65.0/sobjects', false],
    ['/api/describe/ApexClass?isTooling=true', '/services/data/v65.0/tooling/sobjects/ApexClass/describe', true],
  ])('answers with a 200 when %s has not changed', async (path, salesforcePath, isTooling) => {
    salesforceFetch.mockResolvedValue(new Response(null, { status: 304, headers: LIMIT_INFO }));

    const response = await request(path, { [HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE]: LAST_MODIFIED });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: {}, notModified: true });
    expect(new URL(salesforceFetch.mock.calls[0][0]).pathname).toBe(salesforcePath);
    expect(getSentDate()).toBe(LAST_MODIFIED);
    expect(getConditionalLogs()).toEqual([
      [{ notModified: true, isTooling, apiUsageCount: 183, apiUsageLimit: 15000 }, '[DESCRIBE][CONDITIONAL]'],
    ]);
  });

  it('logs when a conditional describe returned a new response', async () => {
    const response = await request('/api/describe/Account', { [HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE]: LAST_MODIFIED });

    expect(await response.json()).toEqual({ data: { name: 'Account' }, lastModified: LAST_MODIFIED });
    expect(getConditionalLogs()[0][0]).toMatchObject({ notModified: false });
  });

  it('ignores a date that cannot be parsed, and the standard header', async () => {
    await request('/api/describe/Account', {
      [HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE]: 'yesterday-ish',
      'If-Modified-Since': LAST_MODIFIED,
    });

    expect(getSentDate()).toBeNull();
  });

  it.each([
    ['not modified', () => new Response(null, { status: 304 }), { data: {}, notModified: true }],
    [
      'modified',
      () => new Response('{"name":"Account"}', { headers: { 'Last-Modified': LAST_MODIFIED } }),
      { data: { name: 'Account' }, lastModified: LAST_MODIFIED },
    ],
  ])('keeps the outcome in the body when the response was deferred and %s', async (_, createResponse, expectedBody) => {
    mockEnv.DEFERRED_RESPONSE_ENABLED = true;
    salesforceFetch.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return createResponse();
    });

    const response = await request('/api/describe/Account', { [HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE]: LAST_MODIFIED });

    expect(response.headers.get(HTTP.HEADERS.X_DEFERRED_RESPONSE)).toBe('1');
    expect(await response.json()).toEqual(expectedBody);
  });
});
