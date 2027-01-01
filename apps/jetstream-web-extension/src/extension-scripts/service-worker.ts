/**
 * Some parts of this file are based on the Salesforce Inspector extension for Chrome. (MIT license)
 * Credit: https://github.com/sorenkrabbe/Chrome-Salesforce-inspector/blob/master/addon/background.js
 */
/// <reference lib="WebWorker" />
import { enableLogger, logger } from '@jetstream/shared/client-logger';
import { HTTP } from '@jetstream/shared/constants';
import { UserProfileUi } from '@jetstream/types';
import { addMinutes } from 'date-fns/addMinutes';
import { fromUnixTime } from 'date-fns/fromUnixTime';
import { isAfter } from 'date-fns/isAfter';
import { jwtDecode } from 'jwt-decode';
import isNumber from 'lodash/isNumber';
import isString from 'lodash/isString';
import browser from 'webextension-polyfill';
import { environment } from '../environments/environment';
import { getSessionUsername, initApiClientAndOrg } from '../utils/api-client';
import { registerSyncDataCollectionGuard } from '../utils/data-collection-consent';
import {
  AUTH_CHECK_INTERVAL_MIN,
  AuthTokensStorage,
  ConfirmPageSession,
  ExternalIdentifier,
  ExtIdentifierStorage,
  GetPageSession,
  GetPageUrl,
  GetSession,
  GetSessionUsername,
  InitOrg,
  JwtPayload,
  Logout,
  Message,
  MessageResponse,
  OrgAndSessionInfo,
  REJECTED_ACCESS_TOKEN_KEY,
  SessionInfo,
  StorageTypes,
  storageTypes,
  TokenExchange,
  VerifyAuth,
  withoutRejectedAuthTokens,
} from '../utils/extension.types';
import {
  getMyDomainHostForPage,
  getRecordPageRecordId,
  isApiSessionCookie,
  isMyDomainApiHost,
  isSalesforcePageUrl,
} from '../utils/web-extension.utils';

if (!environment.production) {
  enableLogger(true);
}

logger.log('Jetstream Service worker loaded.');

const storageSyncCache: Partial<StorageTypes> = {};
// See REJECTED_ACCESS_TOKEN_KEY - storageSyncCache never holds this token, so this install treats it as signed out
let rejectedAccessToken: string | undefined;
const initStorageSyncCache = Promise.all([browser.storage.sync.get(), browser.storage.local.get(REJECTED_ACCESS_TOKEN_KEY)]).then(
  ([data, localData]) => {
    rejectedAccessToken = localData[REJECTED_ACCESS_TOKEN_KEY] as string | undefined;
    Object.assign(storageSyncCache, data);
    storageSyncCache.authTokens = withoutRejectedAuthTokens(storageSyncCache.authTokens, rejectedAccessToken);
  },
);

browser.runtime.onInstalled.addListener(async () => {
  logger.log('Jetstream Extension successfully installed!');
});

registerSyncDataCollectionGuard();

browser.storage.onChanged.addListener((changes, namespace) => {
  for (const [key, { newValue }] of Object.entries(changes)) {
    switch (namespace) {
      case 'sync': {
        if (storageTypes.authTokens.key === key) {
          storageSyncCache.authTokens = withoutRejectedAuthTokens(newValue as AuthTokensStorage['authTokens'], rejectedAccessToken);
        }
        if (storageTypes.extIdentifier.key === key) {
          storageSyncCache.extIdentifier = newValue as ExtIdentifierStorage['extIdentifier'];
        }
        break;
      }
      case 'local': {
        if (key === REJECTED_ACCESS_TOKEN_KEY) {
          rejectedAccessToken = newValue as string | undefined;
          storageSyncCache.authTokens = withoutRejectedAuthTokens(storageSyncCache.authTokens, rejectedAccessToken);
        }
        break;
      }
    }
  }
});

// Keyboard shortcuts open the tools in a tab, using the top-level tab and its cookie store.
async function openPageTools(tab: browser.Tabs.Tab, command?: string) {
  if (!tab.url) {
    return;
  }
  const page = new URL(tab.url);
  if (!isSalesforcePageUrl(page)) {
    return;
  }
  const params = new URLSearchParams({ pageTools: '1', sourcePath: page.pathname });
  try {
    const sessionParams = await getPageSessionParams(tab, page);
    sessionParams?.forEach((value, key) => params.set(key, value));
  } catch (ex) {
    // Without a verified session the page explains how to recover, which beats a launcher that does nothing.
    logger.warn('Unable to read the Salesforce session for page tools', ex);
  }
  if (command) {
    params.set('command', command);
  }
  await browser.tabs.create({
    url: browser.runtime.getURL('popup.html') + '?' + params,
    ...(tab.cookieStoreId && { cookieStoreId: tab.cookieStoreId }),
    windowId: tab.windowId,
    index: tab.index + 1,
    ...(tab.id != null && { openerTabId: tab.id }),
  });
}

