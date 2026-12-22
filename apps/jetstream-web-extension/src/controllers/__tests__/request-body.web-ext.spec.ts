import type { ApiConnection } from '@jetstream/salesforce-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeDefinition as recordRoutes } from '../sf-record.web-ext.controller';
import { routeDefinition as userRoutes } from '../user.web-ext.controller';

vi.mock('webextension-polyfill', () => ({
  default: {
    storage: { sync: { get: vi.fn(async () => ({ authTokens: { accessToken: 'token' }, extIdentifier: { id: 'device' } })) } },
    runtime: { getManifest: () => ({ version: '1.0.0' }) },
  },
}));

const CONTENT_TYPE = 'multipart/form-data; boundary=abc';

/** Firefox does not implement `Request.body` */
function createFirefoxRequest(url: string, body: string) {
  const request = new Request(url, { method: 'POST', headers: { 'content-type': CONTENT_TYPE }, body });
  Object.defineProperty(request, 'body', { value: undefined });
  return request;
}

const decode = (body: unknown) => new TextDecoder().decode(body as ArrayBuffer);

describe('multipart requests without support for Request.body', () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}'));

  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends user feedback', async () => {
    const handler = userRoutes.sendUserFeedbackEmail.controllerFn();
    const response = await handler({ request: createFirefoxRequest('https://example.com/api/feedback', 'payload'), params: {} });

    expect(response.status).toBe(200);
    const [, init] = fetchMock.mock.calls[0];
    expect(decode(init.body)).toBe('payload');
    expect(init).not.toHaveProperty('duplex');
  });

  it('still rejects empty feedback', async () => {
    const handler = userRoutes.sendUserFeedbackEmail.controllerFn();
    const response = await handler({ request: createFirefoxRequest('https://example.com/api/feedback', ''), params: {} });

    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uploads record attachments', async () => {
    const manualRequest = vi.fn(async (_request: { body: unknown }, ..._args: unknown[]) => []);
    const handler = recordRoutes.binaryUpload.controllerFn();
    const response = await handler({
      request: createFirefoxRequest('https://example.com/api/record/upload?url=/composite/sobjects&method=POST', 'payload'),
      params: {},
      jetstreamConn: { request: { manualRequest } } as unknown as ApiConnection,
    });

    expect(response.status).toBe(200);
    expect(decode(manualRequest.mock.calls[0][0].body)).toBe('payload');
  });
});
