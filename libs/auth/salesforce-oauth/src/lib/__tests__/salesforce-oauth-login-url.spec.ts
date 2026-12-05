/**
 * The login url decides where the authorization code, and the client secret that accompanies it, are sent.
 * Callers validate it, but it can also arrive from somewhere that was written before they did (a Canvas OAuth
 * state has no expiry), so these tests lock in that the rule is applied where the endpoints are built.
 */
import { createHmac } from 'node:crypto';
import { authorizationCodeGrantRequest, userInfoRequest } from 'oauth4webapi';
import {
  salesforceCanvasOauthCallback,
  SalesforceCanvasOauthInit,
  salesforceOauthCallback,
  salesforceOauthExchangeScratchOrgAuthCode,
  salesforceOauthInit,
} from '../salesforce-oauth';

vi.mock('oauth4webapi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('oauth4webapi')>()),
  authorizationCodeGrantRequest: vi.fn(),
  userInfoRequest: vi.fn(),
}));

const CLIENT = { clientId: 'test-client-id', clientSecret: 'test-client-secret', redirectUri: 'https://example.com/callback' };
const IDENTITY_URL = 'https://login.salesforce.com/id/00D6g000008KX1jEAG/0056g000001yApbAAE';

const UNSAFE_LOGIN_URLS = [
  'http://login.salesforce.com',
  'https://login.salesforce.com:8443',
  'https://user:pass@acme.my.salesforce.com',
  'https://salesforce.com.evil.example',
  'https://evil.example/.salesforce.com',
  'not a url',
];

/** A Canvas state in the format `SalesforceCanvasOauthInit` issues, for a login url it would no longer be given */
function signCanvasState(loginUrl: string) {
  const payload = JSON.stringify({ originalState: 'original-state', code_verifier: 'code-verifier', nonce: 'nonce', loginUrl });
  const signature = createHmac('sha256', CLIENT.clientSecret).update(payload).digest('base64');
  return Buffer.from(JSON.stringify({ payload, signature })).toString('base64');
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

describe('login url enforcement', () => {
  beforeEach(() => {
    vi.mocked(authorizationCodeGrantRequest).mockReset();
    vi.mocked(userInfoRequest).mockReset();
    vi.mocked(authorizationCodeGrantRequest).mockResolvedValue(
      jsonResponse({ access_token: 'test-access_token', refresh_token: 'test-refresh_token', id: IDENTITY_URL, token_type: 'bearer' }),
    );
    vi.mocked(userInfoRequest).mockResolvedValue(jsonResponse({ sub: IDENTITY_URL, user_id: 'test-user-id' }));
  });

  describe('salesforceCanvasOauthCallback', () => {
    it.each(UNSAFE_LOGIN_URLS)('refuses an already-issued state for %s without contacting it', async (loginUrl) => {
      const state = signCanvasState(loginUrl);

      await expect(salesforceCanvasOauthCallback(CLIENT, new URLSearchParams({ code: 'test-code', state }), state)).rejects.toThrow(
        'Invalid Salesforce login URL',
      );
      expect(authorizationCodeGrantRequest).not.toHaveBeenCalled();
    });

    it('sends the code to the origin of an already-issued state that carries a path', async () => {
      const state = signCanvasState('https://acme.my.salesforce.com/some/path?query=1#hash');

      await salesforceCanvasOauthCallback(CLIENT, new URLSearchParams({ code: 'test-code', state }), state);

      const [authServer] = vi.mocked(authorizationCodeGrantRequest).mock.calls[0];
      expect(authServer.token_endpoint).toBe('https://acme.my.salesforce.com/services/oauth2/token');
      expect(authServer.userinfo_endpoint).toBe('https://acme.my.salesforce.com/services/oauth2/userinfo');
      expect(authServer.issuer).toBe('https://acme.my.salesforce.com');
    });

    it('completes the flow for a state issued by SalesforceCanvasOauthInit', async () => {
      const { authorizationUrl } = await SalesforceCanvasOauthInit({ ...CLIENT, loginUrl: 'https://acme--uat.sandbox.my.salesforce.com' });
      const state = authorizationUrl.searchParams.get('state') as string;

      const result = await salesforceCanvasOauthCallback(CLIENT, new URLSearchParams({ code: 'test-code', state }), state);

      expect(result.access_token).toBe('test-access_token');
      const [authServer] = vi.mocked(authorizationCodeGrantRequest).mock.calls[0];
      expect(authServer.token_endpoint).toBe('https://acme--uat.sandbox.my.salesforce.com/services/oauth2/token');
    });
  });

  describe('salesforceOauthInit', () => {
    it.each(UNSAFE_LOGIN_URLS)('refuses %s', async (loginUrl) => {
      await expect(salesforceOauthInit({ ...CLIENT, loginUrl })).rejects.toThrow('Invalid Salesforce login URL');
    });

    // Every shape the web app, the desktop app and reconnecting an org by its instance url send
    it.each([
      ['https://login.salesforce.com', 'https://login.salesforce.com'],
      ['https://test.salesforce.com', 'https://test.salesforce.com'],
      ['https://welcome.salesforce.com', 'https://welcome.salesforce.com'],
      ['https://prerellogin.pre.salesforce.com', 'https://prerellogin.pre.salesforce.com'],
      ['https://acme.my.salesforce.com', 'https://acme.my.salesforce.com'],
      ['https://acme--uat.sandbox.my.salesforce.com', 'https://acme--uat.sandbox.my.salesforce.com'],
      ['https://Acme.my.salesforce.com', 'https://acme.my.salesforce.com'],
      ['https://acme.my.salesforce.com/', 'https://acme.my.salesforce.com'],
      ['https://na1.salesforce.com', 'https://na1.salesforce.com'],
    ])('authorizes %s against %s', async (loginUrl, expectedOrigin) => {
      const { authorizationUrl } = await salesforceOauthInit({ ...CLIENT, loginUrl });

      expect(`${authorizationUrl.origin}${authorizationUrl.pathname}`).toBe(`${expectedOrigin}/services/oauth2/authorize`);
    });
  });

  describe('salesforceOauthCallback', () => {
    it.each(UNSAFE_LOGIN_URLS)('refuses %s without contacting it', async (loginUrl) => {
      await expect(
        salesforceOauthCallback({ ...CLIENT, loginUrl }, new URLSearchParams({ code: 'test-code', state: 'state' }), {
          code_verifier: 'code-verifier',
          nonce: 'nonce',
          state: 'state',
        }),
      ).rejects.toThrow('Invalid Salesforce login URL');
      expect(authorizationCodeGrantRequest).not.toHaveBeenCalled();
    });
  });

  describe('salesforceOauthExchangeScratchOrgAuthCode', () => {
    it.each(UNSAFE_LOGIN_URLS)('refuses %s without contacting it', async (loginUrl) => {
      const fetchFn = vi.fn();

      await expect(salesforceOauthExchangeScratchOrgAuthCode({ ...CLIENT, loginUrl, authCode: 'auth-code', fetchFn })).rejects.toThrow(
        'Invalid Salesforce login URL',
      );
      expect(fetchFn).not.toHaveBeenCalled();
    });
  });
});