/**
 * Binds the launch to the page's API session: the My Domain host, a digest of its token, and whether the
 * user must confirm the account because the page and API cookies are different tokens.
 */
async function getPageSessionParams(tab: browser.Tabs.Tab, page: URL): Promise<URLSearchParams | undefined> {
  const pageSession = await getPageSession(tab, page);
  if (!pageSession) {
    return undefined;
  }
  const params = new URLSearchParams({ host: pageSession.host, sessionBinding: pageSession.sessionBinding });
  if (pageSession.needsConfirmation) {
    params.set('confirm', '1');
  }
  return params;
}

interface PageSession {
  host: string;
  apiSessionId: string;
  sessionBinding: string;
  needsConfirmation: boolean;
}

/**
 * The API session for a Salesforce page: the `sid` cookie of the page's My Domain host, in the page's own cookie store.
 * Lightning and Setup usually issue a different token than My Domain. When Salesforce does not report the same user on
 * both hosts (see {@link isSameSalesforceUser}), the user confirms the named account once per API session; a sign-out,
 * Login As or account switch issues a new token, which asks again unless both hosts already agree on the new user.
 */
async function getPageSession(tab: browser.Tabs.Tab, page: URL): Promise<PageSession | undefined> {
  const host = getMyDomainHostForPage(page.hostname);
  if (!host) {
    return undefined;
  }
  const storeId = await getCookieStoreId(tab);
  const [pageCookie, apiCookie] = await Promise.all([
    browser.cookies.get({ url: page.href, name: 'sid', storeId }),
    browser.cookies.get({ url: 'https://' + host, name: 'sid', storeId }),
  ]);
  const orgId = pageCookie?.value.split('!')[0];
  if (!orgId || !apiCookie || !isApiSessionCookie(apiCookie, host) || !apiCookie.value.startsWith(orgId + '!')) {
    return undefined;
  }
  const binding = await sessionBinding(apiCookie.value);
  const needsConfirmation =
    pageCookie?.value !== apiCookie.value &&
    !(await isSessionConfirmed(binding)) &&
    !(await isSameSalesforceUser(page, host, storeId, orgId));
  return { host, apiSessionId: apiCookie.value, sessionBinding: binding, needsConfirmation };
}

const SID_CLIENT_PATTERN = /^[a-zA-Z0-9]{22}$/;

/**
 * Whether the page and the API host are signed in as the same Salesforce user, which makes asking the user to confirm
 * the account redundant.
 *
 * Salesforce sets a `sid_Client` cookie next to every `sid`: characters 5-15 of the user id followed by characters
 * 5-15 of the org id. The session handoff from My Domain to Lightning or Setup copies it, so a matching value on both
 * hosts means both sessions belong to one user.
 *
 * The cookie is readable by script, so this is not proof against a page that can already run script in the Salesforce
 * app's own origin. It only replaces a prompt whose answer would be the same; anything missing or unexpected falls
 * back to asking.
 *
 * Both cookies must be scoped to their exact host, as Salesforce sets them. `force.com` is not a public suffix, so any
 * `*.force.com` page (a Visualforce page in someone else's org, for example) can plant a `Domain=.force.com` cookie
 * that the browser would return for the Lightning host as well.
 */
async function isSameSalesforceUser(page: URL, host: string, storeId: string | undefined, orgId: string): Promise<boolean> {
  const [pageClient, apiClient] = await Promise.all([
    browser.cookies.get({ url: page.href, name: 'sid_Client', storeId }),
    browser.cookies.get({ url: 'https://' + host, name: 'sid_Client', storeId }),
  ]);
  const value = apiClient?.value;
  return (
    !!value &&
    SID_CLIENT_PATTERN.test(value) &&
    value === pageClient?.value &&
    isScopedToHost(apiClient, host) &&
    isScopedToHost(pageClient, page.hostname) &&
    value.slice(11) === orgId.slice(4, 15)
  );
}

function isScopedToHost(cookie: browser.Cookies.Cookie, hostname: string) {
  return cookie.secure && cookie.hostOnly && cookie.domain === hostname;
}

function confirmedSessionKey(binding: string) {
  return `confirmed-salesforce-session-${binding}`;
}

async function isSessionConfirmed(binding: string) {
  const key = confirmedSessionKey(binding);
  return !!(await browser.storage.session.get(key))[key];
}

