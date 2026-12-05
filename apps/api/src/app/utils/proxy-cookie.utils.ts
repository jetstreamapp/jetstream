import { ENV } from '@jetstream/api-config';

const COOKIE_PATH_ATTR = /^path=/i;
const COOKIE_SAMESITE_ATTR = /^samesite=/i;
const COOKIE_SECURE_ATTR = /^secure$/i;

/**
 * Salesforce cookies are stored in the browser under this prefix (see {@link normalizePlatformEventSetCookie}), and
 * only cookies carrying it are sent back to Salesforce.
 *
 * The browser sends every cookie for the Jetstream host to /platform-event: the session and CSRF cookies, whatever
 * sits in front of the app (Cloudflare Access, bot management, a self-hoster's SSO proxy) and third-party scripts.
 * A list of names to drop can never be complete, and a list of names to keep would have to guess which cookies each
 * Salesforce instance needs for CometD routing. Marking the cookies on the way out needs neither: anything this proxy
 * did not hand to the browser itself is never forwarded.
 */
export const PROXIED_COOKIE_PREFIX = 'sfdc-proxy.';

/**
 * Builds the Cookie header for Salesforce (platform-event proxy) from the browser's Cookie header: only the cookies
 * Salesforce set through this proxy, with their original names restored. Returns undefined when nothing remains so
 * callers can omit the header entirely.
 *
 * We intentionally split the raw header and rejoin the kept segments verbatim rather than
 * parse+serialize via the `cookie` package. That library's `serialize()` runs values through
 * `encodeURIComponent`, which percent-encodes characters (`/`, `+`, `=`, `:`, `!`) that appear
 * unencoded in Salesforce auth cookies like `t` and `sfdc-stream`. Re-encoding corrupts those
 * values and the CometD handshake fails with `403::Unknown client`.
 */
export function buildSalesforceCookieHeader(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  const forwarded = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(PROXIED_COOKIE_PREFIX))
    .map((part) => part.slice(PROXIED_COOKIE_PREFIX.length))
    .filter(Boolean);
  if (forwarded.length === 0) {
    return undefined;
  }
  return forwarded.join('; ');
}

function shouldUseSecureProxyCookies() {
  return ENV.USE_SECURE_COOKIES || ENV.JETSTREAM_SERVER_URL.startsWith('https://');
}

/**
 * Rewrites a Salesforce `Set-Cookie` for Jetstream's same-origin CometD proxy: the cookie is renamed with
 * {@link PROXIED_COOKIE_PREFIX} so it can be recognized when the browser replays it, scoped to the proxy path, and
 * given explicit Secure/SameSite attributes.
 */
export function normalizePlatformEventSetCookie(cookie: string) {
  const [nameValue, ...attributes] = cookie
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);

  if (!nameValue) {
    return cookie;
  }

  const normalizedAttributes = attributes.filter(
    (attribute) => !COOKIE_PATH_ATTR.test(attribute) && !COOKIE_SAMESITE_ATTR.test(attribute) && !COOKIE_SECURE_ATTR.test(attribute),
  );

  normalizedAttributes.push('Path=/platform-event');
  if (shouldUseSecureProxyCookies()) {
    normalizedAttributes.push('Secure');
  }
  normalizedAttributes.push('SameSite=Lax');

  return [`${PROXIED_COOKIE_PREFIX}${nameValue}`, ...normalizedAttributes].join('; ');
}
