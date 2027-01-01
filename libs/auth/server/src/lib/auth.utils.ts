import { logger } from '@jetstream/api-config';
import { CookieConfig, CreateCSRFTokenParams, UserProfileSession, ValidateCSRFTokenParams } from '@jetstream/auth/types';
import { HTTP } from '@jetstream/shared/constants';
import { getErrorMessageAndStackObj } from '@jetstream/shared/utils';
import { UserProfileUi } from '@jetstream/types';
import * as bcrypt from 'bcryptjs';
import * as Bowser from 'bowser';
import { Request as ExpressRequest } from 'express';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const REMEMBER_DEVICE_DAYS = 30;

const TIME_15_MIN = 60 * 15;
const REMEMBER_DEVICE_MAX_AGE = REMEMBER_DEVICE_DAYS * 24 * 60 * 60;
const LAST_LOGIN_METHOD_MAX_AGE = 400 * 24 * 60 * 60;

/**
 * Name of the express-session cookie. Uses the `__Host-` prefix when cookies are secure so the
 * browser enforces Secure + Path=/ + no Domain (which blocks cookie-tossing/shadowing from a
 * sibling/parent host). Shared by the session middleware (which sets the cookie) and the scanner
 * bootstrap route (which reports the cookie name to the scanner client) so the two cannot drift.
 */
export function getSessionCookieName(useSecureCookies: boolean): string {
  return `${useSecureCookies ? '__Host-' : ''}sessionid`;
}

export function getCookieConfig(useSecureCookies: boolean): CookieConfig {
  const cookiePrefix = useSecureCookies ? '__Secure-' : '';
  return {
    callbackUrl: {
      name: `${cookiePrefix}jetstream-auth.callback-url`,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
      },
    },
    csrfToken: {
      // Default to __Host- for CSRF token for additional protection if using useSecureCookies
      // NB: The `__Host-` prefix is stricter than the `__Secure-` prefix.
      name: `${useSecureCookies ? '__Host-' : ''}jetstream-auth.csrf-token`,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
      },
    },
    pkceCodeVerifier: {
      name: `${cookiePrefix}jetstream-auth.pkce.code_verifier`,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
        maxAge: TIME_15_MIN,
      },
    },
    linkIdentity: {
      name: `${cookiePrefix}jetstream-auth.link-identity`,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
        maxAge: TIME_15_MIN,
      },
    },
    state: {
      name: `${cookiePrefix}jetstream-auth.state`,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
        maxAge: TIME_15_MIN,
      },
    },
    nonce: {
      name: `${cookiePrefix}jetstream-auth.nonce`,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
        maxAge: TIME_15_MIN,
      },
    },
    returnUrl: {
      name: `${cookiePrefix}jetstream-auth.return-url`,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
        maxAge: TIME_15_MIN,
      },
    },
    webauthnChallenge: {
      name: `${cookiePrefix}jetstream-auth.challenge`,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
        maxAge: TIME_15_MIN,
      },
    },
    rememberDevice: {
      name: `${cookiePrefix}jetstream-auth.remember-device`,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
        maxAge: REMEMBER_DEVICE_MAX_AGE,
      },
    },
    redirectUrl: {
      name: `jetstream-auth.redirect-url`,
      options: {
        // Only the server reads this, on the way back from login
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
        maxAge: TIME_15_MIN,
      },
    },
    /**
     * Records which login method actually succeeded so the login form can offer it again on the next
     * visit. Written only after the identity provider has authenticated the user, which is why it is
     * a cookie rather than something the login page could set itself before redirecting away.
     * Unprefixed and not httpOnly on purpose - the landing page reads it from JavaScript and does not
     * know whether the API issued secure cookies, so the name has to be stable across environments.
     */
    lastLoginMethod: {
      name: `jetstream-auth.last-login-method`,
      options: {
        httpOnly: false,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
        maxAge: LAST_LOGIN_METHOD_MAX_AGE,
      },
    },
    /**
     * The AuthnRequest this browser is waiting on an answer to. A SAML response only logs the browser in
     * when it answers this request, which is what stops a response from being delivered through a browser
     * that never asked for it. The identity provider answers with a cross-site POST, so unlike the other
     * login cookies this one has to be SameSite=None, which browsers only keep when it is Secure - they
     * accept that on http://localhost too, which is what local development and the e2e tests use.
     */
    samlRequest: {
      name: `${useSecureCookies ? '__Host-' : ''}jetstream-auth.saml-request`,
      options: {
        httpOnly: true,
        sameSite: 'none',
        path: '/',
        secure: true,
        maxAge: TIME_15_MIN,
      },
    },
    /**
     * The team this browser last completed an SSO login for. A login that an identity provider tile asks
     * for only starts straight away for that team, for any other team the user confirms on the login page
     * first. SameSite=None for the same reason as `samlRequest`: a SAML tile click arrives as a cross-site POST.
     */
    ssoTeam: {
      name: `${useSecureCookies ? '__Host-' : ''}jetstream-auth.sso-team`,
      options: {
        httpOnly: true,
        sameSite: 'none',
        path: '/',
        secure: true,
        maxAge: LAST_LOGIN_METHOD_MAX_AGE,
      },
    },
    teamInviteState: {
      name: `jetstream-auth.team-invite`,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
        maxAge: TIME_15_MIN,
      },
    },
    doubleCSRFToken: {
      name: `${useSecureCookies ? '__Host-' : ''}${HTTP.COOKIE.CSRF_SUFFIX}`,
      options: {
        // The web app gets the value from `GET /api/csrf-token` instead of reading the cookie
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
      },
    },
  } as const;
}

