import {
  checkUserAgentSimilarity,
  createBoundOauthStateCookie,
  createCSRFToken,
  createHMAC,
  createSamlRequestCookie,
  generateHMACDoubleCSRFToken,
  getClientInfoFromReq,
  getCookieConfig,
  hashPassword,
  isHMACDoubleCSRFTokenValidForSession,
  randomString,
  timingSafeStringCompare,
  validateCSRFToken,
  validateHMACDoubleCSRFToken,
  validateRedirectUrl,
  verifyBoundOauthStateCookie,
  verifyPassword,
  verifySamlRequestCookie,
} from '../auth.utils';

describe('getCookieConfig', () => {
  it('should return correct cookie config for secure cookies', () => {
    const config = getCookieConfig(true);
    expect(config.callbackUrl.name).toBe('__Secure-jetstream-auth.callback-url');
    expect(config.callbackUrl.options.secure).toBe(true);
  });

  it('should return correct cookie config for non-secure cookies', () => {
    const config = getCookieConfig(false);
    expect(config.callbackUrl.name).toBe('jetstream-auth.callback-url');
    expect(config.callbackUrl.options.secure).toBe(false);
  });

  it('keeps every cookie HttpOnly except the one the login page reads from JavaScript', () => {
    const cookiesReadableByScript = Object.entries(getCookieConfig(true))
      .filter(([, { options }]) => !options.httpOnly)
      .map(([key]) => key);
    expect(cookiesReadableByScript).toEqual(['lastLoginMethod']);
  });

  it('sets a 15-minute maxAge on nonce matching state and pkceCodeVerifier', () => {
    const config = getCookieConfig(true);
    expect(config.nonce.options.maxAge).toBe(60 * 15);
    expect(config.nonce.options.maxAge).toBe(config.state.options.maxAge);
    expect(config.nonce.options.maxAge).toBe(config.pkceCodeVerifier.options.maxAge);
  });
});

describe('cookies the identity provider sends back with a cross-site POST', () => {
  // A SAML response arrives as a cross-site POST, which browsers only attach SameSite=None cookies to,
  // and they only keep those when they are Secure - in every environment, including http://localhost.
  it.each([true, false])('are SameSite=None and Secure (secure cookies: %s)', (useSecureCookies) => {
    const { samlRequest, ssoTeam } = getCookieConfig(useSecureCookies);

    for (const { options } of [samlRequest, ssoTeam]) {
      expect(options).toMatchObject({ sameSite: 'none', secure: true, httpOnly: true, path: '/' });
    }
  });

  it('cannot be set by another host on the same domain when cookies are secure', () => {
    const { samlRequest, ssoTeam } = getCookieConfig(true);

    expect(samlRequest.name).toBe('__Host-jetstream-auth.saml-request');
    expect(ssoTeam.name).toBe('__Host-jetstream-auth.sso-team');
  });
});

