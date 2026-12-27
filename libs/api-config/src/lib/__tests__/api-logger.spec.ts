import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { extractOrgUniqueId, isStaticFileRequest, LOGGER_REDACT_PATHS, redactLoggedUrlFields, sanitizeReferer } from '../api-logger';
import { hashSessionId } from '../session-id-hash';

describe('isStaticFileRequest', () => {
  it('matches static asset extensions on the path, with or without a query string', () => {
    expect(isStaticFileRequest('/assets/app.js')).toBe(true);
    expect(isStaticFileRequest('/assets/app.js?v=123')).toBe(true);
    expect(isStaticFileRequest('/favicon.ico')).toBe(true);
    expect(isStaticFileRequest('/fonts/inter.woff2')).toBe(true);
  });

  it('does not match api routes or paths that merely contain an extension', () => {
    expect(isStaticFileRequest('/api/query')).toBe(false);
    expect(isStaticFileRequest('/api/file.json/download')).toBe(false);
    expect(isStaticFileRequest('/healthz')).toBe(false);
  });

  it('passes through nullish/empty values without throwing', () => {
    expect(isStaticFileRequest(undefined)).toBe(false);
    expect(isStaticFileRequest('')).toBe(false);
  });

  it('stays linear on an attacker-sized URL (regression for the quadratic `.*\\.(…)$` form)', () => {
    const url = `/x?a=${'A'.repeat(16_000)}`;
    const started = performance.now();
    expect(isStaticFileRequest(url)).toBe(false);
    // The old pattern took ~120ms here; a linear match is well under a millisecond
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe('sanitizeReferer', () => {
  it('strips the query string while preserving origin + path', () => {
    const referer = 'https://getjetstream.app/oauth-link/?type=salesforce&data=%7B%22email%22%3A%22person%40frs.net%22%7D';
    expect(sanitizeReferer(referer)).toBe('https://getjetstream.app/oauth-link/');
  });

  it('returns the referer unchanged when there is no query string', () => {
    expect(sanitizeReferer('https://getjetstream.app/oauth-link/')).toBe('https://getjetstream.app/oauth-link/');
  });

  it('passes through nullish/empty values without throwing', () => {
    expect(sanitizeReferer(undefined)).toBeUndefined();
    expect(sanitizeReferer('')).toBe('');
  });

  it('cuts at the first `?` even for non-URL strings', () => {
    expect(sanitizeReferer('not-a-url?leak=1&also=2')).toBe('not-a-url');
  });
});

describe('redactLoggedUrlFields', () => {
  it('redacts url, path and originalUrl without mutating the logged object', () => {
    const logObject = { path: '/team-1/invitations/secret-token/verify', method: 'GET' };

    expect(redactLoggedUrlFields(logObject)).toEqual({ path: '/team-1/invitations/[REDACTED]/verify', method: 'GET' });
    expect(logObject.path).toBe('/team-1/invitations/secret-token/verify');
  });

  it('redacts query string secrets and session ids, also in redirect urls', () => {
    const logObject = {
      originalUrl: '/api/teams/team-1/sessions?limit=5&cursorId=raw-session-id',
      path: '/api/me/profile/sessions/raw-session-id',
      returnUrl: '/app/teams/invite?teamId=1&token=secret-token',
    };

    expect(redactLoggedUrlFields(logObject)).toEqual({
      originalUrl: '/api/teams/team-1/sessions?limit=5&cursorId=REDACTED',
      path: '/api/me/profile/sessions/[REDACTED]',
      returnUrl: '/app/teams/invite?teamId=1&token=REDACTED',
    });
  });

  it('returns the same object when there is nothing to redact', () => {
    const logObject = { url: '/api/orgs', path: 5, other: '/invitations/kept-because-not-a-url-field/x' };

    expect(redactLoggedUrlFields(logObject)).toBe(logObject);
  });
});

describe('extractOrgUniqueId', () => {
  const orgUniqueId = '00DWC00000DRiVJ2A1-0053a00000Qp8LVAAZ';
  const buildOauthLinkUrl = (data: unknown) =>
    `/oauth-link/?type=salesforce&data=${encodeURIComponent(typeof data === 'string' ? data : JSON.stringify(data))}`;

  it('extracts the uniqueId from a valid oauth-link data payload', () => {
    expect(extractOrgUniqueId(buildOauthLinkUrl({ uniqueId: orgUniqueId, label: 'x' }))).toBe(orgUniqueId);
  });

  it('returns undefined for non-oauth-link URLs even if they carry a data param', () => {
    expect(extractOrgUniqueId(buildOauthLinkUrl({ uniqueId: orgUniqueId }).replace('/oauth-link/', '/api/session'))).toBeUndefined();
  });

  it('returns undefined when the data param is absent', () => {
    expect(extractOrgUniqueId('/oauth-link/?type=salesforce')).toBeUndefined();
  });

  it('returns undefined when uniqueId is missing from the payload', () => {
    expect(extractOrgUniqueId(buildOauthLinkUrl({ label: 'x' }))).toBeUndefined();
  });

  it('returns undefined (does not throw) on a malformed JSON payload', () => {
    expect(extractOrgUniqueId(buildOauthLinkUrl('{not-valid-json'))).toBeUndefined();
  });

  it('returns undefined after the data param has been redacted by sanitizeUrl', () => {
    // post-deploy reality: sanitizeUrl rewrites data to REDACTED, which is not valid JSON
    expect(extractOrgUniqueId('/oauth-link/?type=salesforce&data=REDACTED')).toBeUndefined();
  });

  it('passes through nullish/empty values without throwing', () => {
    expect(extractOrgUniqueId(undefined)).toBeUndefined();
    expect(extractOrgUniqueId('')).toBeUndefined();
  });
});

describe('LOGGER_REDACT_PATHS', () => {
  function captureLogLine(configure: (logger: pino.Logger) => void) {
    const lines: string[] = [];
    const logger = pino({ redact: LOGGER_REDACT_PATHS }, { write: (line: string) => void lines.push(line) });
    configure(logger);
    return JSON.parse(lines[0]);
  }

  it('redacts a raw sessionId bound to a child logger or logged directly', () => {
    const childLine = captureLogLine((logger) => logger.child({ requestId: 'req-1', sessionId: 'raw-session-id' }).info('hello'));
    expect(childLine.sessionId).toBe('[Redacted]');
    expect(childLine.requestId).toBe('req-1');

    const nestedLine = captureLogLine((logger) => logger.info({ session: { sessionId: 'raw-session-id' } }, 'hello'));
    expect(nestedLine.session.sessionId).toBe('[Redacted]');
  });

  it('leaves the hashed session id readable for correlation', () => {
    const line = captureLogLine((logger) => logger.child({ sessionIdHash: hashSessionId('raw-session-id') }).info('hello'));
    expect(line.sessionIdHash).toBe(hashSessionId('raw-session-id'));
  });
});
