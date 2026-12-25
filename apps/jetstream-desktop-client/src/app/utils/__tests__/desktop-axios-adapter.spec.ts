import { HTTP } from '@jetstream/shared/constants';
import { AxiosHeaders, InternalAxiosRequestConfig } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopExtensionAxiosAdapter } from '../desktop-axios-adapter';

const LAST_MODIFIED = 'Thu, 24 Dec 2026 19:11:14 GMT';

describe('desktopExtensionAxiosAdapter', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it('passes the date of a conditional describe to the main process and its outcome back', async () => {
    const body = { data: {}, notModified: true };
    const request = vi.fn(async (_payload: { url: string; request: { headers: Record<string, string> } }) => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      body,
    }));
    Object.assign(window, { electronAPI: { request } });

    const response = await desktopExtensionAxiosAdapter({
      url: '/api/describe',
      method: 'get',
      headers: new AxiosHeaders({ [HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE]: LAST_MODIFIED }),
    } as InternalAxiosRequestConfig);

    const [{ url, request: sentRequest }] = request.mock.calls[0];
    expect(new Headers(sentRequest.headers).get(HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE)).toBe(LAST_MODIFIED);
    expect(url).not.toContain('2026');
    expect(response.data).toEqual(body);
  });
});
