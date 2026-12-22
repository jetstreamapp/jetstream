import { ENV, logger } from '@jetstream/api-config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { oidcService } from '../oidc.service';

const userInfoRequestMock = vi.fn();
const processUserInfoResponseMock = vi.fn();

vi.mock('../sso-crypto.util', () => ({ decryptSecret: (value: string) => value }));

// Mock oauth4webapi dynamic import
vi.mock('oauth4webapi', async () => {
  const actual = await vi.importActual<typeof import('oauth4webapi')>('oauth4webapi');
  return {
    ...actual,
    generateRandomCodeVerifier: () => 'verifier-1234567890',
    calculatePKCECodeChallenge: async () => 'challenge-abc',
    generateRandomState: () => 'state-123',
    generateRandomNonce: () => 'nonce-123',
    discoveryRequest: vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            issuer: 'https://issuer.test',
            authorization_endpoint: 'https://issuer.test/auth',
            token_endpoint: 'https://issuer.test/token',
            jwks_uri: 'https://issuer.test/jwks',
          }),
          { status: 200 },
        ),
    ),
    processDiscoveryResponse: vi.fn(async (_issuer, res) => {
      const json = await res.json();
      return {
        issuer: json.issuer,
        authorization_endpoint: json.authorization_endpoint,
        token_endpoint: json.token_endpoint,
        jwks_uri: json.jwks_uri,
      } as any;
    }),
    userInfoRequest: (...args: unknown[]) => userInfoRequestMock(...args),
    processUserInfoResponse: (...args: unknown[]) => processUserInfoResponseMock(...args),
  };
});

const baseConfig = {
  issuer: 'https://issuer.test',
  clientId: 'client-123',
  clientSecret: 'secret',
  authorizationEndpoint: 'https://issuer.test/auth',
  tokenEndpoint: 'https://issuer.test/token',
  jwksUri: 'https://issuer.test/jwks',
  scopes: ['openid', 'email'],
  responseType: 'code',
  attributeMapping: { email: 'email' },
  name: 'Test',
  id: '1',
  loginConfigId: 'team',
  userinfoEndpoint: null,
  endSessionEndpoint: null,
  createdAt: new Date(),
  updatedAt: new Date(),
} as any;

const attributeMapping = { email: 'email' };

