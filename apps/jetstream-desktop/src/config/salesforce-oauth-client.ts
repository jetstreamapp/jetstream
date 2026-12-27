import type { Maybe, SalesforceOauthClient } from '@jetstream/types';
import { ENV } from './environment';

/** This build has no consumer key for the app an org is connected with. The message is meant for the user. */
export class OauthClientUnavailableError extends Error {
  constructor() {
    super('This version of Jetstream is not configured to connect with the external client app.');
    this.name = 'OauthClientUnavailableError';
  }
}

/**
 * Consumer key of the Salesforce app an org connects or refreshes with. A refresh token only works with the app that
 * issued it, so this must always be resolved from the org's stored client. Orgs without one are on the connected app.
 */
export function getDesktopSalesforceOauthClientId(oauthClient: Maybe<SalesforceOauthClient>): string {
  if (oauthClient === 'ECA') {
    if (!ENV.DESKTOP_SFDC_ECA_CLIENT_ID) {
      throw new OauthClientUnavailableError();
    }
    return ENV.DESKTOP_SFDC_ECA_CLIENT_ID;
  }
  return ENV.DESKTOP_SFDC_CLIENT_ID;
}
