import { ApiConnection, type FetchResponse, getApiRequestFactoryFn } from '@jetstream/salesforce-api';
import { HTTP } from '@jetstream/shared/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopRoutes } from '../desktop.routes';

vi.mock('electron-log', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('electron', () => ({ app: { getPath: vi.fn() }, shell: {}, net: {} }));
vi.mock('../../config/environment', () => ({ ENV: {} }));
vi.mock('../../services/persistence.service', () => ({}));

const LAST_MODIFIED = 'Thu, 24 Dec 2026 19:11:14 GMT';

describe('describe routes', () => {
  const salesforceFetch = vi.fn<(url: string, options: { headers?: unknown }) => Promise<FetchResponse>>();

  async function request(path: string, headers: Record<string, string> = {}) {
    const url = new URL(`app://jetstream${path}`);
    const route = desktopRoutes.match('GET', url.pathname);
    if (!route) {
      throw new Error(`No route for ${path}`);
    }
    const jetstreamConn = new ApiConnection({
      apiRequestAdapter: getApiRequestFactoryFn(salesforceFetch),
      accessToken: 'test',
      apiVersion: '65.0',
      instanceUrl: 'https://test.my.salesforce.com',
      organizationId: '00D000000000001AAA',
      userId: '005000000000001AAA',
      logger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    return route.handler({ request: new Request(url, { headers }), params: route.params, jetstreamConn });
  }

  const getSentDate = () => new Headers(salesforceFetch.mock.calls[0][1].headers as HeadersInit).get('If-Modified-Since');

  beforeEach(() => {
    vi.resetAllMocks();
    salesforceFetch.mockResolvedValue(new Response('{"name":"Account"}', { headers: { 'Last-Modified': LAST_MODIFIED } }));
  });

  it.each(['/api/describe', '/api/describe/Account'])('returns Last-Modified next to the data of %s', async (path) => {
    const response = await request(path);

    expect(await response.json()).toEqual({ data: { name: 'Account' }, lastModified: LAST_MODIFIED });
    expect(getSentDate()).toBeNull();
  });

  it.each(['/api/describe', '/api/describe/Account'])('answers with a 200 when %s has not changed', async (path) => {
    salesforceFetch.mockResolvedValue(new Response(null, { status: 304 }));

    const response = await request(path, { [HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE]: LAST_MODIFIED });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: {}, notModified: true });
    expect(getSentDate()).toBe(LAST_MODIFIED);
  });

  it('ignores a date that cannot be parsed', async () => {
    await request('/api/describe/Account', { [HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE]: 'invalid' });

    expect(getSentDate()).toBeNull();
  });
});