export async function hashPassword(password: string): Promise<string> {
  try {
    const saltRounds = 10;
    const salt = await bcrypt.genSalt(saltRounds);
    const hashedPassword = await bcrypt.hash(password, salt);
    return hashedPassword;
  } catch {
    throw new Error('Error hashing the password');
  }
}

export async function verifyPassword(password: string, hashedPassword: string): Promise<boolean> {
  try {
    const isMatch = await bcrypt.compare(password, hashedPassword);
    return isMatch;
  } catch {
    throw new Error('Error verifying the password');
  }
}

export function createHMAC(secret: string, message: string): string {
  const hmac = createHmac('sha256', secret);
  hmac.update(message);
  return hmac.digest('hex');
}

export function randomString(size: number) {
  const i2hex = (i: number) => ('0' + i.toString(16)).slice(-2);
  const r = (a: string, i: number): string => a + i2hex(i);
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  return Array.from(bytes).reduce(r, '');
}

/**
 * Timing-safe string comparison to prevent timing attacks
 * Converts strings to buffers and uses crypto.timingSafeEqual
 */
export function timingSafeStringCompare(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) {
    return false;
  }

  // Ensure both strings are the same length to prevent timing attacks
  // If lengths differ, we still need to do a constant-time comparison
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);

  // timingSafeEqual requires same length buffers
  if (bufferA.length !== bufferB.length) {
    return false;
  }

  try {
    return timingSafeEqual(bufferA, bufferB);
  } catch {
    return false;
  }
}

/**
 * Hashes a high-entropy opaque token for storage, so a database or backup disclosure does not hand
 * over usable tokens. Unsalted sha256 is appropriate here (and not for passwords) because the input
 * is already 32 random bytes - there is nothing to brute force.
 */
export function hashOpaqueToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Masks an email address for display in contexts where the full value must not be revealed - e.g.
 * telling someone which address a verification link came from without disclosing it to a stranger
 * who received the message by mistake.
 */
export function maskEmail(email: string): string {
  const [localPart, domain] = email.split('@');
  if (!domain) {
    return '***';
  }
  const visible = localPart.slice(0, 1);
  return `${visible}${'*'.repeat(Math.max(localPart.length - 1, 3))}@${domain}`;
}

export function createCSRFToken({ secret }: CreateCSRFTokenParams) {
  if (!secret) {
    throw new Error('Secret is required to create a CSRF token');
  }

  const csrfToken = randomString(32);
  const csrfTokenHash = createHMAC(secret, csrfToken);
  const cookie = `${csrfToken}|${csrfTokenHash}`;

  return { cookie, csrfToken };
}

/**
 * Verify that the provided Csrf token matches the same token stored in the http only cookie
 */
