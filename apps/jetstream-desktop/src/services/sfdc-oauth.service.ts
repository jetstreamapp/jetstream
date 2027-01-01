import { ApiConnection, ApiRequestError } from '@jetstream/salesforce-api';
import { salesforceOauthRevoke } from '@jetstream/salesforce-oauth';
import { ERROR_MESSAGES } from '@jetstream/shared/constants';
import { getSalesforceOauthClient, Maybe, SalesforceOauthClient, SalesforceOrgUi, SObjectOrganization } from '@jetstream/types';
import logger from 'electron-log';
import { getDesktopSalesforceOauthClientId } from '../config/salesforce-oauth-client';
import {
  AccountScope,
  createOrUpdateSalesforceOrg,
  decryptTokenPortable,
  encryptTokenPortable,
  getOrgGroups,
  getSalesforceOrgById,
  isAccountScopeCurrent,
} from './persistence.service';

/** Thrown instead of saving when the Jetstream account changed while an org was being connected. */
export class AccountChangedError extends Error {
  constructor() {
    super('The signed-in Jetstream account changed while this org was being connected, so it was not saved. Please try again.');
    this.name = 'AccountChangedError';
  }
}

export async function initConnectionFromOAuthResponse({
  jetstreamConn,
  orgGroupId,
  accountScope,
  oauthClient,
}: {
  jetstreamConn: ApiConnection;
  /** The Salesforce OAuth app that issued the connection's tokens */
  oauthClient: SalesforceOauthClient;
  /** The account the connect flow was started for, from `captureAccountScope()` when the flow began */
  accountScope: AccountScope;
  /** The org group to place the org in, which is the one the user was in when they connected it */
  orgGroupId?: Maybe<string>;
}) {
  const identity = await jetstreamConn.org.identity();
  let companyInfoRecord: SObjectOrganization | undefined;

  try {
    const { queryResults: results } = await jetstreamConn.query.query<SObjectOrganization>(
      `SELECT Id, Name, Country, OrganizationType, InstanceName, IsSandbox, LanguageLocaleKey, NamespacePrefix, TrialExpirationDate FROM Organization`,
    );
    if (results.totalSize > 0) {
      companyInfoRecord = results.records[0];
    }
  } catch (ex) {
    logger.warn({ ex }, 'Error getting org info %o', ex);
    if (ex instanceof ApiRequestError && ERROR_MESSAGES.SFDC_REST_API_NOT_ENABLED.test(ex.message)) {
      throw new Error(ERROR_MESSAGES.SFDC_REST_API_NOT_ENABLED_MSG);
    }
  }

  // Everything from here to the save is synchronous, so this is the last chance for the account to have changed
  if (!isAccountScopeCurrent(accountScope)) {
    logger.warn('[ORG] Dropping a connected org because the Jetstream account changed while it was being connected');
    throw new AccountChangedError();
  }

  const orgName = companyInfoRecord?.Name || 'Unknown Organization';

  const uniqueId = `${jetstreamConn.sessionInfo.organizationId}-${jetstreamConn.sessionInfo.userId}`;
  const salesforceOrgUi: Partial<SalesforceOrgUi> = {
    uniqueId,
    accessToken: encryptTokenPortable(`${jetstreamConn.sessionInfo.accessToken} ${jetstreamConn.sessionInfo.refreshToken}`),
    instanceUrl: jetstreamConn.sessionInfo.instanceUrl,
    loginUrl: jetstreamConn.sessionInfo.instanceUrl,
    userId: identity.user_id,
    email: identity.email,
    organizationId: identity.organization_id,
    username: identity.username,
    displayName: identity.display_name,
    thumbnail: identity.photos?.thumbnail,
    orgName,
    orgCountry: companyInfoRecord?.Country,
    orgOrganizationType: companyInfoRecord?.OrganizationType,
    orgInstanceName: companyInfoRecord?.InstanceName,
    orgIsSandbox: companyInfoRecord?.IsSandbox,
    orgLanguageLocaleKey: companyInfoRecord?.LanguageLocaleKey,
    orgNamespacePrefix: companyInfoRecord?.NamespacePrefix,
    orgTrialExpirationDate: companyInfoRecord?.TrialExpirationDate,
    oauthClient,
  };

  // A group that no longer exists is ignored. An org that is reconnected without a group stays in the one it is in.
  if (orgGroupId && getOrgGroups().some(({ id }) => id === orgGroupId)) {
    salesforceOrgUi.jetstreamOrganizationId = orgGroupId;
  }

  // Read at the point of replacement, so these are the tokens the save replaces even if they were refreshed just before
  const replacedOrg = getSalesforceOrgById(uniqueId);
  const salesforceOrg = await createOrUpdateSalesforceOrg(salesforceOrgUi);

  // Only once the new tokens are stored, so a failed reconnect never leaves the org without a working authorization
  if (replacedOrg) {
    void revokeReplacedOrgTokens(replacedOrg, oauthClient);
  }
  return salesforceOrg;
}

/**
 * After an org is reconnected with a different Salesforce app, revoke the refresh token the previous app issued, since
 * nothing can use it anymore. Best effort: the org is already saved with its new tokens, so a failure is only logged.
 */
export async function revokeReplacedOrgTokens(previousOrg: SalesforceOrgUi, newOauthClient: SalesforceOauthClient): Promise<void> {
  const previousOauthClient = getSalesforceOauthClient(previousOrg.oauthClient);
  if (previousOauthClient === newOauthClient || !previousOrg.accessToken) {
    return;
  }
  try {
    const plaintext = decryptTokenPortable(previousOrg.accessToken);
    const refreshToken = plaintext.slice(plaintext.indexOf(' ') + 1);
    if (!refreshToken || refreshToken === plaintext) {
      return;
    }
    await salesforceOauthRevoke(
      { clientId: getDesktopSalesforceOauthClientId(previousOauthClient), loginUrl: previousOrg.instanceUrl },
      refreshToken,
    );
  } catch (ex) {
    logger.warn('[ORG] Could not revoke the tokens of the app the org was previously connected with', ex);
  }
}