describe('oidcService', () => {
  const originalAllowLocalSsoIdp = ENV.ALLOW_LOCAL_SSO_IDP;

  beforeEach(() => {
    vi.clearAllMocks();
    (ENV as { ALLOW_LOCAL_SSO_IDP: boolean }).ALLOW_LOCAL_SSO_IDP = false;
  });

  afterEach(() => {
    (ENV as { ALLOW_LOCAL_SSO_IDP: boolean }).ALLOW_LOCAL_SSO_IDP = originalAllowLocalSsoIdp;
  });

  it('caches discovery results per issuer', async () => {
    const first = await oidcService.discoverOidcConfiguration('https://issuer.test');
    const second = await oidcService.discoverOidcConfiguration('https://issuer.test');

    expect(first).toBe(second); // same cached object
  });

  it('produces auth URL with PKCE parameters', async () => {
    const { url, codeVerifier, state, nonce } = await oidcService.getAuthorizationUrl(baseConfig, 'team-1');

    const parsed = new URL(url);
    expect(parsed.searchParams.get('client_id')).toBe('client-123');
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('code_challenge')).toBeTruthy();
    expect(codeVerifier.length).toBeGreaterThan(10);
    expect(state.length).toBeGreaterThan(5);
    expect(nonce.length).toBeGreaterThan(5);
  });

  describe('getDiscoveredConfigForSaving', () => {
    it('maps the discovered endpoints for a complete discovery document', async () => {
      const discovered = await oidcService.getDiscoveredConfigForSaving('https://issuer.test');

      expect(discovered.authorizationEndpoint).toBe('https://issuer.test/auth');
      expect(discovered.tokenEndpoint).toBe('https://issuer.test/token');
      expect(discovered.jwksUri).toBe('https://issuer.test/jwks');
    });

    it('throws naming the missing endpoints when the discovery document is incomplete', async () => {
      // A reachable but incomplete document parses fine (oauth4webapi only guarantees `issuer`), so
      // guard the required endpoints here rather than letting `undefined` reach the DB as an opaque 500.
      const oauth = await import('oauth4webapi');
      (oauth.discoveryRequest as any).mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issuer: 'https://issuer-incomplete.test',
            authorization_endpoint: 'https://issuer-incomplete.test/auth',
            // token_endpoint + jwks_uri intentionally omitted
          }),
          { status: 200 },
        ),
      );
      (oauth.processDiscoveryResponse as any).mockImplementationOnce(async (_issuer: unknown, res: Response) => {
        const json = await res.json();
        return {
          issuer: json.issuer,
          authorization_endpoint: json.authorization_endpoint,
          token_endpoint: json.token_endpoint,
          jwks_uri: json.jwks_uri,
        } as any;
      });

      await expect(oidcService.getDiscoveredConfigForSaving('https://issuer-incomplete.test')).rejects.toThrow(
        /missing required endpoint\(s\): token_endpoint, jwks_uri/i,
      );
    });

    it('rejects a discovery document whose authorization endpoint is not a web URL', async () => {
      const oauth = await import('oauth4webapi');
      (oauth.processDiscoveryResponse as any).mockImplementationOnce(async () => ({
        issuer: 'https://issuer-script.test',
        authorization_endpoint: 'javascript:alert(1)//',
        token_endpoint: 'https://issuer-script.test/token',
        jwks_uri: 'https://issuer-script.test/jwks',
      }));

      await expect(oidcService.getDiscoveredConfigForSaving('https://issuer-script.test')).rejects.toThrow(
        /authorization endpoint must be an https URL/,
      );
    });
  });

  it('refuses to build an authorization URL from an endpoint that is not a web URL', async () => {
    const oauth = await import('oauth4webapi');
    (oauth.processDiscoveryResponse as any).mockImplementationOnce(async () => ({
      issuer: 'https://issuer-script-login.test',
      authorization_endpoint: 'javascript:alert(1)//',
      token_endpoint: 'https://issuer-script-login.test/token',
      jwks_uri: 'https://issuer-script-login.test/jwks',
    }));

    await expect(
      oidcService.getAuthorizationUrl(
        { issuer: 'https://issuer-script-login.test', clientId: 'client', scopes: ['openid'] } as any,
        'team-1',
      ),
    ).rejects.toThrow(/must be an https URL/);
  });

  it('rejects an http:// authorization endpoint at runtime when ALLOW_LOCAL_SSO_IDP is disabled', async () => {
    const oauth = await import('oauth4webapi');
    (oauth.processDiscoveryResponse as any).mockImplementationOnce(async () => ({
      issuer: 'https://issuer-http-login.test',
      authorization_endpoint: 'http://issuer-http-login.test/auth',
      token_endpoint: 'https://issuer-http-login.test/token',
      jwks_uri: 'https://issuer-http-login.test/jwks',
    }));

    await expect(
      oidcService.getAuthorizationUrl(
        { issuer: 'https://issuer-http-login.test', clientId: 'client', scopes: ['openid'] } as any,
        'team-1',
      ),
    ).rejects.toThrow(/must be an https URL/);
  });

  it('allows an http:// authorization endpoint at runtime when ALLOW_LOCAL_SSO_IDP is enabled', async () => {
    (ENV as { ALLOW_LOCAL_SSO_IDP: boolean }).ALLOW_LOCAL_SSO_IDP = true;
    const oauth = await import('oauth4webapi');
    (oauth.processDiscoveryResponse as any).mockImplementationOnce(async () => ({
      issuer: 'http://127.0.0.1:4000',
      authorization_endpoint: 'http://127.0.0.1:4000/auth',
      token_endpoint: 'http://127.0.0.1:4000/token',
      jwks_uri: 'http://127.0.0.1:4000/jwks',
    }));

    const result = await oidcService.getAuthorizationUrl(
      { issuer: 'http://127.0.0.1:4000', clientId: 'client', scopes: ['openid'] } as any,
      'team-1',
    );
    expect(new URL(result.url).origin).toBe('http://127.0.0.1:4000');
  });

  it('logs only safe fields when the provider refuses the sign in', async () => {
    const loggerErrorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const callbackUrl = new URL('https://jetstream.test/callback?state=state-123&error=access_denied&error_description=secret-description');

    await expect(oidcService.validateOidcCallback(baseConfig, 'team-1', callbackUrl, 'state-123', 'verifier')).rejects.toThrow(
      /^OIDC validation failed/,
    );

    expect(loggerErrorSpy).toHaveBeenCalledWith(
      { err: expect.objectContaining({ oauthError: 'access_denied' }), teamId: 'team-1' },
      'OIDC callback validation failed',
    );
    expect(JSON.stringify(loggerErrorSpy.mock.calls)).not.toContain('secret-');
    loggerErrorSpy.mockRestore();
  });

  describe('extractUserInfo claim type safety', () => {
    it('rejects non-string or array email claims cleanly without TypeError', async () => {
      for (const badEmail of [['user@example.com'], 12345, { value: 'user@example.com' }, true, '   ']) {
        const claims = { sub: 'user-abc', email: badEmail, email_verified: true } as any;
        await expect(oidcService.extractUserInfo(baseConfig, claims, undefined, attributeMapping)).rejects.toThrow(
          /Email not found in OIDC claims/,
        );
      }
    });

    it('ignores non-string optional profile claims instead of propagating invalid types', async () => {
      const claims = {
        sub: 'user-abc',
        email: 'user@example.com',
        preferred_username: ['array-username'],
        given_name: 42,
        family_name: { last: 'Doe' },
        email_verified: true,
      } as any;

      const userInfo = await oidcService.extractUserInfo(baseConfig, claims, undefined, attributeMapping);
      expect(userInfo).toEqual({
        email: 'user@example.com',
        userName: 'user@example.com',
        firstName: undefined,
        lastName: undefined,
        subject: 'user-abc',
      });
    });
  });

  describe('extractUserInfo email_verified handling', () => {
    beforeEach(() => {
      userInfoRequestMock.mockReset();
      processUserInfoResponseMock.mockReset();
    });

    it('accepts claims when email_verified is true', async () => {
      const claims = {
        sub: 'user-abc',
        email: 'user@example.com',
        email_verified: true,
      } as any;

      const userInfo = await oidcService.extractUserInfo(baseConfig, claims, undefined, attributeMapping);
      expect(userInfo.email).toBe('user@example.com');
      expect(userInfo.subject).toBe('user-abc');
    });

    it('accepts claims when email_verified is missing (Azure AD workforce case)', async () => {
      const claims = {
        sub: 'user-abc',
        email: 'user@contoso.com',
        // email_verified intentionally omitted — Entra ID / Azure AD workforce does not send it
      } as any;

      const userInfo = await oidcService.extractUserInfo(baseConfig, claims, undefined, attributeMapping);
      expect(userInfo.email).toBe('user@contoso.com');
    });

    it.each(['false', 'FALSE', ' false '])('rejects login when email_verified is the string %j', async (value) => {
      const claims = { sub: 'user-abc', email: 'user@example.com', email_verified: value } as any;

      await expect(oidcService.extractUserInfo(baseConfig, claims, undefined, attributeMapping)).rejects.toThrow(
        /email address as unverified/i,
      );
    });

    it.each([0, '0', 'no', '', {}, []])(
      'rejects login when email_verified is sent as %j, which is not an affirmative value',
      async (value) => {
        const claims = { sub: 'user-abc', email: 'user@example.com', email_verified: value } as any;

        await expect(oidcService.extractUserInfo(baseConfig, claims, undefined, attributeMapping)).rejects.toThrow(
          /email address as unverified/i,
        );
      },
    );

    it.each([true, 'true', 'TRUE', ' true ', null])('accepts email_verified sent as %j', async (value) => {
      const claims = { sub: 'user-abc', email: 'user@example.com', email_verified: value } as any;

      const userInfo = await oidcService.extractUserInfo(baseConfig, claims, undefined, attributeMapping);
      expect(userInfo.email).toBe('user@example.com');
    });

    it('rejects login when ID token email_verified is explicitly false', async () => {
      const claims = {
        sub: 'user-abc',
        email: 'user@example.com',
        email_verified: false,
      } as any;

      await expect(oidcService.extractUserInfo(baseConfig, claims, undefined, attributeMapping)).rejects.toThrow(
        /email address as unverified/i,
      );
    });

    it('rejects when userinfo endpoint returns email_verified=false even if ID token had true', async () => {
      // Userinfo merges AFTER the ID token; the userinfo value wins (most-current authoritative view).
      userInfoRequestMock.mockResolvedValue(new Response('{}', { status: 200 }));
      processUserInfoResponseMock.mockResolvedValue({
        email: 'user@example.com',
        email_verified: false,
      });

      const configWithUserinfo = { ...baseConfig, userinfoEndpoint: 'https://issuer.test/userinfo' };
      // Seed discovery cache with a userinfo_endpoint so extractUserInfo fetches it.
      const oauth = await import('oauth4webapi');
      (oauth.discoveryRequest as any).mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issuer: 'https://issuer.test',
            authorization_endpoint: 'https://issuer.test/auth',
            token_endpoint: 'https://issuer.test/token',
            jwks_uri: 'https://issuer.test/jwks',
            userinfo_endpoint: 'https://issuer.test/userinfo',
          }),
          { status: 200 },
        ),
      );
      (oauth.processDiscoveryResponse as any).mockImplementationOnce(async (_issuer: unknown, res: Response) => {
        const json = await res.json();
        return {
          issuer: json.issuer,
          authorization_endpoint: json.authorization_endpoint,
          token_endpoint: json.token_endpoint,
          jwks_uri: json.jwks_uri,
          userinfo_endpoint: json.userinfo_endpoint,
        } as any;
      });
      // Bust the discovery cache by using a fresh issuer URL.
      const freshConfig = { ...configWithUserinfo, issuer: 'https://issuer-userinfo-false.test' };

      const claims = {
        sub: 'user-abc',
        email: 'user@example.com',
        email_verified: true,
      } as any;

      await expect(oidcService.extractUserInfo(freshConfig, claims, 'access-token', attributeMapping)).rejects.toThrow(
        /email address as unverified/i,
      );
    });
  });
});