export function validateCSRFToken({ secret, cookieValue, bodyValue }: ValidateCSRFTokenParams): boolean {
  if (!cookieValue) {
    logger.debug('No CSRF token found in cookie');
    return false;
  }
  const [csrfToken, csrfTokenHash] = cookieValue.split('|');

  const expectedCsrfTokenHash = createHMAC(secret, csrfToken);

  if (!timingSafeStringCompare(csrfTokenHash, expectedCsrfTokenHash)) {
    logger.debug('CSRF token hash does not match');
    return false;
  }

  if (!timingSafeStringCompare(csrfToken, bodyValue)) {
    logger.debug('CSRF token does not match');
    return false;
  }

  return true;
}

/**
 * Compares two user agents to make sure they are similar enough to be valid
 * This is used to ensure that sessions are not hijacked by a different browser
 */
export function checkUserAgentSimilarity(sessionUserAgent: string, currentUserAgent: string): boolean {
  const sessionUA = Bowser.getParser(sessionUserAgent);
  return (
    Bowser.getParser(currentUserAgent).satisfies({
      [sessionUA.getOSName(true)]: {
        [sessionUA.getBrowserName(true)]: `>=${sessionUA.getBrowserVersion()}`,
      },
    }) === true
  );
}

export const convertUserProfileToSession_External = (user: UserProfileUi): UserProfileSession => {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    emailVerified: user.emailVerified,
    // TODO: External auth (desktop/extension) does not currently carry tosAcceptedVersion from the DB.
    // Setting to null to avoid falsely representing acceptance status.
    // A follow-up PR should propagate the real value from the DB and enforce ToS acceptance for external clients.
    tosAcceptedVersion: null,
    authFactors: [],
  };
};

// Max length of a textual IP address (IPv6 with an embedded IPv4, e.g. ::ffff:255.255.255.255)
const MAX_IP_ADDRESS_LENGTH = 45;

export function getApiAddressFromReq(req: ExpressRequest<unknown, unknown, unknown, unknown>): string {
  try {
    // Use Express's trust-proxy-aware `req.ip` instead of raw client-supplied headers.
    const ipAddress = req.ip || req.socket?.remoteAddress || 'unknown';
    // Defensive length cap so a malformed value cannot be injected into downstream sinks
    // (the GeoIP API request body, notification emails).
    if (typeof ipAddress === 'string' && ipAddress.length > 0 && ipAddress.length <= MAX_IP_ADDRESS_LENGTH) {
      return ipAddress;
    }
    return 'unknown';
  } catch (ex) {
    logger.error({ ...getErrorMessageAndStackObj(ex) }, 'Error fetching IP address');
    return 'unknown';
  }
}

/**
 * Host environment a client reports about itself. The desktop app reports every field; the browser
 * extension reports only `appVersion`.
 * Every field is client-supplied and is treated as untrusted display data: it is sanitized before
 * it reaches the database or a log line and is never used for an authorization decision.
 */
export interface ClientInfo {
  platform?: string;
  osVersion?: string;
  arch?: string;
  runtimeVersion?: string;
  appVersion?: string;
}

// Generous cap - the longest legitimate value is the runtime string (`electron/x.y.z chrome/x.y.z.w`).
// Must not exceed the `@db.VarChar(100)` width of the WebExtensionToken columns these are written to,
// or every token rotation would throw on the write.
const MAX_CLIENT_INFO_LENGTH = 100;

/**
 * Read the client environment headers off a request. Fully populated for the desktop app. A browser
 * client can only report its app version: the user-agent is the equivalent of the rest, and it
 * cannot report a real OS version anyway (Chromium freezes macOS at `10_15_7` and reports
 * Windows 10 and 11 identically).
 */
export function getClientInfoFromReq(req: ExpressRequest<unknown, unknown, unknown, unknown>): ClientInfo {
  return {
    platform: sanitizeClientInfoValue(req.get(HTTP.HEADERS.X_CLIENT_PLATFORM)),
    osVersion: sanitizeClientInfoValue(req.get(HTTP.HEADERS.X_CLIENT_OS_VERSION)),
    arch: sanitizeClientInfoValue(req.get(HTTP.HEADERS.X_CLIENT_ARCH)),
    runtimeVersion: sanitizeClientInfoValue(req.get(HTTP.HEADERS.X_CLIENT_RUNTIME)),
    appVersion: sanitizeClientInfoValue(req.get(HTTP.HEADERS.X_APP_VERSION)),
  };
}