describe('createSamlRequestCookie and verifySamlRequestCookie', () => {
  const secret = 'session-secret-for-tests';

  it.each(['login-page', 'identity-provider'] as const)('round-trips a request started for the %s', (origin) => {
    const cookie = createSamlRequestCookie(secret, { requestId: '_request-1', teamId: 'team-a', origin, issuedAt: 1_700_000_000_000 });

    expect(verifySamlRequestCookie(secret, cookie, 'team-a')).toEqual({ requestId: '_request-1', origin, issuedAt: 1_700_000_000_000 });
  });

  it('records when the request was sent', () => {
    const before = Date.now();
    const cookie = createSamlRequestCookie(secret, { requestId: '_request-1', teamId: 'team-a', origin: 'identity-provider' });

    expect(verifySamlRequestCookie(secret, cookie, 'team-a')?.issuedAt).toBeGreaterThanOrEqual(before);
  });

  it('rejects a request that was started for another team', () => {
    const cookie = createSamlRequestCookie(secret, { requestId: '_request-1', teamId: 'team-a', origin: 'login-page' });

    expect(verifySamlRequestCookie(secret, cookie, 'team-b')).toBeNull();
  });

  it('rejects a cookie from another login flow, a tampered cookie, and no cookie', () => {
    const oidcCookie = createBoundOauthStateCookie(secret, { state: '_request-1', provider: 'oidc', teamId: 'team-a' });
    const cookie = createSamlRequestCookie(secret, { requestId: '_request-1', teamId: 'team-a', origin: 'login-page' });
    const [, signature] = cookie.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ requestId: '_request-2', teamId: 'team-a', origin: 'login-page' })).toString(
      'base64url',
    );

    expect(verifySamlRequestCookie(secret, oidcCookie, 'team-a')).toBeNull();
    expect(verifySamlRequestCookie(secret, `${forgedPayload}.${signature}`, 'team-a')).toBeNull();
    expect(verifySamlRequestCookie('wrong-secret', cookie, 'team-a')).toBeNull();
    expect(verifySamlRequestCookie(secret, undefined, 'team-a')).toBeNull();
  });

  it('is not accepted as an OAuth state cookie, whatever provider the callback expects', () => {
    const cookie = createSamlRequestCookie(secret, { requestId: '_request-1', teamId: 'team-a', origin: 'login-page' });

    expect(verifyBoundOauthStateCookie(secret, cookie, { provider: 'oidc', teamId: 'team-a' })).toBeNull();
    expect(verifyBoundOauthStateCookie(secret, cookie, { provider: 'saml:login-page', teamId: 'team-a' })).toBeNull();
  });
});

describe('createBoundOauthStateCookie and verifyBoundOauthStateCookie', () => {
  const secret = 'session-secret-for-tests';

  it('round-trips a state bound to an OAuth provider without a teamId', () => {
    const cookie = createBoundOauthStateCookie(secret, { state: 'raw-state-123', provider: 'google', teamId: null });

    expect(verifyBoundOauthStateCookie(secret, cookie, { provider: 'google', teamId: null })).toBe('raw-state-123');
    expect(verifyBoundOauthStateCookie(secret, cookie, { provider: 'google' })).toBe('raw-state-123');
  });

  it('round-trips a state bound to OIDC with a teamId', () => {
    const cookie = createBoundOauthStateCookie(secret, { state: 'oidc-state-456', provider: 'oidc', teamId: 'team-a' });

    expect(verifyBoundOauthStateCookie(secret, cookie, { provider: 'oidc', teamId: 'team-a' })).toBe('oidc-state-456');
  });

  it('rejects cookies bound to a different provider or teamId', () => {
    const googleCookie = createBoundOauthStateCookie(secret, { state: 'state-1', provider: 'google', teamId: null });
    const oidcTeamACookie = createBoundOauthStateCookie(secret, { state: 'state-2', provider: 'oidc', teamId: 'team-a' });

    expect(verifyBoundOauthStateCookie(secret, googleCookie, { provider: 'salesforce', teamId: null })).toBeNull();
    expect(verifyBoundOauthStateCookie(secret, googleCookie, { provider: 'oidc', teamId: 'team-a' })).toBeNull();
    expect(verifyBoundOauthStateCookie(secret, oidcTeamACookie, { provider: 'oidc', teamId: 'team-b' })).toBeNull();
    expect(verifyBoundOauthStateCookie(secret, oidcTeamACookie, { provider: 'google', teamId: null })).toBeNull();
    expect(verifyBoundOauthStateCookie(secret, oidcTeamACookie, { provider: 'oidc', teamId: null })).toBeNull();
  });

  it('rejects unbound, tampered, malformed, or differently signed cookies', () => {
    const cookie = createBoundOauthStateCookie(secret, { state: 'state-1', provider: 'google', teamId: null });
    const [payload, sig] = cookie.split('.');
    const tamperedSig = `${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`;
    const tamperedPayload = Buffer.from(JSON.stringify({ state: 'state-1', provider: 'salesforce', teamId: null })).toString('base64url');

    expect(verifyBoundOauthStateCookie(secret, 'raw-unbound-state', { provider: 'google', teamId: null })).toBeNull();
    expect(verifyBoundOauthStateCookie(secret, `${payload}.${tamperedSig}`, { provider: 'google', teamId: null })).toBeNull();
    expect(verifyBoundOauthStateCookie(secret, `${tamperedPayload}.${sig}`, { provider: 'salesforce', teamId: null })).toBeNull();
    expect(verifyBoundOauthStateCookie('wrong-secret', cookie, { provider: 'google', teamId: null })).toBeNull();
    expect(verifyBoundOauthStateCookie(secret, '', { provider: 'google', teamId: null })).toBeNull();
    expect(verifyBoundOauthStateCookie(secret, undefined, { provider: 'google', teamId: null })).toBeNull();
  });
});

