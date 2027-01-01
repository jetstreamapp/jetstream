import { net } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { logout, verifyAuthToken } from '../api.service';

vi.mock('electron', () => ({
  app: { getVersion: vi.fn(() => '1.0.0') },
  net: { fetch: vi.fn() },
}));

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../config/environment', () => ({ ENV: { SERVER_URL: 'https://server.test' } }));
vi.mock('../../utils/request-headers.utils', () => ({
  getDesktopRequestHeaders: vi.fn(() => ({ headers: {}, requestId: 'request-1' })),
}));

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * handleCheckAuthEvent signs the user out on any failure without `networkError`, so only a 401 may come back without it
 */
describe('verifyAuthToken', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports a rejected session from the auth middleware as final', async () => {
    vi.mocked(net.fetch).mockResolvedValue(jsonResponse(401, { error: true, success: false, message: 'Unauthorized' }));

    const result = await verifyAuthToken({ accessToken: 'token', deviceId: 'device-1' });

    expect(result).toEqual({ success: false, error: 'Your session is no longer valid. Please sign in again.' });
    expect(result).not.toHaveProperty('networkError');
  });

  it('reports a rejected session from the verify controller as final', async () => {
    vi.mocked(net.fetch).mockResolvedValue(jsonResponse(401, { data: { success: false, error: 'Invalid session' } }));

    const result = await verifyAuthToken({ accessToken: 'token', deviceId: 'device-1' });

    expect(result).toEqual({ success: false, error: 'Invalid session' });
  });

  it('reports a temporary server failure as a network error so the session is kept', async () => {
    vi.mocked(net.fetch).mockResolvedValue(
      jsonResponse(503, { data: { success: false, error: 'Unable to verify your session, please try again later' } }),
    );

    const result = await verifyAuthToken({ accessToken: 'token', deviceId: 'device-1' });

    expect(result).toEqual({ success: false, networkError: true, error: 'Unable to verify your session, please try again later' });
  });

  it.each([500, 429])('reports a %s from the API error handler as a network error so the session is kept', async (status) => {
    vi.mocked(net.fetch).mockResolvedValue(jsonResponse(status, { error: true, success: false, message: 'Something went wrong' }));

    const result = await verifyAuthToken({ accessToken: 'token', deviceId: 'device-1' });

    expect(result).toEqual(expect.objectContaining({ success: false, networkError: true }));
  });

  describe('a 401 whose body is not a JSON rejection', () => {
    function textResponse(status: number, body: string, contentType: string) {
      return new Response(body, { status, headers: { 'content-type': contentType } });
    }

    it.each([
      ['an empty body', textResponse(401, '', 'text/plain')],
      ['an HTML error page', textResponse(401, '<html><body>Unauthorized</body></html>', 'text/html')],
      ['JSON that does not parse', textResponse(401, '{"data": {"success": fals', 'application/json')],
      ['a malformed JSON rejection', jsonResponse(401, { data: { error: 'unexpected response' } })],
      ['an empty JSON response', textResponse(401, '', 'application/json')],
    ])('still rejects the session for %s', async (_description, response) => {
      vi.mocked(net.fetch).mockResolvedValue(response);

      const result = await verifyAuthToken({ accessToken: 'token', deviceId: 'device-1' });

      expect(result).toEqual({ success: false, error: 'Your session is no longer valid. Please sign in again.' });
      expect(result).not.toHaveProperty('networkError');
    });

    it.each([
      ['a 502 HTML page from a gateway', textResponse(502, '<html>Bad gateway</html>', 'text/html')],
      ['a 503 with an empty body', textResponse(503, '', 'text/plain')],
      ['a 200 HTML page from a captive portal', textResponse(200, '<html>Welcome</html>', 'text/html')],
      ['a 500 with malformed JSON', textResponse(500, '{"data":', 'application/json')],
    ])('keeps the session for %s', async (_description, response) => {
      vi.mocked(net.fetch).mockResolvedValue(response);

      const result = await verifyAuthToken({ accessToken: 'token', deviceId: 'device-1' });

      expect(result).toEqual(expect.objectContaining({ success: false, networkError: true }));
    });
  });

  it('refuses redirects and keeps the session when one is attempted', async () => {
    // What net.fetch does with `redirect: 'error'` when the response is a redirect
    vi.mocked(net.fetch).mockImplementation(async (_url, options) => {
      if (options?.redirect === 'error') {
        throw new Error("Attempted to redirect, but redirect policy was 'error'");
      }
      return jsonResponse(401, { data: { success: false, error: 'login required' } });
    });

    const result = await verifyAuthToken({ accessToken: 'token', deviceId: 'device-1' });

    expect(result).toEqual(expect.objectContaining({ success: false, networkError: true }));
  });
});

describe('logout', () => {
  it('refuses redirects', async () => {
    vi.mocked(net.fetch).mockResolvedValue(jsonResponse(200, { data: { success: true } }));

    await expect(logout({ accessToken: 'token', deviceId: 'device-1' })).resolves.toEqual({ success: true });

    expect(net.fetch).toHaveBeenCalledWith(
      'https://server.test/desktop-app/auth/logout',
      expect.objectContaining({ method: 'DELETE', redirect: 'error' }),
    );
  });
});