/**
 * Reduce a client-supplied header to a bounded, printable value. Returns undefined for anything
 * empty so callers can leave the field untouched rather than overwriting good data with a blank.
 */
function sanitizeClientInfoValue(value?: string): string | undefined {
  if (!value) {
    return undefined;
  }
  const sanitized = value
    .replace(/[^\x20-\x7E]/g, '')
    .trim()
    .slice(0, MAX_CLIENT_INFO_LENGTH);
  return sanitized || undefined;
}

/**
 * Validates a redirect URL to prevent open redirect vulnerabilities.
 * Only allows:
 * - Relative paths starting with / (but not // which could be protocol-relative)
 * - Absolute URLs that match allowed origins (JETSTREAM_CLIENT_URL or JETSTREAM_SERVER_URL)
 *
 * @param url - The URL to validate (from user input, cookies, or query params)
 * @param allowedOrigins - Array of allowed origin URLs (e.g., ['https://app.example.com'])
 * @param defaultUrl - The default safe URL to return if validation fails
 * @returns The validated URL or the default URL if validation fails
 */
// Control chars, whitespace, and backslashes are rejected outright in redirect candidates.
// Browsers normalize "\" to "/" per the WHATWG URL spec, so "/\evil.com" would otherwise be
// parsed as the protocol-relative "//evil.com" and escape the origin even though it passes a
// naive `startsWith('//')` check.
// oxlint-disable-next-line no-control-regex -- matching control characters is the purpose of this guard
const UNSAFE_REDIRECT_CHARS = /[\u0000-\u0020\u007F\\]/;

export function validateRedirectUrl(url: string | null | undefined, allowedOrigins: string[], defaultUrl: string): string {
  if (!url || typeof url !== 'string') {
    return defaultUrl;
  }

  // Trim whitespace
  url = url.trim();

  // Empty string
  if (!url) {
    return defaultUrl;
  }

  // Reject anything containing control chars, whitespace, or backslashes before any further
  // parsing — these are the characters browsers normalize in ways that bypass origin checks.
  if (UNSAFE_REDIRECT_CHARS.test(url)) {
    logger.warn({ url, allowedOrigins }, '[SECURITY] Redirect URL with unsafe characters blocked');
    return defaultUrl;
  }

  try {
    // Relative paths: must start with a single "/" (not "//"). Resolve against the first allowed
    // origin and re-emit only the normalized path/query/hash so that no parsing trick can carry an
    // authority component through. Falls back to the raw (already char-sanitized) path if no base.
    if (url.startsWith('/')) {
      if (url.startsWith('//')) {
        logger.warn({ url, allowedOrigins }, '[SECURITY] Protocol-relative redirect blocked');
        return defaultUrl;
      }
      const baseOrigin = allowedOrigins[0];
      if (!baseOrigin) {
        return url;
      }
      const resolved = new URL(url, baseOrigin);
      // Dot-segment removal can leave an empty first segment: "/.//evil.com", "/..//evil.com" and
      // "/%2e%2e//evil.com" all resolve to the pathname "//evil.com", which a browser then treats as
      // protocol-relative when it is re-emitted on its own. Only a path that still starts with a
      // single "/" may be returned.
      if (resolved.pathname.startsWith('//')) {
        logger.warn({ url, pathname: resolved.pathname, allowedOrigins }, '[SECURITY] Protocol-relative redirect blocked');
        return defaultUrl;
      }
      if (allowedOrigins.some((allowedOrigin) => new URL(allowedOrigin).origin === resolved.origin)) {
        return `${resolved.pathname}${resolved.search}${resolved.hash}`;
      }
      logger.warn({ url, origin: resolved.origin, allowedOrigins }, '[SECURITY] Attempted open redirect blocked');
      return defaultUrl;
    }

    // Absolute URLs: validate the origin against the allow list
    const parsedUrl = new URL(url);
    const origin = parsedUrl.origin;

    for (const allowedOrigin of allowedOrigins) {
      if (origin === new URL(allowedOrigin).origin) {
        return url;
      }
    }

    logger.warn({ url, origin, allowedOrigins }, '[SECURITY] Attempted open redirect blocked');
    return defaultUrl;
  } catch (ex) {
    // Invalid URL format
    logger.warn({ url, ...getErrorMessageAndStackObj(ex) }, '[SECURITY] Invalid redirect URL format blocked');
    return defaultUrl;
  }
}