describe('hashPassword', () => {
  it('should hash the password correctly', async () => {
    const password = 'testPassword';
    const hashedPassword = await hashPassword(password);
    expect(hashedPassword).not.toBe(password);
  });
});

describe('verifyPassword', () => {
  it('should verify the password correctly', async () => {
    const password = 'testPassword';
    const hashedPassword = await hashPassword(password);
    const isMatch = await verifyPassword(password, hashedPassword);
    expect(isMatch).toBe(true);
  });

  it('should return false for incorrect password', async () => {
    const password = 'testPassword';
    const hashedPassword = await hashPassword(password);
    const isMatch = await verifyPassword('wrongPassword', hashedPassword);
    expect(isMatch).toBe(false);
  });
});

describe('createHash', () => {
  it('should create a correct hash', async () => {
    const message = 'testMessage';
    const hash = createHMAC('test', message);
    expect(hash).toHaveLength(64);
  });
});

describe('randomString', () => {
  it('should create a random string of specified length', () => {
    const size = 16;
    const randomStr = randomString(size);
    expect(randomStr).toHaveLength(size * 2); // Each byte is represented by 2 hex characters
  });
});

describe('timingSafeStringCompare', () => {
  it('should return true for identical strings', () => {
    const str = 'test-token-12345';
    expect(timingSafeStringCompare(str, str)).toBe(true);
  });

  it('should return true for equal strings', () => {
    expect(timingSafeStringCompare('hello', 'hello')).toBe(true);
    expect(timingSafeStringCompare('secret123', 'secret123')).toBe(true);
  });

  it('should return false for different strings', () => {
    expect(timingSafeStringCompare('hello', 'world')).toBe(false);
    expect(timingSafeStringCompare('secret123', 'secret124')).toBe(false);
  });

  it('should return false for strings with different lengths', () => {
    expect(timingSafeStringCompare('short', 'longer string')).toBe(false);
    expect(timingSafeStringCompare('abc', 'abcd')).toBe(false);
  });

  it('should return false when first string is null', () => {
    expect(timingSafeStringCompare(null, 'test')).toBe(false);
  });

  it('should return false when second string is null', () => {
    expect(timingSafeStringCompare('test', null)).toBe(false);
  });

  it('should return false when first string is undefined', () => {
    expect(timingSafeStringCompare(undefined, 'test')).toBe(false);
  });

  it('should return false when second string is undefined', () => {
    expect(timingSafeStringCompare('test', undefined)).toBe(false);
  });

  it('should return false when both strings are null', () => {
    expect(timingSafeStringCompare(null, null)).toBe(false);
  });

  it('should return false when both strings are undefined', () => {
    expect(timingSafeStringCompare(undefined, undefined)).toBe(false);
  });

  it('should handle empty strings', () => {
    expect(timingSafeStringCompare('', '')).toBe(false);
    expect(timingSafeStringCompare('', 'test')).toBe(false);
    expect(timingSafeStringCompare('test', '')).toBe(false);
    expect(timingSafeStringCompare(' ', ' ')).toBe(true);
  });

  it('should handle special characters', () => {
    expect(timingSafeStringCompare('test@#$%', 'test@#$%')).toBe(true);
    expect(timingSafeStringCompare('test@#$%', 'test@#$&')).toBe(false);
  });

  it('should handle unicode characters', () => {
    expect(timingSafeStringCompare('hello🔒', 'hello🔒')).toBe(true);
    expect(timingSafeStringCompare('hello🔒', 'hello🔓')).toBe(false);
  });
});

