import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { salesforceOauthRevoke } from '../salesforce-oauth';

const CLIENT = { clientId: 'test-client-id', clientSecret: 'test-client-secret', loginUrl: 'https://acme.my.salesforce.com' };

describe('salesforceOauthRevoke', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts the refresh token to the revocation endpoint of the org as the app that issued it', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));

    await salesforceOauthRevoke(CLIENT, 'refresh-token');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://acme.my.salesforce.com/services/oauth2/revoke');
    expect(init?.method).toBe('POST');
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
      token: 'refresh-token',
      token_type_hint: 'refresh_token',
      client_id: CLIENT.clientId,
      client_secret: CLIENT.clientSecret,
    });
  });

  it('rejects when Salesforce refuses the revocation', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'unsupported_token_type', error_description: 'this token cannot be revoked' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(salesforceOauthRevoke(CLIENT, 'refresh-token')).rejects.toThrow();
  });

  it('refuses to send the token anywhere that is not a Salesforce host', async () => {
    await expect(salesforceOauthRevoke({ ...CLIENT, loginUrl: 'https://evil.example' }, 'refresh-token')).rejects.toThrow(
      'Invalid Salesforce login URL',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