/**
 * Generate an HMAC-based double CSRF token for session protection
 * Returns a token that can be used both as cookie and header value
 */
export function generateHMACDoubleCSRFToken(secret: string, sessionId: string): string {
  const randomValue = randomString(16); // 16 bytes = 32 hex chars
  const timestamp = Date.now().toString();
  const payload = `${randomValue}:${timestamp}:${sessionId}`;

  // Create HMAC using the session secret and session ID
  const hmac = createHMAC(secret, payload);

  // Return the payload and HMAC combined
  return `${payload}:${hmac}`;
}

/**
 * Validate HMAC-based double CSRF token
 * The token from cookie and header must match and be valid
 */
export function validateHMACDoubleCSRFToken(
  secret: string,
  cookieToken: string | undefined,
  headerToken: string | undefined,
  sessionId: string,
): boolean {
  if (!cookieToken || !headerToken || !timingSafeStringCompare(cookieToken, headerToken)) {
    return false;
  }
  return isHMACDoubleCSRFTokenValidForSession(secret, cookieToken, sessionId);
}

/**
 * Whether a token was issued by this server for this session, independent of what the client sent in
 * the header. A token that fails this check can never pass validation, so it must be replaced.
 */
export function isHMACDoubleCSRFTokenValidForSession(secret: string, token: string, sessionId: string): boolean {
  try {
    const parts = token.split(':');
    // Expect format: randomValue:timestamp:sessionId:hmac (4 parts)
    if (parts.length !== 4) {
      return false;
    }

    const [randomValue, timestamp, tokenSessionId, providedHmac] = parts;
    // Verify session ID matches using timing-safe comparison
    if (!timingSafeStringCompare(tokenSessionId, sessionId)) {
      return false;
    }
    const payload = `${randomValue}:${timestamp}:${tokenSessionId}`;

    // Recreate HMAC using the same secret
    const expectedHmac = createHMAC(secret, payload);

    // Compare HMACs using timing-safe comparison
    if (!timingSafeStringCompare(expectedHmac, providedHmac)) {
      return false;
    }

    // Token is valid if HMAC matches - session expiration handles timeout
    // No additional age check needed since sessions use rolling expiration
    return true;
  } catch {
    return false;
  }
}

/**
 * Signs a JSON cookie payload as `<payload>.<signature>`. The `purpose` is part of what is signed, so a cookie signed
 * for one flow never verifies as another flow's, whatever its payload says.
 */
function signCookiePayload(secret: string, purpose: string, payload: Record<string, unknown>): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHMAC(secret, `${purpose}:${encodedPayload}`);
  return `${encodedPayload}.${signature}`;
}

/**
 * Reads back a cookie from `signCookiePayload`, or returns `null` if it is missing, malformed, tampered with or signed
 * for another purpose. This only proves we issued the payload for this purpose: its fields are still unchecked.
 */