describe('createCSRFToken', () => {
  it('should create a CSRF token and cookie', () => {
    const secret = 'testSecret';
    const { cookie, csrfToken } = createCSRFToken({ secret });
    expect(cookie).toContain(csrfToken);
  });
});

describe('validateCSRFToken', () => {
  it('should validate the CSRF token correctly', () => {
    const secret = 'testSecret';
    const { cookie, csrfToken } = createCSRFToken({ secret });
    const isValid = validateCSRFToken({ secret, cookieValue: cookie, bodyValue: csrfToken });
    expect(isValid).toBe(true);
  });

  it('should return false for invalid CSRF token', () => {
    const secret = 'testSecret';
    const { cookie } = createCSRFToken({ secret });
    const isValid = validateCSRFToken({ secret, cookieValue: cookie, bodyValue: 'wrongToken' });
    expect(isValid).toBe(false);
  });
});

describe('generateHMACDoubleCSRFToken', () => {
  const secret = 'test-secret';
  const sessionId = 'session-123';

  it('should generate a token with correct format', () => {
    const token = generateHMACDoubleCSRFToken(secret, sessionId);
    const parts = token.split(':');

    expect(parts).toHaveLength(4);
    expect(parts[0]).toHaveLength(32); // randomValue (16 bytes = 32 hex chars)
    expect(parts[1]).toMatch(/^\d+$/); // timestamp
    expect(parts[2]).toBe(sessionId); // sessionId
    expect(parts[3]).toHaveLength(64); // HMAC SHA256 (32 bytes = 64 hex chars)
  });

  it('should generate different tokens each time', () => {
    const token1 = generateHMACDoubleCSRFToken(secret, sessionId);
    const token2 = generateHMACDoubleCSRFToken(secret, sessionId);

    expect(token1).not.toBe(token2);
  });

  it('should generate different tokens for different session IDs', () => {
    const token1 = generateHMACDoubleCSRFToken(secret, 'session-1');
    const token2 = generateHMACDoubleCSRFToken(secret, 'session-2');

    expect(token1).not.toBe(token2);
  });

  it('should generate different tokens for different secrets', () => {
    const token1 = generateHMACDoubleCSRFToken('secret-1', sessionId);
    const token2 = generateHMACDoubleCSRFToken('secret-2', sessionId);

    expect(token1).not.toBe(token2);
  });
});

