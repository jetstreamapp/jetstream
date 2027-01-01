import { Maybe, SALESFORCE_OAUTH_ERROR_APP_NOT_INSTALLED, SalesforceOauthClient } from '@jetstream/types';

const APP_NOT_INSTALLED_DESCRIPTION_REGEX = /must be installed/i;
const ECA_NOT_INSTALLED_DESCRIPTION_REGEX = /not installed/i;
const ECA_NOT_FOUND_ERROR = 'OAUTH_EC_APP_NOT_FOUND';
const GENERIC_APPROVAL_ERROR = 'OAUTH_APPROVAL_ERROR_GENERIC';

interface SalesforceOauthErrorParams {
  error?: Maybe<string>;
  errorDescription?: Maybe<string>;
  oauthClient?: Maybe<SalesforceOauthClient>;
}

/**
 * Why Salesforce refused an authorization, when it is because the OAuth app cannot be used in the org.
 * - `NOT_INSTALLED`: Salesforce said the app is not installed.
 * - `APPROVAL_REFUSED`: Salesforce's catch-all approval error for an external client app, which does not say whether
 *   the package is missing or the user has not been given access to the app.
 *
 * For a connected app the documented response is `error=invalid_client` with the description
 * "app must be installed into org", so the description is what is matched, whatever the error code.
 *
 * For an external client app that is not installed Salesforce responds with `error=OAUTH_EC_APP_NOT_FOUND` and the
 * description "External client app is not installed in this org" (undocumented, seen on a real org in December 2026).
 * The catch-all approval error is also matched for it, since the user is offered the same ways out. It is not matched
 * for the connected app, which works without being installed, so there the same catch-all means something else.
 */
function getAppNotInstalledReason({
  error,
  errorDescription,
  oauthClient,
}: SalesforceOauthErrorParams): 'NOT_INSTALLED' | 'APPROVAL_REFUSED' | null {
  if (errorDescription && APP_NOT_INSTALLED_DESCRIPTION_REGEX.test(errorDescription)) {
    return 'NOT_INSTALLED';
  }
  if (oauthClient !== 'ECA') {
    return null;
  }
  const errorCode = error?.toUpperCase();
  if (errorCode === ECA_NOT_FOUND_ERROR || (errorDescription && ECA_NOT_INSTALLED_DESCRIPTION_REGEX.test(errorDescription))) {
    return 'NOT_INSTALLED';
  }
  if (errorCode === GENERIC_APPROVAL_ERROR) {
    return 'APPROVAL_REFUSED';
  }
  return null;
}

/** True when Salesforce refused an authorization because the OAuth app is not installed in the org */
export function isAppNotInstalledOauthError(params: SalesforceOauthErrorParams): boolean {
  return getAppNotInstalledReason(params) !== null;
}

/**
 * These say what went wrong and leave what to do next to whoever shows them. A refused external client app is shown
 * next to the ways out of it (getting the package installed, or the connected app), so repeating them here says it twice.
 * A refused connected app has no such screen, so its message carries the next step.
 */
const APP_NOT_INSTALLED_MESSAGES: Record<SalesforceOauthClient, string> = {
  ECA: 'The Jetstream external client app package is not installed in this org.',
  // The external client app is not suggested here: whether it is offered depends on the user and the platform
  CONNECTED_APP: 'This org only allows connected apps that an admin has installed. Ask a Salesforce admin to install Jetstream.',
};

/** Salesforce's catch-all approval error does not say which of these it was */
const ECA_APPROVAL_REFUSED_MESSAGE =
  'Salesforce did not allow the Jetstream external client app to be used. Either the package is not installed in this org, or you have not been given access to the app.';

/**
 * The `error` and `message` handed back to the client for an error Salesforce reported during authorization.
 * An app that is not installed is given a stable error code so the client can offer the other app.
 */
export function getSalesforceOauthErrorForClient(params: SalesforceOauthErrorParams): { error: string; message: string } {
  const appNotInstalledReason = getAppNotInstalledReason(params);
  if (appNotInstalledReason) {
    return {
      error: SALESFORCE_OAUTH_ERROR_APP_NOT_INSTALLED,
      message:
        appNotInstalledReason === 'NOT_INSTALLED'
          ? APP_NOT_INSTALLED_MESSAGES[params.oauthClient || 'CONNECTED_APP']
          : ECA_APPROVAL_REFUSED_MESSAGE,
    };
  }
  return {
    error: params.error || 'Unexpected Error',
    message: params.errorDescription || 'There was an error authenticating with Salesforce.',
  };
}
