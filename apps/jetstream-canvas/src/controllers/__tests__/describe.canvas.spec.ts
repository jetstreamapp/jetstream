import { HTTP } from '@jetstream/shared/constants';
import { AxiosHeaders, InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canvasAppAxiosAdapter } from '../../utils/canvas-axios-adapter';

vi.mock('../../utils/canvas.utils', () => ({ getCanvasOrg: () => ({ uniqueId: 'org-1' }) }));

const LAST_MODIFIED = 'Thu, 24 Dec 2026 19:11:14 GMT';

interface AjaxSettings {
  headers: Record<string, string>;
  success: (response: unknown) => void;
}

/** Goes through the axios adapter and the Canvas SDK transport, which both have to carry the headers */
describe('describe routes', () => {
  const ajax = vi.fn<(url: string, settings: AjaxSettings) => void>();

  const respondWith = (response: Record<string, unknown>) => ajax.mockImplementation((_url, { success }) => success(response));

  const request = (url: string, headers: Record<string, string> = {}) =>
    canvasAppAxiosAdapter({
      url,
      method: 'get',
      params: { isTooling: false },
      headers: new AxiosHeaders({ [HTTP.HEADERS.X_SFDC_ID]: 'org-1', ...headers }),
    } as InternalAxiosRequestConfig);

  beforeEach(() => {
    ajax.mockReset();
    const sr = {
      client: { oauthToken: 'test', instanceUrl: 'https://test.my.salesforce.com' },
      context: { environment: { version: { api: '65.0' } } },
    };
    vi.stubGlobal('sr', sr);
    vi.stubGlobal('Sfdc', { canvas: { client: { ajax } } });
    Object.assign(window, { sr, Sfdc: { canvas: { client: { ajax } } } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['/api/describe', '/api/describe/Account'])('returns Last-Modified next to the data of %s', async (url) => {
    respondWith({ status: 200, statusText: 'OK', payload: { name: 'Account' }, responseHeaders: `Last-Modified: ${LAST_MODIFIED}\r\n` });

    const response = await request(url);

    expect(response.data).toEqual({ data: { name: 'Account' }, lastModified: LAST_MODIFIED });
    expect(ajax.mock.calls[0][1].headers).not.toHaveProperty('If-Modified-Since');
  });

  it('leaves out Last-Modified when the SDK does not pass on response headers', async () => {
    respondWith({ status: 200, statusText: 'OK', payload: { name: 'Account' } });

    expect((await request('/api/describe/Account')).data).toEqual({ data: { name: 'Account' } });
  });

  it.each(['/api/describe', '/api/describe/Account'])('answers with a 200 when %s has not changed', async (url) => {
    respondWith({ status: 304, statusText: 'Not Modified', payload: '' });

    const response = await request(url, { [HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE]: LAST_MODIFIED });

    expect(response.status).toBe(200);
    expect(response.data).toEqual({ data: {}, notModified: true });
    expect(ajax.mock.calls[0][1].headers['If-Modified-Since']).toBe(LAST_MODIFIED);
  });
});