describe('validateHMACDoubleCSRFToken', () => {
  const secret = 'test-secret';
  const sessionId = 'session-123';

  it('should validate a correctly generated token', () => {
    const token = generateHMACDoubleCSRFToken(secret, sessionId);
    const isValid = validateHMACDoubleCSRFToken(secret, token, token, sessionId);

    expect(isValid).toBe(true);
  });

  it('should return false when cookie and header tokens do not match', () => {
    const token1 = generateHMACDoubleCSRFToken(secret, sessionId);
    const token2 = generateHMACDoubleCSRFToken(secret, sessionId);
    const isValid = validateHMACDoubleCSRFToken(secret, token1, token2, sessionId);

    expect(isValid).toBe(false);
  });

  it('should return false when cookie token is missing', () => {
    const token = generateHMACDoubleCSRFToken(secret, sessionId);
    const isValid = validateHMACDoubleCSRFToken(secret, undefined, token, sessionId);

    expect(isValid).toBe(false);
  });

  it('should return false when header token is missing', () => {
    const token = generateHMACDoubleCSRFToken(secret, sessionId);
    const isValid = validateHMACDoubleCSRFToken(secret, token, undefined, sessionId);

    expect(isValid).toBe(false);
  });

  it('should return false for wrong session ID', () => {
    const token = generateHMACDoubleCSRFToken(secret, sessionId);
    const isValid = validateHMACDoubleCSRFToken(secret, token, token, 'wrong-session');

    expect(isValid).toBe(false);
  });

  it('should return false for wrong secret', () => {
    const token = generateHMACDoubleCSRFToken(secret, sessionId);
    const isValid = validateHMACDoubleCSRFToken('wrong-secret', token, token, sessionId);

    expect(isValid).toBe(false);
  });

  it('should return false for malformed token (too few parts)', () => {
    const malformedToken = 'random:timestamp:hmac'; // 3 parts instead of 4
    const isValid = validateHMACDoubleCSRFToken(secret, malformedToken, malformedToken, sessionId);

    expect(isValid).toBe(false);
  });

  it('should return false for malformed token (too many parts)', () => {
    const malformedToken = 'random:timestamp:session:hmac:extra'; // 5 parts instead of 4
    const isValid = validateHMACDoubleCSRFToken(secret, malformedToken, malformedToken, sessionId);

    expect(isValid).toBe(false);
  });

  it('should return false for tampered token', () => {
    const token = generateHMACDoubleCSRFToken(secret, sessionId);
    const parts = token.split(':');
    // Tamper with the random value by changing the first character
    parts[0] = parts[0].substring(1) + '0';
    const tamperedToken = parts.join(':');

    const isValid = validateHMACDoubleCSRFToken(secret, tamperedToken, tamperedToken, sessionId);

    expect(isValid).toBe(false);
  });

  it('should return false for tampered HMAC', () => {
    const token = generateHMACDoubleCSRFToken(secret, sessionId);
    const parts = token.split(':');
    // Tamper with the HMAC by changing the first character
    parts[3] = parts[3].substring(1) + '0';
    const tamperedToken = parts.join(':');

    const isValid = validateHMACDoubleCSRFToken(secret, tamperedToken, tamperedToken, sessionId);

    expect(isValid).toBe(false);
  });

  it('should handle invalid token format gracefully', () => {
    const invalidToken = 'not-a-valid-token';
    const isValid = validateHMACDoubleCSRFToken(secret, invalidToken, invalidToken, sessionId);

    expect(isValid).toBe(false);
  });
});

describe('isHMACDoubleCSRFTokenValidForSession', () => {
  const secret = 'test-secret';
  const sessionId = 'session-123';

  it('accepts a token issued for the session without needing a header', () => {
    const token = generateHMACDoubleCSRFToken(secret, sessionId);

    expect(isHMACDoubleCSRFTokenValidForSession(secret, token, sessionId)).toBe(true);
  });

  it('rejects a token issued for a previous session', () => {
    const token = generateHMACDoubleCSRFToken(secret, 'previous-session');

    expect(isHMACDoubleCSRFTokenValidForSession(secret, token, sessionId)).toBe(false);
  });

  it('rejects a token signed with a different secret', () => {
    const token = generateHMACDoubleCSRFToken('previous-secret', sessionId);

    expect(isHMACDoubleCSRFTokenValidForSession(secret, token, sessionId)).toBe(false);
  });

  it('rejects a malformed token', () => {
    expect(isHMACDoubleCSRFTokenValidForSession(secret, 'not-a-valid-token', sessionId)).toBe(false);
  });
});

describe('isValidUserAgent', () => {
  it('should return true for matching user agents', () => {
    const sessionUserAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36';
    const currentUserAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36';

    expect(checkUserAgentSimilarity(sessionUserAgent, currentUserAgent)).toBe(true);
  });

  it('should return false for different browsers', () => {
    const sessionUserAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36';
    const currentUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Firefox/89.0';

    expect(checkUserAgentSimilarity(sessionUserAgent, currentUserAgent)).toBe(false);
  });

  it('should return false for different OS', () => {
    const sessionUserAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36';
    const currentUserAgent =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36';

    expect(checkUserAgentSimilarity(sessionUserAgent, currentUserAgent)).toBe(false);
  });

  it('should return false for lower browser versions', () => {
    const sessionUserAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36';
    const currentUserAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4515.107 Safari/537.36';

    expect(checkUserAgentSimilarity(sessionUserAgent, currentUserAgent)).toBe(false);
  });

  it('should return true for higher browser versions', () => {
    const sessionUserAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36';
    const currentUserAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.107 Safari/537.36';

    expect(checkUserAgentSimilarity(sessionUserAgent, currentUserAgent)).toBe(true);
  });
});

