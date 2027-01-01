import { getSalesforceOauthClient, Maybe, SalesforceOauthClient } from '@jetstream/types';
import { ENV } from './env-config';

export interface SalesforceOauthClientConfig {
  oauthClient: SalesforceOauthClient;
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
}

/** The external client app is only offered when both of its credentials are configured */
export function isSalesforceEcaEnabled(): boolean {
  return !!ENV.SFDC_ECA_CONSUMER_KEY && !!ENV.SFDC_ECA_CONSUMER_SECRET;
}

/**
 * Credentials of the Salesforce OAuth app an org is (or is about to be) connected with.
 *
 * A refresh token only works with the app that issued it, so every token request has to be made with the app stored
 * on the org. Throws instead of falling back to the connected app when the external client app is not configured:
 * using the wrong app would be reported by Salesforce as an invalid token and flag a healthy org as disconnected.
 */
export function getSalesforceOauthClientConfig(oauthClient: Maybe<string>): SalesforceOauthClientConfig {
  const resolvedOauthClient = getSalesforceOauthClient(oauthClient);
  if (resolvedOauthClient === 'ECA') {
    if (!ENV.SFDC_ECA_CONSUMER_KEY || !ENV.SFDC_ECA_CONSUMER_SECRET) {
      throw new Error('The Salesforce external client app is not configured');
    }
    return {
      oauthClient: resolvedOauthClient,
      clientId: ENV.SFDC_ECA_CONSUMER_KEY,
      clientSecret: ENV.SFDC_ECA_CONSUMER_SECRET,
      callbackUrl: ENV.SFDC_CALLBACK_URL,
    };
  }
  return {
    oauthClient: resolvedOauthClient,
    clientId: ENV.SFDC_CONSUMER_KEY,
    clientSecret: ENV.SFDC_CONSUMER_SECRET,
    callbackUrl: ENV.SFDC_CALLBACK_URL,
  };
}
