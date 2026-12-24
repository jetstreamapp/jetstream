import { getSalesforceOauthClient, Maybe, SalesforceOauthClient } from '@jetstream/types';
import { applicationCookieState, useFeatureFlag } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';

export interface EcaConnectionOptions {
  /** The external client app can be used, so the user can choose which app to connect with */
  canUseEca: boolean;
  /** The app a connection starts on: an existing org's own app when it can still be used, otherwise the connected app */
  defaultOauthClient: SalesforceOauthClient;
  /** An org on the external client app has to be reconnected with the connected app, because this app has no external client app */
  ecaOrgMovesToConnectedApp: boolean;
}

/**
 * Which Salesforce apps a connection can use. The external client app needs this app to be configured with one, and
 * either the feature turned on for the user or an org that is already on it, so such an org can always be reconnected.
 */
export function getEcaConnectionOptions({
  sfdcEcaEnabled,
  ecaFeatureEnabled,
  existingOauthClient,
}: {
  sfdcEcaEnabled: Maybe<boolean>;
  ecaFeatureEnabled: boolean;
  /** The app of the org being reconnected, not set for a new org */
  existingOauthClient?: Maybe<SalesforceOauthClient>;
}): EcaConnectionOptions {
  const isEcaOrg = getSalesforceOauthClient(existingOauthClient) === 'ECA';
  const canUseEca = !!sfdcEcaEnabled && (ecaFeatureEnabled || isEcaOrg);
  return {
    canUseEca,
    defaultOauthClient: canUseEca ? getSalesforceOauthClient(existingOauthClient) : 'CONNECTED_APP',
    ecaOrgMovesToConnectedApp: isEcaOrg && !sfdcEcaEnabled,
  };
}

export function useEcaConnectionOptions(existingOauthClient?: Maybe<SalesforceOauthClient>): EcaConnectionOptions {
  const { sfdcEcaEnabled } = useAtomValue(applicationCookieState);
  const ecaFeatureEnabled = useFeatureFlag('salesforce-eca-connection');
  return getEcaConnectionOptions({ sfdcEcaEnabled, ecaFeatureEnabled, existingOauthClient });
}
