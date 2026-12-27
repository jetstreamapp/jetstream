import { describe, expect, it } from 'vitest';
import { redactUrlSecretsInText, sanitizeUrl } from '../url-redaction';

describe('sanitizeUrl', () => {
  it('redacts the OAuth code while preserving the path and other params', () => {
    expect(sanitizeUrl('/api/auth/callback?code=secret-auth-code&provider=salesforce')).toBe(
      '/api/auth/callback?code=REDACTED&provider=salesforce',
    );
  });

  it('redacts the oauth-link data payload', () => {
    const url = '/oauth-link/?type=salesforce&data=%7B%22email%22%3A%22person%40frs.net%22%7D';
    expect(sanitizeUrl(url)).toBe('/oauth-link/?type=salesforce&data=REDACTED');
  });

  it('redacts every sensitive param present in one pass', () => {
    const sanitized = sanitizeUrl('/cb?state=abc&token=t&access_token=at&keep=1');
    expect(sanitized).toBe('/cb?state=REDACTED&token=REDACTED&access_token=REDACTED&keep=1');
  });

  it('returns the URL byte-for-byte when nothing sensitive is present', () => {
    // no re-encoding of untouched URLs — the original string is returned as-is
    const url = '/api/records?q=Account&fields=Id%2CName';
    expect(sanitizeUrl(url)).toBe(url);
  });

  it('returns the URL unchanged when there is no query string', () => {
    expect(sanitizeUrl('/api/auth/session')).toBe('/api/auth/session');
  });

  it('passes through nullish/empty values without throwing', () => {
    expect(sanitizeUrl(undefined)).toBeUndefined();
    expect(sanitizeUrl('')).toBe('');
  });

  it.each(['redirectUrl', 'returnUrl'])('redacts secrets in the query string of a URL carried by %s', (param) => {
    const nestedUrl = '/app/teams/invite?teamId=team-1&token=secret-token';
    const url = `/redirect?${new URLSearchParams({ action: 'team-invite', token: 'secret-token', [param]: nestedUrl })}`;

    const sanitized = sanitizeUrl(url) as string;

    expect(sanitized).not.toContain('secret-token');
    const params = new URLSearchParams(sanitized.split('?')[1]);
    expect(params.get('action')).toBe('team-invite');
    expect(params.get(param)).toBe('/app/teams/invite?teamId=team-1&token=REDACTED');
  });

  it('redacts every value of a repeated URL param', () => {
    expect(sanitizeUrl('/redirect?redirectUrl=/one&redirectUrl=/two?token=secret-token')).not.toContain('secret-token');
  });

  it('leaves a nested URL without secrets byte-for-byte', () => {
    const url = '/redirect?redirectUrl=%2Fapp%2Fquery%3Ftab%3Done';
    expect(sanitizeUrl(url)).toBe(url);
  });

  it('redacts the invitation token path segment, with or without a query string', () => {
    expect(sanitizeUrl('/api/teams/team-1/invitations/secret-token/verify')).toBe('/api/teams/team-1/invitations/[REDACTED]/verify');
    expect(sanitizeUrl('/api/teams/team-1/Invitations/secret-token/accept?code=abc&keep=1')).toBe(
      '/api/teams/team-1/Invitations/[REDACTED]/accept?code=REDACTED&keep=1',
    );
  });

  it('keeps invitation list and id routes readable', () => {
    expect(sanitizeUrl('/api/teams/team-1/invitations')).toBe('/api/teams/team-1/invitations');
    expect(sanitizeUrl('/api/teams/team-1/invitations/invitation-id')).toBe('/api/teams/team-1/invitations/invitation-id');
    expect(sanitizeUrl('/api/teams/team-1/invitations/invitation-id?page=1')).toBe('/api/teams/team-1/invitations/invitation-id?page=1');
  });

  it('redacts session ids in the path and in query parameters', () => {
    expect(sanitizeUrl('/api/teams/team-1/sessions/raw-session-id')).toBe('/api/teams/team-1/sessions/[REDACTED]');
    expect(sanitizeUrl('/api/me/profile/sessions/raw-session-id?type=SESSION')).toBe('/api/me/profile/sessions/[REDACTED]?type=SESSION');
    expect(sanitizeUrl('/api/teams/team-1/sessions?limit=5&cursorId=raw-session-id')).toBe(
      '/api/teams/team-1/sessions?limit=5&cursorId=REDACTED',
    );
    expect(sanitizeUrl('/api/teams/team-1/sessions?limit=5')).toBe('/api/teams/team-1/sessions?limit=5');
  });
});

describe('redactUrlSecretsInText', () => {
  it('redacts secrets from every url in the text and keeps the rest', () => {
    expect(
      redactUrlSecretsInText('GET "/invite?teamId=1&token=secret-token" failed, then /api/teams/1/sessions/raw-session-id failed. Retry?'),
    ).toBe('GET "/invite?teamId=1&token=REDACTED" failed, then /api/teams/1/sessions/[REDACTED] failed. Retry?');
  });

  it('returns text without secrets unchanged', () => {
    const text = 'Is this ok? See /app/query?soql=SELECT+Id%2C+Name and ?? a=b';
    expect(redactUrlSecretsInText(text)).toBe(text);
  });

  it('stays linear on long text', () => {
    const started = performance.now();
    redactUrlSecretsInText('A'.repeat(500_000));
    redactUrlSecretsInText('?'.repeat(500_000));
    redactUrlSecretsInText('/sessions/'.repeat(50_000));
    redactUrlSecretsInText('/invitations/'.repeat(50_000));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
