import { logger } from '@jetstream/shared/client-logger';
import { INDEXED_DB, SFDC_LOGIN_URL_SANDBOX } from '@jetstream/shared/constants';
import { getLocalStore } from '@jetstream/shared/data';
import { Maybe, SALESFORCE_OAUTH_CLIENTS, SalesforceOauthClient } from '@jetstream/types';
import { parseSalesforceLoginUrl } from './salesforce-login-url.utils';

export const SALESFORCE_OAUTH_CLIENT_LABELS: Record<SalesforceOauthClient, string> = {
  ECA: 'External client app',
  CONNECTED_APP: 'Connected app',
};

export const JETSTREAM_PACKAGE_DOCS_URL = 'https://docs.getjetstream.app/external-client-apps';

/** Sections of the package docs that Jetstream links to */
const PACKAGE_DOCS_SECTIONS = {
  install: 'install-the-package',
  /** A request the user can copy and send to their Salesforce admin */
  askAdmin: 'ask-your-administrator-to-install-it',
};

export interface PackageInstallTarget {
  /** True when the org is a sandbox, which needs its own install unless it is refreshed after a production install */
  isSandbox: boolean;
  /** Where the package is installed from, with install links already built for the org when its domain is known */
  installDocsUrl: string;
  /** A request to send to an admin, with install links already built for the org when its domain is known */
  askAdminDocsUrl: string;
}

/**
 * Where to send someone to get the package installed in the org they tried to connect. The docs build install links
 * for the org named in the `domain` parameter, so nobody has to find and type their My Domain again. An org reached
 * through the generic production or sandbox login has no domain to pass along.
 */
export function getPackageInstallTarget(loginUrl: Maybe<string>, orgIsSandbox?: Maybe<boolean>): PackageInstallTarget {
  const parsedLoginUrl = loginUrl ? parseSalesforceLoginUrl(loginUrl) : null;
  const domain = parsedLoginUrl?.success ? new URL(parsedLoginUrl.loginUrl).hostname : null;

  function getDocsUrl(section: string) {
    const url = new URL(JETSTREAM_PACKAGE_DOCS_URL);
    if (domain) {
      url.searchParams.set('domain', domain);
    }
    url.hash = section;
    return url.toString();
  }

  return {
    isSandbox: orgIsSandbox ?? (parsedLoginUrl?.success ? parsedLoginUrl.isSandbox : loginUrl === SFDC_LOGIN_URL_SANDBOX),
    installDocsUrl: getDocsUrl(PACKAGE_DOCS_SECTIONS.install),
    askAdminDocsUrl: getDocsUrl(PACKAGE_DOCS_SECTIONS.askAdmin),
  };
}

function isSalesforceOauthClient(value: unknown): value is SalesforceOauthClient {
  return SALESFORCE_OAUTH_CLIENTS.includes(value as SalesforceOauthClient);
}

/**
 * The connection type the user last picked when connecting an org, kept per user. A convenience only, so a storage
 * failure (including no user being scoped yet) reads as no remembered choice.
 */
export async function getRememberedOauthClient(): Promise<SalesforceOauthClient | null> {
  try {
    const value = await getLocalStore().getItem<string>(INDEXED_DB.KEYS.addOrgOauthClient);
    return isSalesforceOauthClient(value) ? value : null;
  } catch (ex) {
    logger.warn('[ADD ORG] Could not read the remembered connection type', ex);
    return null;
  }
}

export function rememberOauthClient(oauthClient: SalesforceOauthClient): void {
  try {
    getLocalStore()
      .setItem(INDEXED_DB.KEYS.addOrgOauthClient, oauthClient)
      .catch((ex) => logger.warn('[ADD ORG] Could not save the connection type', ex));
  } catch (ex) {
    logger.warn('[ADD ORG] Could not save the connection type', ex);
  }
}