describe('validateRedirectUrl', () => {
  const allowedOrigins = ['https://app.example.com', 'https://api.example.com'];
  const defaultUrl = 'https://app.example.com';

  describe('valid URLs', () => {
    it('should allow valid relative paths starting with /', () => {
      expect(validateRedirectUrl('/dashboard', allowedOrigins, defaultUrl)).toBe('/dashboard');
      expect(validateRedirectUrl('/app/profile', allowedOrigins, defaultUrl)).toBe('/app/profile');
      expect(validateRedirectUrl('/path/with/query?foo=bar', allowedOrigins, defaultUrl)).toBe('/path/with/query?foo=bar');
    });

    it('should allow absolute URLs matching allowed origins', () => {
      expect(validateRedirectUrl('https://app.example.com/dashboard', allowedOrigins, defaultUrl)).toBe(
        'https://app.example.com/dashboard',
      );
      expect(validateRedirectUrl('https://api.example.com/callback', allowedOrigins, defaultUrl)).toBe('https://api.example.com/callback');
    });

    it('should allow absolute URLs with query params and hash', () => {
      expect(validateRedirectUrl('https://app.example.com/page?foo=bar#section', allowedOrigins, defaultUrl)).toBe(
        'https://app.example.com/page?foo=bar#section',
      );
    });
  });

  describe('invalid URLs - open redirect attacks', () => {
    it('should block protocol-relative URLs', () => {
      expect(validateRedirectUrl('//evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('//evil.com/phishing', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should block backslash bypass that browsers normalize to protocol-relative', () => {
      // Browsers normalize "\" to "/", so "/\evil.com" navigates to "//evil.com" (off-origin)
      expect(validateRedirectUrl('/\\evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('/\\/evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('/\\\\@evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('\\\\evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should block dot segments that normalize to a protocol-relative path', () => {
      // WHATWG dot-segment removal leaves an empty first segment, so each of these parses to the pathname "//evil.com"
      expect(validateRedirectUrl('/.//evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('/..//evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('/%2e%2e//evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('/%2e//evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('/foo/..//evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('/.//evil.com/login?next=1', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should keep dot segments that resolve to a path on the same origin', () => {
      expect(validateRedirectUrl('/foo/../bar', allowedOrigins, defaultUrl)).toBe('/bar');
      expect(validateRedirectUrl('/./dashboard', allowedOrigins, defaultUrl)).toBe('/dashboard');
    });

    it('should block redirect candidates containing control characters or whitespace', () => {
      expect(validateRedirectUrl('/foo\tbar', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('/foo\nbar', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('/foo bar', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should keep percent-encoded backslash on the same origin (path, not authority)', () => {
      // "%5c" is not decoded into an authority separator; it stays a same-origin path
      expect(validateRedirectUrl('/%5cevil.com', allowedOrigins, defaultUrl)).toBe('/%5cevil.com');
    });

    it('should block absolute URLs not in allowed list', () => {
      expect(validateRedirectUrl('https://evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('https://evil.com/phishing', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('http://evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should block domain lookalike attacks', () => {
      expect(validateRedirectUrl('https://app.example.com.evil.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('https://evil.com/app.example.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should block different protocols for same domain', () => {
      expect(validateRedirectUrl('http://app.example.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should block URLs with different ports', () => {
      expect(validateRedirectUrl('https://app.example.com:8080', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should block javascript: protocol', () => {
      expect(validateRedirectUrl('javascript:alert(1)', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should block data: protocol', () => {
      expect(validateRedirectUrl('data:text/html,<script>alert(1)</script>', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });
  });

  describe('edge cases', () => {
    it('should return default URL for null input', () => {
      expect(validateRedirectUrl(null, allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should return default URL for undefined input', () => {
      expect(validateRedirectUrl(undefined, allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should return default URL for empty string', () => {
      expect(validateRedirectUrl('', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should handle whitespace-only strings', () => {
      expect(validateRedirectUrl('   ', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should trim whitespace from valid URLs', () => {
      expect(validateRedirectUrl('  /dashboard  ', allowedOrigins, defaultUrl)).toBe('/dashboard');
      expect(validateRedirectUrl('  https://app.example.com/path  ', allowedOrigins, defaultUrl)).toBe('https://app.example.com/path');
    });

    it('should return default URL for invalid URL format', () => {
      expect(validateRedirectUrl('not a valid url', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('://invalid', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });
  });

  describe('special characters and encoding', () => {
    it('should handle URLs with encoded characters', () => {
      expect(validateRedirectUrl('/path%20with%20spaces', allowedOrigins, defaultUrl)).toBe('/path%20with%20spaces');
      expect(validateRedirectUrl('https://app.example.com/path%20encoded', allowedOrigins, defaultUrl)).toBe(
        'https://app.example.com/path%20encoded',
      );
    });

    it('should handle URLs with special characters in query params', () => {
      expect(validateRedirectUrl('/search?q=test&filter=all', allowedOrigins, defaultUrl)).toBe('/search?q=test&filter=all');
    });

    it('should handle URLs with hash fragments', () => {
      expect(validateRedirectUrl('/page#section', allowedOrigins, defaultUrl)).toBe('/page#section');
    });
  });

  describe('subdomain handling', () => {
    it('should block subdomains not in allowed list', () => {
      expect(validateRedirectUrl('https://subdomain.example.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
      expect(validateRedirectUrl('https://malicious.app.example.com', allowedOrigins, defaultUrl)).toBe(defaultUrl);
    });

    it('should allow exact subdomain matches when in allowed list', () => {
      const originsWithSubdomain = ['https://app.example.com', 'https://sub.app.example.com'];
      expect(validateRedirectUrl('https://sub.app.example.com/page', originsWithSubdomain, defaultUrl)).toBe(
        'https://sub.app.example.com/page',
      );
    });
  });
});

describe('getClientInfoFromReq', () => {
  function buildRequest(headers: Record<string, string>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { get: (name: string) => headers[name] } as any;
  }

  it('should read the client environment headers', () => {
    const clientInfo = getClientInfoFromReq(
      buildRequest({
        'X-Client-Platform': 'darwin',
        'X-Client-Os-Version': '12.7.6',
        'X-Client-Arch': 'x64-translated',
        'X-Client-Runtime': 'electron/43.4.0 chrome/140.0.7339.220',
        'X-App-Version': '10.15.2',
      }),
    );

    expect(clientInfo).toEqual({
      platform: 'darwin',
      osVersion: '12.7.6',
      arch: 'x64-translated',
      runtimeVersion: 'electron/43.4.0 chrome/140.0.7339.220',
      appVersion: '10.15.2',
    });
  });

  it('should return undefined for every field a browser client does not send', () => {
    expect(getClientInfoFromReq(buildRequest({}))).toEqual({
      platform: undefined,
      osVersion: undefined,
      arch: undefined,
      runtimeVersion: undefined,
      appVersion: undefined,
    });
  });

  it('should treat a blank value as absent so it never overwrites a stored value', () => {
    expect(getClientInfoFromReq(buildRequest({ 'X-Client-Os-Version': '   ' })).osVersion).toBeUndefined();
  });

  it('should strip control characters and cap the length of client supplied values', () => {
    const clientInfo = getClientInfoFromReq(buildRequest({ 'X-Client-Platform': 'dar\u0000win\n', 'X-Client-Runtime': 'e'.repeat(500) }));

    expect(clientInfo.platform).toBe('darwin');
    expect(clientInfo.runtimeVersion).toHaveLength(100);
  });
});
