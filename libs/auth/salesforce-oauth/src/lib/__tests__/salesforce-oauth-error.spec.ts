import { describe, expect, it } from 'vitest';
import { getSalesforceOauthErrorForClient, isAppNotInstalledOauthError } from '../salesforce-oauth-error';

describe('isAppNotInstalledOauthError', () => {
  it.each([
    ['invalid_client', 'app must be installed into org'],
    ['invalid_client', 'App Must Be Installed Into Org'],
    ['OAUTH_APPROVAL_ERROR_GENERIC', 'This external client app must be installed before it can be used'],
    [undefined, 'must be installed'],
  ])('matches %s / "%s" for either app', (error, errorDescription) => {
    expect(isAppNotInstalledOauthError({ error, errorDescription, oauthClient: 'CONNECTED_APP' })).toBe(true);
    expect(isAppNotInstalledOauthError({ error, errorDescription, oauthClient: 'ECA' })).toBe(true);
    expect(isAppNotInstalledOauthError({ error, errorDescription })).toBe(true);
  });

  it.each([
    // What Salesforce really responds with
    ['OAUTH_EC_APP_NOT_FOUND', 'External client app is not installed in this org'],
    ['OAUTH_EC_APP_NOT_FOUND', undefined],
    ['invalid_client', 'External client app is not installed in this org'],
  ])('matches %s / "%s" only for the external client app', (error, errorDescription) => {
    expect(isAppNotInstalledOauthError({ error, errorDescription, oauthClient: 'ECA' })).toBe(true);
    expect(getSalesforceOauthErrorForClient({ error, errorDescription, oauthClient: 'ECA' }).message).toContain('is not installed');
    expect(isAppNotInstalledOauthError({ error, errorDescription, oauthClient: 'CONNECTED_APP' })).toBe(false);
  });

  it('treats the catch-all approval error as not installed only for the external client app', () => {
    const error = 'OAUTH_APPROVAL_ERROR_GENERIC';
    const errorDescription = 'An unexpected error has occured during authentication.';

    expect(isAppNotInstalledOauthError({ error, errorDescription, oauthClient: 'ECA' })).toBe(true);
    expect(isAppNotInstalledOauthError({ error: error.toLowerCase(), oauthClient: 'ECA' })).toBe(true);
    expect(isAppNotInstalledOauthError({ error, errorDescription, oauthClient: 'CONNECTED_APP' })).toBe(false);
    expect(isAppNotInstalledOauthError({ error, errorDescription })).toBe(false);
  });

  it.each([
    ['access_denied', 'end-user denied authorization'],
    ['invalid_client', 'invalid client credentials'],
    ['invalid_client_id', 'client identifier invalid'],
    ['invalid_grant', 'expired authorization code'],
    ['OAUTH_APP_BLOCKED', 'this app is blocked by admin'],
    [undefined, undefined],
    ['', ''],
  ])('does not match %s / "%s"', (error, errorDescription) => {
    expect(isAppNotInstalledOauthError({ error, errorDescription, oauthClient: 'ECA' })).toBe(false);
    expect(isAppNotInstalledOauthError({ error, errorDescription, oauthClient: 'CONNECTED_APP' })).toBe(false);
  });
});

describe('getSalesforceOauthErrorForClient', () => {
  it('replaces a not-installed error with the stable error code and a message naming the app', () => {
    const notInstalled = { error: 'invalid_client', errorDescription: 'app must be installed into org' };

    const ecaError = getSalesforceOauthErrorForClient({ ...notInstalled, oauthClient: 'ECA' });
    const connectedAppError = getSalesforceOauthErrorForClient({ ...notInstalled, oauthClient: 'CONNECTED_APP' });

    expect(ecaError.error).toBe('app_not_installed');
    expect(ecaError.message).toContain('external client app package is not installed');
    expect(connectedAppError.error).toBe('app_not_installed');
    expect(connectedAppError.message).not.toBe(ecaError.message);
    // Whether the external client app is offered depends on the user, so it is never suggested
    expect(connectedAppError.message).not.toContain('external client app');
    expect(getSalesforceOauthErrorForClient(notInstalled)).toEqual(connectedAppError);
  });

  it('does not claim the app is missing when the external client app only got the ambiguous catch-all error', () => {
    const { error, message } = getSalesforceOauthErrorForClient({
      error: 'OAUTH_APPROVAL_ERROR_GENERIC',
      errorDescription: 'An unexpected error has occured during authentication.',
      oauthClient: 'ECA',
    });

    expect(error).toBe('app_not_installed');
    expect(message).toContain('package is not installed');
    expect(message).toContain('have not been given access');
  });

  it('passes any other error through as Salesforce reported it', () => {
    expect(
      getSalesforceOauthErrorForClient({ error: 'access_denied', errorDescription: 'end-user denied authorization', oauthClient: 'ECA' }),
    ).toEqual({ error: 'access_denied', message: 'end-user denied authorization' });
  });

  it('falls back to a generic error and message', () => {
    expect(getSalesforceOauthErrorForClient({})).toEqual({
      error: 'Unexpected Error',
      message: 'There was an error authenticating with Salesforce.',
    });
  });
});