browser.commands.onCommand.addListener(async (command, tab) => {
  if (!tab?.url || (command === 'open-view-record-modal' && !getRecordPageRecordId(new URL(tab.url).pathname))) {
    return;
  }
  await openPageTools(tab, command);
});

/**
 * NOTE: There is intentionally no `onMessageExternal` listener.
 *
 * By default `onMessageExternal` is reachable by any other installed extension (and the extension
 * id is public), which previously allowed a co-installed extension to read this device's identifier
 * and inject an attacker-owned, device-bound auth token (session fixation). The legitimate login
 * flow runs entirely through the origin-validated `contentAuthScript` content script (injected only
 * on getjetstream.app/web-extension/*) and the internal `onMessage` handler below, so no external
 * messaging surface is required.
 */

// A tab owns its initialized connection. Another tab (including one in another container)
// cannot replace this binding by initializing the same Salesforce user and org.
function connectionKey(tabId: number) {
  return `salesforce-connection-${tabId}`;
}
browser.tabs.onRemoved.addListener((tabId) => browser.storage.session.remove(connectionKey(tabId)));

browser.runtime.onMessage.addListener(
  (request: Message['request'], sender: browser.Runtime.MessageSender, sendResponse: (response: MessageResponse) => void): true => {
    switch (request.message) {
      case 'EXT_IDENTIFIER': {
        handleGetExternalIdentifier(sender)
          .then((data) => handleResponse(data, sendResponse))
          .catch(handleError(sendResponse));
        return true; // indicate that sendResponse will be called asynchronously
      }
      case 'TOKEN_EXCHANGE': {
        handleTokenExchange(request.data, sender)
          .then((data) => handleResponse(data, sendResponse))
          .catch(handleError(sendResponse));
        return true; // indicate that sendResponse will be called asynchronously
      }
      case 'LOGOUT': {
        handleLogout(sender)
          .then((data) => handleResponse(data, sendResponse))
          .catch(handleError(sendResponse));
        return true; // indicate that sendResponse will be called asynchronously
      }
      case 'VERIFY_AUTH': {
        if (storageSyncCache.authTokens?.accessToken && !doesAuthNeedToBeChecked(storageSyncCache.authTokens)) {
          handleResponse({ hasTokens: true, loggedIn: true }, sendResponse);
          return true; // handle response synchronously
        }
        runVerifyAuth(sender)
          .then((data) => {
            browser.storage.session.set({ authState: data }).catch((err) => {
              logger.error('Error setting session tokens', err);
            });
            handleResponse(data, sendResponse);
          })
          .catch(handleError(sendResponse));
        return true; // indicate that sendResponse will be called asynchronously
      }
      case 'GET_PAGE_SESSION': {
        Promise.resolve()
          .then(() => handleGetPageSession(getSalesforcePageContext(sender)))
          .then((data) => handleResponse(data, sendResponse))
          .catch(handleError(sendResponse));
        return true;
      }
      case 'CONFIRM_PAGE_SESSION': {
        Promise.resolve()
          .then(() => handleConfirmPageSession(request.data, getSessionContext(sender)))
          .then((data) => handleResponse(data, sendResponse))
          .catch(handleError(sendResponse));
        return true;
      }
      case 'GET_SESSION': {
        Promise.resolve()
          .then(() => handleGetSession(request.data.salesforceHost, getSessionContext(sender)))
          .then((data) => handleResponse(data, sendResponse))
          .catch(handleError(sendResponse));
        return true; // indicate that sendResponse will be called asynchronously
      }
      case 'GET_SESSION_USERNAME': {
        Promise.resolve()
          .then(() => handleGetSessionUsername(request.data.salesforceHost, getSessionContext(sender)))
          .then((data) => handleResponse(data, sendResponse))
          .catch(handleError(sendResponse));
        return true;
      }
      case 'GET_PAGE_URL': {
        handleResponse(handleGetPageUrl(request.data.page), sendResponse);
        return true; // indicate that sendResponse will be called asynchronously
      }
      case 'INIT_ORG': {
        Promise.resolve()
          .then(() => handleInitOrg(request.data, getSessionContext(sender)))
          .then((data) => handleResponse({ org: data.org }, sendResponse))
          .catch(handleError(sendResponse));
        return true; // indicate that sendResponse will be called asynchronously
      }
      case 'GET_CURRENT_ORG': {
        Promise.resolve()
          .then(() => getCurrentConnection(request.data, getSessionContext(sender)))
          .then((data) => handleResponse(data, sendResponse))
          .catch(handleError(sendResponse));
        return true; // indicate that sendResponse will be called asynchronously
      }
      default:
        logger.warn(`Unknown message`, request);
        handleError(sendResponse)(new Error('Unknown message type'));
        return true;
    }
  },
);

