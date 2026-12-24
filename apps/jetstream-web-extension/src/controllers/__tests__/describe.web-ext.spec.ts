import { ApiConnection, type FetchResponse, getApiRequestFactoryFn } from '@jetstream/salesforce-api';
import { HTTP } from '@jetstream/shared/constants';
import { AxiosHeaders, InternalAxiosRequestConfig } from 'axios';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initApiClient } from '../../utils/api-client';
import { browserExtensionAxiosAdapter } from '../../utils/extension-axios-adapter';

vi.mock('webextension-polyfill', () => ({ default: {} }));
vi.mock('../../utils/api-client', () => ({ initApiClient: vi.fn() }));
vi.mock('../../utils/web-extension.utils', () => ({
  sendMessage: vi.fn(async () => ({ org: { uniqueId: 'org-1' }, sessionInfo: {} })),
}));

const LAST_MODIFIED = 'Thu, 24 Dec 2026 19:11:14 GMT';

/** Goes through the axios adapter, which has to carry the header from the app to the route */
describe('describe routes', () => {
  const salesforceFetch = vi.fn<(url: string, options: { headers?: unknown; cache?: string }) => Promise<FetchResponse>>();

  const request = (url: string, headers: Record<string, string> = {}) =>
    browserExtensionAxiosAdapter({
      url,
      method: 'get',
      params: { isTooling: false },
      headers: new AxiosHeaders({ [HTTP.HEADERS.X_SFDC_ID]: 'org-1', ...headers }),
    } as InternalAxiosRequestConfig);

  const getSentDate = () => new Headers(salesforceFetch.mock.calls[0][1].headers as HeadersInit).get('If-Modified-Since');

  beforeAll(() => {
    window.history.replaceState({}, '', '/app.html?host=test.my.salesforce.com');
  });

  beforeEach(() => {
    salesforceFetch.mockReset();
    salesforceFetch.mockResolvedValue(new Response('{"name":"Account"}', { headers: { 'Last-Modified': LAST_MODIFIED } }));
    vi.mocked(initApiClient).mockReturnValue(
      new ApiConnection({
        apiRequestAdapter: getApiRequestFactoryFn(salesforceFetch),
        accessToken: 'test',
        apiVersion: '65.0',
        instanceUrl: 'https://test.my.salesforce.com',
        organizationId: '00D000000000001AAA',
        userId: '005000000000001AAA',
        logger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      }),
    );
  });

  it.each(['/api/describe', '/api/describe/Account'])('returns Last-Modified next to the data of %s', async (url) => {
    const response = await request(url);

    expect(response.data).toEqual({ data: { name: 'Account' }, lastModified: LAST_MODIFIED });
    expect(getSentDate()).toBeNull();
  });

  it.each(['/api/describe', '/api/describe/Account'])('answers with a 200 when %s has not changed', async (url) => {
    salesforceFetch.mockResolvedValue(new Response(null, { status: 304 }));

    const response = await request(url, { [HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE]: LAST_MODIFIED });

    expect(response.status).toBe(200);
    expect(response.data).toEqual({ data: {}, notModified: true });
    expect(getSentDate()).toBe(LAST_MODIFIED);
    expect(salesforceFetch.mock.calls[0][1].cache).toBe('no-store');
  });
});
