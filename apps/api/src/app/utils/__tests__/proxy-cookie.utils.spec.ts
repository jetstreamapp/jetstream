import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizePlatformEventSetCookie, PROXIED_COOKIE_PREFIX, buildSalesforceCookieHeader } from '../proxy-cookie.utils';

const apiConfigMock = vi.hoisted(() => ({
  ENV: {
    JETSTREAM_SERVER_URL: 'https://staging.jetstream-app.com',
    USE_SECURE_COOKIES: false,
  },
}));

vi.mock('@jetstream/api-config', () => apiConfigMock);

describe('normalizePlatformEventSetCookie', () => {
  beforeEach(() => {
    apiConfigMock.ENV.JETSTREAM_SERVER_URL = 'https://staging.jetstream-app.com';
    apiConfigMock.ENV.USE_SECURE_COOKIES = false;
  });

  it('rewrites path and adds explicit Secure/SameSite attributes for HTTPS deployments', () => {
    const cookie = normalizePlatformEventSetCookie('BAYEUX_BROWSER=abc123; Path=/cometd/62.0; SameSite=None');

    expect(cookie).toBe('sfdc-proxy.BAYEUX_BROWSER=abc123; Path=/platform-event; Secure; SameSite=Lax');
  });

  it('preserves unrelated attributes while normalizing security-sensitive ones', () => {
    const cookie = normalizePlatformEventSetCookie('t=value; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Secure; Path=/cometd/');

    expect(cookie).toBe('sfdc-proxy.t=value; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/platform-event; Secure; SameSite=Lax');
  });

  it('does not add Secure for plain HTTP development', () => {
    apiConfigMock.ENV.JETSTREAM_SERVER_URL = 'http://localhost:3333';

    const cookie = normalizePlatformEventSetCookie('BAYEUX_BROWSER=abc123; Path=/cometd/62.0');

    expect(cookie).toBe('sfdc-proxy.BAYEUX_BROWSER=abc123; Path=/platform-event; SameSite=Lax');
  });
});

describe('buildSalesforceCookieHeader', () => {
  const proxied = (nameValue: string) => `${PROXIED_COOKIE_PREFIX}${nameValue}`;

  it('returns undefined for empty or missing input', () => {
    expect(buildSalesforceCookieHeader(undefined)).toBeUndefined();
    expect(buildSalesforceCookieHeader('')).toBeUndefined();
  });

  it('forwards only the cookies Salesforce set through the proxy, under their original names', () => {
    const input = `sessionid=abc123; ${proxied('BAYEUX_BROWSER=xyz')}; other=1;${proxied('sfdc-stream=def')}`;
    expect(buildSalesforceCookieHeader(input)).toBe('BAYEUX_BROWSER=xyz; sfdc-stream=def');
  });

  it.each([
    ['the Jetstream session', 'sessionid=abc'],
    ['the CSRF cookie', '__Host-jetstream-csrf=tok'],
    ['auth flow cookies', '__Secure-jetstream-auth.callback-url=x; jetstream-auth.pkce.code_verifier=x; jetstream-auth.state=x'],
    ['the Cloudflare Access credential', 'CF_Authorization=jwt; CF_AppSession=abc'],
    ['Cloudflare bot management', '__cf_bm=a; cf_clearance=b; _cfuvid=c'],
    ['Stripe.js identifiers', '__stripe_mid=a; __stripe_sid=b'],
    ['a host-wide cookie from a proxy in front of a self-hosted instance', '_oauth2_proxy=secret; AWSELBAuthSessionCookie-0=secret'],
    ['a Salesforce cookie name that did not come through the proxy', 'BAYEUX_BROWSER=abc; sid=def; t=ghi'],
    ['a name that only contains the prefix', `x${proxied('a=1')}; SFDC-PROXY.b=2`],
  ])('never forwards %s', (_label, input) => {
    expect(buildSalesforceCookieHeader(input)).toBeUndefined();
    expect(buildSalesforceCookieHeader(`${input}; ${proxied('t=ok')}`)).toBe('t=ok');
  });

  it('replays what normalizePlatformEventSetCookie stored, so a Salesforce cookie makes the round trip unchanged', () => {
    // Regression guard for CometD 403::Unknown client: the `t` and `sfdc-stream` cookies contain
    // `/`, `+`, `=`, `:`, `!` in their raw values. Re-serializing via encodeURIComponent flips
    // those to %2F/%2B/%3D/%3A and Salesforce rejects the handshake.
    const salesforceCookies = [
      't=!0vaFlJER5UsrfIGrfKp9YI2pARkJi5YS8O/yCf8GE+6HiX+CvWWacnC3MzF+OXsuC3USJWIP3jamDQ==',
      'sfdc-stream=!KTsgJv+UCG+cEFgc/VSBe4Ed9n2RCSnIjVh2I1rsjhPUrJQNUHL5S7uaJMBg5Xb1ZjryUeqfG1wHqg==',
      'BAYEUX_BROWSER=abc123',
      'LSKey-c$CookieConsentPolicy=0:1',
    ];
    // A browser stores the first `name=value` segment of each Set-Cookie and sends it back verbatim
    const storedByBrowser = salesforceCookies.map(
      (cookie) => normalizePlatformEventSetCookie(`${cookie}; Path=/cometd/62.0; HttpOnly; Secure; SameSite=None`).split('; ')[0],
    );
    const browserCookieHeader = ['sessionid=abc', ...storedByBrowser, 'jetstream-csrf=tok', '_cfuvid=x'].join('; ');

    expect(buildSalesforceCookieHeader(browserCookieHeader)).toBe(salesforceCookies.join('; '));
  });
});