/**
 * HELPER FUNCTIONS
 */

const SESSION_CHANGED_ERROR = 'Salesforce session changed. Reopen Jetstream from Salesforce.';
const CONFIRMATION_REQUIRED_ERROR = 'Reopen the Jetstream menu to confirm which Salesforce account to use.';
const SESSION_PAGES = ['app.html', 'popup.html', 'additional-settings.html'];

/**
 * A context that may use a Salesforce session: an extension tab, or the in-page tools in the top frame of a Salesforce
 * page. An extension tab trusts only what the launcher placed in its own URL: the host, the session binding and whether
 * the account must be confirmed. A Salesforce page uses the session of the My Domain host its own (browser-reported) URL
 * maps to. Either way, one tab never reaches another tab's session.
 */
type SessionContext =
  | {
      kind: 'extensionTab';
      tab: browser.Tabs.Tab;
      tabId: number;
      host: string | null;
      sessionBinding: string | null;
      mustConfirm: boolean;
    }
  | { kind: 'salesforcePage'; tab: browser.Tabs.Tab; tabId: number; host: string | null; page: URL };

function getSessionContext(sender: browser.Runtime.MessageSender): SessionContext {
  const documentUrl = sender.url ? new URL(sender.url) : undefined;
  const isSessionPage =
    !!documentUrl &&
    (sender.frameId ?? 0) === 0 &&
    SESSION_PAGES.some((page) => documentUrl.href.split(/[?#]/)[0] === browser.runtime.getURL(page));
  if (isSessionPage && sender.tab?.id != null) {
    return {
      kind: 'extensionTab',
      tab: sender.tab,
      tabId: sender.tab.id,
      host: documentUrl.searchParams.get('host'),
      sessionBinding: documentUrl.searchParams.get('sessionBinding'),
      mustConfirm: documentUrl.searchParams.has('confirm'),
    };
  }
  if (documentUrl && isSalesforcePageUrl(documentUrl)) {
    return getSalesforcePageContext(sender);
  }
  throw new Error('Open Jetstream to access a Salesforce session.');
}

function getSalesforcePageContext(sender: browser.Runtime.MessageSender): Extract<SessionContext, { kind: 'salesforcePage' }> {
  const tab = getSalesforceTopFrameTab(sender);
  if (tab.id == null || !sender.url) {
    throw new Error('Open Jetstream from the top-level Salesforce page.');
  }
  const page = new URL(sender.url);
  return { kind: 'salesforcePage', tab, tabId: tab.id, host: getMyDomainHostForPage(page.hostname) ?? null, page };
}

/** The launcher button must be in the top frame of the Salesforce page the tab is showing. */
function getSalesforceTopFrameTab(sender: browser.Runtime.MessageSender): browser.Tabs.Tab {
  if (sender.frameId !== 0 || !sender.tab?.url || !sender.url || new URL(sender.tab.url).origin !== new URL(sender.url).origin) {
    throw new Error('Open Jetstream from the top-level Salesforce page.');
  }
  return sender.tab;
}

async function getCookieStoreId(tab: browser.Tabs.Tab) {
  if (tab.cookieStoreId) {
    return tab.cookieStoreId;
  }
  const tabId = tab.id;
  if (tabId != null) {
    const store = (await browser.cookies.getAllCookieStores()).find((store) => store.tabIds.includes(tabId));
    if (store) {
      return store.id;
    }
  }
  throw new Error('Unable to determine the cookie store for this tab');
}

const handleResponse = (data: Message['response'], sendResponse: (response: MessageResponse) => void) => {
  logger.log('RESPONSE', data);
  sendResponse({ data });
};

const handleError = (sendResponse: (response: MessageResponse) => void) => (err: unknown) => {
  logger.log('ERROR', err);
  sendResponse({
    data: null,
    error: {
      error: true,
      message: err instanceof Error ? err.message : 'An unknown error occurred',
    },
  });
};

const doesAuthNeedToBeChecked = (authTokens: AuthTokensStorage['authTokens']): boolean => {
  if (!authTokens || !authTokens.accessToken || !isNumber(authTokens.lastChecked)) {
    return true;
  }
  return isAfter(new Date(), addMinutes(new Date(authTokens.lastChecked), AUTH_CHECK_INTERVAL_MIN));
};

async function getCurrentConnection(data: { uniqueId: string } | { sfHost: string }, context: SessionContext) {
  const key = connectionKey(context.tabId);
  const connection = (await browser.storage.session.get(key))[key] as OrgAndSessionInfo | undefined;
  if (!connection || ('uniqueId' in data ? data.uniqueId !== connection.org.uniqueId : data.sfHost !== connection.sessionInfo.hostname)) {
    throw new Error('This tab has no matching Salesforce connection');
  }
  await assertLiveSession(context, connection.sessionInfo);
  return connection;
}

/** Every use of a stored session re-reads the cookie, so a sign-out or account switch takes effect immediately. */
async function assertLiveSession(context: SessionContext, expected: SessionInfo): Promise<SessionInfo> {
  const live = await handleGetSession(expected.hostname, context);
  if (!live || live.key !== expected.key) {
    throw new Error(SESSION_CHANGED_ERROR);
  }
  return live;
}

/**
 * HANDLERS
 */

async function handleGetExternalIdentifier(_sender: browser.Runtime.MessageSender): Promise<ExternalIdentifier['response']> {
  let result = (await browser.storage.sync.get(storageTypes.extIdentifier.key)) as Partial<ExtIdentifierStorage>;
  if (!result.extIdentifier) {
    result = { extIdentifier: { id: crypto.randomUUID() } };
    await browser.storage.sync.set(result);
    storageSyncCache.extIdentifier = result.extIdentifier;
  }
  if (!result.extIdentifier?.id) {
    throw new Error('Could not get or initialize extension identifier');
  }
  logger.info('Extension identifier', result.extIdentifier.id);
  return { success: true, deviceId: result.extIdentifier.id };
}

async function handleTokenExchange(
  { accessToken }: TokenExchange['request']['data'],
  _sender: browser.Runtime.MessageSender,
): Promise<TokenExchange['response']> {
  const { exp, userProfile } = jwtDecode<JwtPayload>(accessToken);
  const expiresAt = exp ? fromUnixTime(exp) : new Date();
  const authState = {
    accessToken,
    userProfile,
    expiresAt: expiresAt.getTime(),
    lastChecked: null,
    loggedIn: true,
  };
  rejectedAccessToken = undefined;
  await browser.storage.local.remove(REJECTED_ACCESS_TOKEN_KEY).catch((err) => {
    logger.error('Error clearing rejected token', err);
  });
  await browser.storage.sync.set({ [storageTypes.authTokens.key]: authState });
  storageSyncCache.authTokens = authState;
  return { success: true };
}

// Tracked alongside inFlightVerifyAuth so handleVerifyAuth can detect when a logout has
// been initiated and avoid resurrecting authTokens. Without this flag, a verify whose
// server call resolves while a logout's storage.sync.remove() is in flight can write the
// old token back after the remove completes, undoing the logout.
let inFlightLogout: Promise<Logout['response']> | null = null;

/**
 * Logs the user out on the server and clears local auth storage. Coalesces concurrent
 * callers via inFlightLogout so a parallel handleVerifyAuth can detect logout-in-flight
 * and bail out of writing the token back.
 */
async function handleLogout(_sender: browser.Runtime.MessageSender): Promise<Logout['response']> {
  inFlightLogout ??= doHandleLogout().finally(() => {
    inFlightLogout = null;
  });
  return inFlightLogout;
}

async function doHandleLogout(): Promise<Logout['response']> {
  try {
    await initStorageSyncCache;
    const { authTokens, extIdentifier } = storageSyncCache;

    if (!authTokens || !extIdentifier) {
      return { hasTokens: false, loggedIn: false };
    }

    const results: { success: true } | { success: false; error: string } = await fetch(
      `${environment.serverUrl}/web-extension/auth/logout`,
      {
        method: 'DELETE',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${authTokens.accessToken}`,
          [HTTP.HEADERS.X_EXT_DEVICE_ID]: extIdentifier.id,
          [HTTP.HEADERS.X_APP_VERSION]: browser.runtime.getManifest().version,
        },
      },
    ).then((res) =>
      res
        .json()
        .then(({ data }) => data)
        .catch(() => ({ success: false, error: 'Invalid response' })),
    );

    await browser.storage.sync.remove(storageTypes.authTokens.key).catch((err) => {
      logger.error('Error removing tokens', err);
    });
    storageSyncCache.authTokens = undefined;

    if (!results.success) {
      logger.info('Error logging out', results.error);
      return { hasTokens: false, loggedIn: false, error: results.error };
    }
    return { hasTokens: false, loggedIn: false };
  } catch (ex) {
    logger.info('Fatal Error logging out', ex);
    // Await the remove so inFlightLogout stays set until storage is actually cleared.
    // Without the await, doHandleLogout settles, the .finally clears inFlightLogout, and a
    // concurrent verify can pass the in-flight check and write the token back before the
    // remove lands — resurrecting the session.
    await browser.storage.sync.remove(storageTypes.authTokens.key).catch((err) => {
      logger.error('Error removing tokens', err);
    });
    storageSyncCache.authTokens = undefined;
    // TODO: should we use a specific error message
    return { hasTokens: false, loggedIn: false, error: ex.message };
  }
}

// Collapses concurrent VERIFY_AUTH calls from popup/standalone/content-script into one server round-trip.
// Without this, two tabs verifying at the same time can trigger the server's token-rotation race: one
// wins and returns a rotated token, the other returns success with no token. The loser's sync-storage
// write then overwrites the winner's new token with the old (now invalid) one, causing the next verify
// to 401 and log the user out.
let inFlightVerifyAuth: Promise<VerifyAuth['response']> | null = null;

function runVerifyAuth(sender: browser.Runtime.MessageSender): Promise<VerifyAuth['response']> {
  inFlightVerifyAuth ??= handleVerifyAuth(sender).finally(() => {
    inFlightVerifyAuth = null;
  });
  return inFlightVerifyAuth;
}

type VerifyAuthResult = { success: true; userProfile?: UserProfileUi; accessToken?: string } | { success: false; error: string };

/**
 * The verify controller wraps its answer in `data`, but a token the auth middleware rejects (expired, revoked, entitlement
 * removed) never reaches the controller - the API's error handler answers with `{ error: true, success: false, message }`.
 * Both are definitive answers from Jetstream. Anything else, such as an HTML page from a proxy, returns null.
 */
function parseVerifyAuthResponseBody(body: unknown): VerifyAuthResult | null {
  if (!body || typeof body !== 'object') {
    return null;
  }
  const { data, success, message } = body as { data?: VerifyAuthResult; success?: boolean; message?: unknown };
  if (success === false) {
    return { success: false, error: isString(message) ? message : 'Unauthorized' };
  }
  return data ?? null;
}

/**
 * Verifies that user is logged in to Jetstream and has access to use the browser extension.
 * Exported for unit testing — production code reaches this via runVerifyAuth.
 */
export async function handleVerifyAuth(_sender: browser.Runtime.MessageSender): Promise<VerifyAuth['response']> {
  try {
    await initStorageSyncCache;
    const { authTokens, extIdentifier } = storageSyncCache;

    if (!authTokens || !extIdentifier) {
      return { hasTokens: false, loggedIn: false };
    }

    // Don't check for auth if we've checked recently
    if (!doesAuthNeedToBeChecked(authTokens)) {
      return { hasTokens: true, loggedIn: true };
    }

    // Only a definitive HTTP 401 (with a parseable { success: false } body) logs the user out.
    // A network failure, 5xx, other non-401 status, or an unparseable/HTML body (e.g. an upstream
    // proxy or auth wall) is transient: we keep the cached session and return early WITHOUT
    // bumping lastChecked so the next user action retries promptly.
    let response: Response;
    try {
      response = await fetch(`${environment.serverUrl}/web-extension/auth/verify`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${authTokens.accessToken}`,
          [HTTP.HEADERS.X_EXT_DEVICE_ID]: extIdentifier.id,
          [HTTP.HEADERS.X_APP_VERSION]: browser.runtime.getManifest().version,
          [HTTP.HEADERS.X_SUPPORTS_TOKEN_ROTATION]: '1',
        },
      });
    } catch (ex) {
      // Network-level failure (offline, DNS) — keep the cached session and retry next time.
      logger.info('Network error verifying tokens, keeping cached session', ex);
      return { hasTokens: true, loggedIn: true };
    }

    const results = await response
      .json()
      .then(parseVerifyAuthResponseBody)
      .catch(() => null);

    if (!results || results.success === false) {
      const status = response.status;
      if (results && results.success === false && status === 401) {
        // The server rejected the token we sent, not necessarily the one stored now. Chrome Sync may have delivered a token
        // that another install rotated while this request was in flight, so keep that one and let the next check verify it.
        const latestAuthTokens = ((await browser.storage.sync.get(storageTypes.authTokens.key)) as Partial<AuthTokensStorage>).authTokens;
        if (latestAuthTokens?.accessToken && latestAuthTokens.accessToken !== authTokens.accessToken) {
          storageSyncCache.authTokens = latestAuthTokens;
          return { hasTokens: true, loggedIn: true };
        }
        // Sync may also not have delivered that rotation yet, so the stored token is still valid on whichever install rotated
        // it. The rejection stays on this install instead of removing the shared token (see REJECTED_ACCESS_TOKEN_KEY).
        logger.info('Error verifying tokens', results.error);
        rejectedAccessToken = authTokens.accessToken;
        storageSyncCache.authTokens = undefined;
        await browser.storage.local.set({ [REJECTED_ACCESS_TOKEN_KEY]: authTokens.accessToken }).catch((err) => {
          logger.error('Error storing rejected token', err);
        });
        return { hasTokens: true, loggedIn: false, error: results.error };
      }
      // Transient failure (network/5xx/non-401/unparseable body) — keep the cached session. We do
      // not bump lastChecked, so the next user action re-checks (event-driven, no tight loop).
      logger.info('Transient error verifying tokens, keeping cached session', {
        status,
        error: results && results.success === false ? results.error : undefined,
      });
      return { hasTokens: true, loggedIn: true };
    }
    // Re-read storage.sync immediately before writing so we don't clobber a concurrent
    // write (e.g. a newer rotated token written by another tab/context or by Chrome Sync
    // from another install). Without this guard, the "no rotated token returned" branch
    // can overwrite a fresh winning token with the stale token we started with.
    const latestStorage = (await browser.storage.sync.get(storageTypes.authTokens.key)) as Partial<AuthTokensStorage>;
    const latestAuthTokens = latestStorage.authTokens;

    // If storage was cleared between the snapshot at the top of this function and now
    // (typically a concurrent LOGOUT), treat the session as gone. Do NOT fall back to
    // the in-memory snapshot — that would resurrect a deleted session and propagate it
    // via Chrome Sync.
    if (!latestAuthTokens) {
      storageSyncCache.authTokens = undefined;
      return { hasTokens: false, loggedIn: false };
    }

    // If a logout is already in flight here, its storage.sync.remove() may resolve after this
    // re-read but before our storage.sync.set() lands — which would resurrect the session.
    // Bail out of the write and surface the logout's intent.
    //
    // Residual race: a logout that begins AFTER this check but whose remove() resolves before
    // our set() can still resurrect the session momentarily. We accept this narrow window, but
    // note that recovery is NOT immediate — the set() below bumps lastChecked, and VERIFY_AUTH
    // short-circuits for AUTH_CHECK_INTERVAL_MIN (~3 hours) before contacting the server again.
    // So a resurrected session can appear logged in until that interval elapses (or until the
    // user triggers a manual logout / re-login). Closing the window fully would require a
    // verify/logout mutex.
    if (inFlightLogout) {
      storageSyncCache.authTokens = undefined;
      return { hasTokens: false, loggedIn: false };
    }

    // If storage now holds a different token than the one we just verified, a TOKENS or
    // TOKEN_EXCHANGE message for a different login replaced authTokens while this verify
    // was in flight. The rotated accessToken the server returned was issued for the OLD
    // login and would not match the new userProfile, so do not write — leave the newer
    // login intact and let its next verify cycle handle rotation.
    if (latestAuthTokens.accessToken !== authTokens.accessToken) {
      // Update in-memory cache synchronously to the newer login so a subsequent
      // VERIFY_AUTH does not read the stale token from storageSyncCache before
      // the storage.onChanged listener has fired.
      storageSyncCache.authTokens = latestAuthTokens;
      return { hasTokens: true, loggedIn: true };
    }

    let nextAccessToken = latestAuthTokens.accessToken;
    let nextExpiresAt = latestAuthTokens.expiresAt;
    if (results.accessToken) {
      nextAccessToken = results.accessToken;
      try {
        const payload = jwtDecode<{ exp: number }>(results.accessToken);
        if (isNumber(payload.exp) && Number.isFinite(payload.exp)) {
          nextExpiresAt = payload.exp * 1000;
        }
      } catch {
        // If decode fails, keep the previous expiresAt
      }
    }
    const syncState = {
      ...latestAuthTokens,
      accessToken: nextAccessToken,
      // Keep the stored profile in sync with the server — this is how updated feature
      // flags/entitlements reach the extension between logins (profile is otherwise only
      // captured from the JWT at login).
      userProfile: results.userProfile ?? latestAuthTokens.userProfile,
      expiresAt: nextExpiresAt,
      loggedIn: true,
      lastChecked: Date.now(),
    };
    await browser.storage.sync.set({ [storageTypes.authTokens.key]: syncState });
    storageSyncCache.authTokens = syncState;
    return { hasTokens: true, loggedIn: true };
  } catch (ex) {
    // Unexpected error (storage access, decode, etc.) — treat as transient and keep the cached
    // session rather than logging the user out. The next user action will retry. Derive the result
    // from the current cache state instead of assuming a session: if init failed or a concurrent
    // logout cleared the cache, there are genuinely no tokens and we must not fabricate a session.
    logger.info('Unexpected error verifying tokens, keeping cached session', ex);
    const hasCachedSession = !!storageSyncCache.authTokens;
    return { hasTokens: hasCachedSession, loggedIn: hasCachedSession };
  }
}

// A digest can accompany an extension-internal deep link without placing a bearer token in its URL.
async function sessionBinding(token: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface LiveSession {
  session: SessionInfo;
  needsConfirmation: boolean;
}

/**
 * The caller's API session as it is right now, including one the user has not confirmed yet. Anything that hands the
 * session out or connects with it must go through {@link handleGetSession}, which requires the confirmation.
 */
async function getLiveSession(salesforceHost: string, context: SessionContext): Promise<LiveSession | null> {
  if (context.host !== salesforceHost) {
    throw new Error('Salesforce host does not match this tab.');
  }
  if (!isMyDomainApiHost(salesforceHost)) {
    return null;
  }
  if (context.kind === 'salesforcePage') {
    const pageSession = await getPageSession(context.tab, context.page);
    return pageSession
      ? {
          session: { key: pageSession.apiSessionId, hostname: salesforceHost },
          needsConfirmation: pageSession.needsConfirmation,
        }
      : null;
  }
  // Links without a binding (e.g. restored from an older release) would silently adopt whichever account is signed in now.
  if (!context.sessionBinding) {
    throw new Error(SESSION_CHANGED_ERROR);
  }
  const sessionCookie = await browser.cookies.get({
    url: `https://${salesforceHost}`,
    name: 'sid',
    storeId: await getCookieStoreId(context.tab),
  });
  if (!sessionCookie || !isApiSessionCookie(sessionCookie, salesforceHost)) {
    return null;
  }
  if (context.sessionBinding !== (await sessionBinding(sessionCookie.value))) {
    throw new Error(SESSION_CHANGED_ERROR);
  }
  return {
    session: { key: sessionCookie.value, hostname: salesforceHost },
    needsConfirmation: context.mustConfirm && !(await isSessionConfirmed(context.sessionBinding)),
  };
}

async function handleGetSession(salesforceHost: string, context: SessionContext): Promise<GetSession['response']> {
  const liveSession = await getLiveSession(salesforceHost, context);
  if (liveSession?.needsConfirmation) {
    throw new Error(CONFIRMATION_REQUIRED_ERROR);
  }
  return liveSession?.session ?? null;
}

async function handleGetSessionUsername(salesforceHost: string, context: SessionContext): Promise<GetSessionUsername['response']> {
  const liveSession = await getLiveSession(salesforceHost, context);
  if (!liveSession) {
    throw new Error(SESSION_CHANGED_ERROR);
  }
  return { username: await getSessionUsername(liveSession.session) };
}

async function handleGetPageSession(context: Extract<SessionContext, { kind: 'salesforcePage' }>): Promise<GetPageSession['response']> {
  const pageSession = await getPageSession(context.tab, context.page);
  if (!pageSession) {
    return null;
  }
  const { host, sessionBinding, needsConfirmation } = pageSession;
  return { host, sessionBinding, needsConfirmation };
}

/** Remembers the user's account confirmation, only for the API session that is live for the caller right now. */
async function handleConfirmPageSession(
  { sessionBinding: binding }: ConfirmPageSession['request']['data'],
  context: SessionContext,
): Promise<ConfirmPageSession['response']> {
  let liveBinding: string | null | undefined;
  if (context.kind === 'salesforcePage') {
    liveBinding = (await getPageSession(context.tab, context.page))?.sessionBinding;
  } else if (context.host && (await getLiveSession(context.host, context))) {
    // getLiveSession has verified the tab's binding against the live cookie
    liveBinding = context.sessionBinding;
  }
  if (!liveBinding || liveBinding !== binding) {
    throw new Error(SESSION_CHANGED_ERROR);
  }
  await browser.storage.session.set({ [confirmedSessionKey(binding)]: true });
}

function handleGetPageUrl(page: string): GetPageUrl['response'] {
  return browser.runtime.getURL(page);
}

async function handleInitOrg({ sessionInfo }: InitOrg['request']['data'], context: SessionContext): Promise<InitOrg['response']> {
  const current = await assertLiveSession(context, sessionInfo);
  const response = await initApiClientAndOrg(current);
  // A session swapped during init is caught on first use: getCurrentConnection re-checks the live cookie.
  await browser.storage.session.set({ [connectionKey(context.tabId)]: { sessionInfo: current, org: response.org } });
  return response;
}