function readSignedCookiePayload(secret: string, purpose: string, cookieValue: string | undefined | null): Record<string, unknown> | null {
  if (!secret || !cookieValue || typeof cookieValue !== 'string') {
    return null;
  }

  const dotIndex = cookieValue.indexOf('.');
  if (dotIndex <= 0 || dotIndex !== cookieValue.lastIndexOf('.')) {
    return null;
  }

  const encodedPayload = cookieValue.slice(0, dotIndex);
  const providedSignature = cookieValue.slice(dotIndex + 1);
  if (!encodedPayload || !providedSignature) {
    return null;
  }

  const expectedSignature = createHMAC(secret, `${purpose}:${encodedPayload}`);
  if (!timingSafeStringCompare(providedSignature, expectedSignature)) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A cookie bound to no team only matches a flow that expects none */
function isBoundToTeam(boundTeamId: string | null, expectedTeamId: string | null) {
  if (boundTeamId === null || expectedTeamId === null) {
    return boundTeamId === expectedTeamId;
  }
  return timingSafeStringCompare(boundTeamId, expectedTeamId);
}

const OAUTH_STATE_COOKIE_PURPOSE = 'oauth-state';
const SAML_REQUEST_COOKIE_PURPOSE = 'saml-request';

export interface OauthStateBinding {
  state: string;
  provider: string;
  teamId?: string | null;
}

/**
 * Wraps an OAuth/OIDC `state` token in an HMAC-authenticated cookie value bound to the originating
 * flow target (`provider` and optional `teamId`), preventing cookies set by one flow (for example an
 * OIDC login for team A or a Google sign-in) from being accepted by a different provider or tenant
 * callback.
 */
export function createBoundOauthStateCookie(secret: string, { state, provider, teamId = null }: OauthStateBinding): string {
  if (!secret) {
    throw new Error('Secret is required to bind OAuth state');
  }
  return signCookiePayload(secret, OAUTH_STATE_COOKIE_PURPOSE, { state, provider, teamId: teamId ?? null });
}

/**
 * Verifies an HMAC-bound OAuth/OIDC state cookie against the expected `provider` and `teamId` and
 * returns the underlying raw `state` token, or `null` if missing, unbound, malformed, tampered, or
 * bound to a different provider or tenant.
 */
export function verifyBoundOauthStateCookie(
  secret: string,
  cookieValue: string | undefined | null,
  expected: { provider: string; teamId?: string | null },
): string | null {
  const binding = readSignedCookiePayload(secret, OAUTH_STATE_COOKIE_PURPOSE, cookieValue);
  if (!binding) {
    return null;
  }

  const { state, provider, teamId } = binding;
  if (typeof state !== 'string' || !state) {
    return null;
  }
  if (typeof provider !== 'string' || !timingSafeStringCompare(provider, expected.provider)) {
    return null;
  }
  if (teamId !== null && typeof teamId !== 'string') {
    return null;
  }
  if (!isBoundToTeam(teamId, expected.teamId ?? null)) {
    return null;
  }
  return state;
}

const SAML_REQUEST_ORIGINS = ['login-page', 'identity-provider'] as const;

/**
 * Who asked for the SAML login a request belongs to: the user on our login page, or an identity provider (a click on
 * its app tile).
 */
export type SamlRequestOrigin = (typeof SAML_REQUEST_ORIGINS)[number];

export interface SamlRequestBinding {
  requestId: string;
  teamId: string;
  origin: SamlRequestOrigin;
  /** When the request was sent, in milliseconds since the epoch. Defaults to now. */
  issuedAt?: number;
}

/** The request a browser is waiting on, as read back from its `samlRequest` cookie */
export type PendingSamlRequest = Required<Pick<SamlRequestBinding, 'requestId' | 'origin' | 'issuedAt'>>;

function isSamlRequestOrigin(candidate: unknown): candidate is SamlRequestOrigin {
  return SAML_REQUEST_ORIGINS.some((origin) => origin === candidate);
}

/**
 * The value of the `samlRequest` cookie: the ID of the AuthnRequest this browser is waiting on, bound to the team it
 * was sent for and to who asked for it. It is signed for its own purpose, so an OAuth or OIDC callback cannot accept
 * it as a state cookie, nor the other way round.
 */
export function createSamlRequestCookie(secret: string, { requestId, teamId, origin, issuedAt = Date.now() }: SamlRequestBinding): string {
  if (!secret) {
    throw new Error('Secret is required to bind a SAML request');
  }
  return signCookiePayload(secret, SAML_REQUEST_COOKIE_PURPOSE, { requestId, teamId, origin, issuedAt });
}

/**
 * Reads a `samlRequest` cookie for the given team, or returns `null` if it is missing, tampered with, or was issued
 * for another team.
 */
export function verifySamlRequestCookie(secret: string, cookieValue: string | undefined | null, teamId: string): PendingSamlRequest | null {
  const binding = readSignedCookiePayload(secret, SAML_REQUEST_COOKIE_PURPOSE, cookieValue);
  if (!binding) {
    return null;
  }

  const { requestId, teamId: boundTeamId, origin, issuedAt } = binding;
  if (typeof requestId !== 'string' || !requestId || !isSamlRequestOrigin(origin)) {
    return null;
  }
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) {
    return null;
  }
  if (typeof boundTeamId !== 'string' || !isBoundToTeam(boundTeamId, teamId)) {
    return null;
  }
  return { requestId, origin, issuedAt };
}
