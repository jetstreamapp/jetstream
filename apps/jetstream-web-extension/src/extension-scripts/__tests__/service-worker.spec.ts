/**
 * Regression coverage for the frequent-logout fix in the browser extension service worker.
 *
 * handleVerifyAuth must only sign out on a DEFINITIVE auth failure — an HTTP 401 with a parseable
 * { success: false } body — and then only on this install: the token is shared through Chrome Sync,
 * so it is recorded as rejected in storage.local instead of being removed from storage.sync.
 * Transient conditions (network failure, 5xx, other non-401 status, or an unparseable/HTML body from
 * an upstream proxy) must keep the cached session so the user is not logged out spuriously.
 *
 * The service worker keeps the verified token in a module-level cache (storageSyncCache) that is
 * normally hydrated by the real storage.onChanged listener. The tests reuse that listener (captured
 * from the mocked webextension-polyfill) to seed the cache before invoking handleVerifyAuth.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Runtime } from 'webextension-polyfill';
import { getSessionUsername, initApiClientAndOrg } from '../../utils/api-client';
import type { MessageRequest, MessageResponse } from '../../utils/extension.types';
import { handleVerifyAuth } from '../service-worker';

const swMock = vi.hoisted(() => {
  const state: {
    syncStore: Record<string, unknown>;
    localStore: Record<string, unknown>;
    sessionStore: Record<string, unknown>;
    onChangedListener: ((changes: Record<string, { newValue: unknown }>, namespace: string) => void) | null;
  } = { syncStore: {}, localStore: {}, sessionStore: {}, onChangedListener: null };

  const sync = {
    get: vi.fn(async (keys?: string | string[]) => {
      if (keys == null) {
        return { ...state.syncStore };
      }
      const keyArr = Array.isArray(keys) ? keys : [keys];
      const result: Record<string, unknown> = {};
      for (const key of keyArr) {
        if (key in state.syncStore) {
          result[key] = state.syncStore[key];
        }
      }
      return result;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(state.syncStore, items);
    }),
    remove: vi.fn(async (key: string) => {
      delete state.syncStore[key];
    }),
  };

  const local = {
    get: vi.fn(async (key: string) => (key in state.localStore ? { [key]: state.localStore[key] } : {})),
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(state.localStore, items);
    }),
    remove: vi.fn(async (key: string) => {
      delete state.localStore[key];
    }),
  };

  const browser = {
    storage: {
      sync,
      local,
      session: {
        get: vi.fn(async (key: string) => (key in state.sessionStore ? { [key]: state.sessionStore[key] } : {})),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(state.sessionStore, items);
        }),
        remove: vi.fn(async (key: string) => {
          delete state.sessionStore[key];
        }),
      },
      onChanged: {
        addListener: vi.fn((cb: (changes: Record<string, { newValue: unknown }>, namespace: string) => void) => {
          state.onChangedListener = cb;
        }),
      },
    },
    runtime: {
      onInstalled: { addListener: vi.fn() },
      onMessage: { addListener: vi.fn() },
      onMessageExternal: { addListener: vi.fn() },
      getManifest: vi.fn(() => ({ version: '1.2.3' })),
      getURL: vi.fn((path: string) => `chrome-extension://test/${path}`),
    },
    tabs: { onRemoved: { addListener: vi.fn() }, onActivated: { addListener: vi.fn() }, create: vi.fn() },
    commands: { onCommand: { addListener: vi.fn() } },
    cookies: { get: vi.fn(), getAll: vi.fn(), getAllCookieStores: vi.fn() },
  };

  return { state, browser, sync, local };
});

vi.mock('webextension-polyfill', () => ({ default: swMock.browser }));
vi.mock('../../environments/environment', () => ({ environment: { serverUrl: 'https://server.test', production: false } }));
vi.mock('../../utils/api-client', () => ({ getSessionUsername: vi.fn(), initApiClientAndOrg: vi.fn() }));
vi.mock('../../utils/data-collection-consent', () => ({ registerSyncDataCollectionGuard: vi.fn() }));
vi.mock('@jetstream/shared/client-logger', () => ({
  enableLogger: vi.fn(),
  logger: { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('jwt-decode', () => ({ jwtDecode: vi.fn(() => ({ exp: 4102444800 })) }));

const AUTH_KEY = 'authTokens';
const REJECTED_KEY = 'rejectedAccessToken';
const senderMock = { tab: undefined } as never;

function seedAuth(accessToken: string, overrides: Record<string, unknown> = {}) {
  const authTokens = {
    accessToken,
    userProfile: { id: 'user-1', email: 'test@example.com' },
    expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
    lastChecked: null,
    loggedIn: true,
    ...overrides,
  };
  const extIdentifier = { id: 'device-1' };
  // Hydrate storageSyncCache through the real onChanged listener the SUT registered on import.
  swMock.state.onChangedListener?.({ authTokens: { newValue: authTokens }, extIdentifier: { newValue: extIdentifier } }, 'sync');
  // Also reflect into the backing store so the pre-write re-read inside handleVerifyAuth matches.
  swMock.state.syncStore.authTokens = authTokens;
  swMock.state.syncStore.extIdentifier = extIdentifier;
  return authTokens;
}

function jsonResponse(status: number, data: unknown) {
  return { status, json: async () => ({ data }) } as unknown as Response;
}

/** The API's generic error handler body, used when the auth middleware rejects a token before the verify controller runs */
function errorHandlerResponse(status: number, message: string) {
  return { status, json: async () => ({ error: true, success: false, message }) } as unknown as Response;
}

function unparseableResponse(status: number) {
  return {
    status,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON at position 0');
    },
  } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

describe('service-worker handleVerifyAuth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    swMock.state.syncStore = {};
    swMock.state.localStore = {};
    // The rejected token lives in a module-level variable too, reset it through the real onChanged listener
    swMock.state.onChangedListener?.({ [REJECTED_KEY]: { newValue: undefined } }, 'local');
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the cached session when the fetch rejects (offline / DNS failure)', async () => {
    seedAuth('token-1');
    fetchMock.mockRejectedValue(new Error('Failed to fetch'));

    const result = await handleVerifyAuth(senderMock);

    expect(result).toEqual({ hasTokens: true, loggedIn: true });
    expect(swMock.sync.remove).not.toHaveBeenCalled();
    expect(swMock.state.syncStore.authTokens).toBeDefined();
  });

  it('keeps the cached session on a 5xx response', async () => {
    seedAuth('token-1');
    fetchMock.mockResolvedValue(jsonResponse(500, { success: false, error: 'server error' }));

    const result = await handleVerifyAuth(senderMock);

    expect(result).toEqual({ hasTokens: true, loggedIn: true });
    expect(swMock.sync.remove).not.toHaveBeenCalled();
  });

  it('keeps the cached session when the body is unparseable/HTML even with a 401 status', async () => {
    seedAuth('token-1');
    fetchMock.mockResolvedValue(unparseableResponse(401));

    const result = await handleVerifyAuth(senderMock);

    expect(result).toEqual({ hasTokens: true, loggedIn: true });
    expect(swMock.sync.remove).not.toHaveBeenCalled();
  });

  it('signs out this install on a definitive 401 with a { success: false } body', async () => {
    seedAuth('token-1');
    fetchMock.mockResolvedValue(jsonResponse(401, { success: false, error: 'Invalid session' }));

    const result = await handleVerifyAuth(senderMock);

    expect(result).toEqual({ hasTokens: true, loggedIn: false, error: 'Invalid session' });
    expect(swMock.sync.remove).not.toHaveBeenCalled();
    expect(swMock.state.localStore[REJECTED_KEY]).toBe('token-1');
  });

  it('signs out this install when the auth middleware rejects an expired or revoked token', async () => {
    seedAuth('token-1');
    fetchMock.mockResolvedValue(errorHandlerResponse(401, 'Unauthorized'));

    const result = await handleVerifyAuth(senderMock);

    expect(result).toEqual({ hasTokens: true, loggedIn: false, error: 'Unauthorized' });
    expect(swMock.sync.remove).not.toHaveBeenCalled();
    expect(swMock.state.localStore[REJECTED_KEY]).toBe('token-1');
    expect(await handleVerifyAuth(senderMock)).toEqual({ hasTokens: false, loggedIn: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('leaves the shared token alone when another install rotated it but Chrome Sync has not delivered the replacement', async () => {
    const seeded = seedAuth('token-1');
    fetchMock.mockResolvedValueOnce(errorHandlerResponse(401, 'Unauthorized'));

    const result = await handleVerifyAuth(senderMock);

    expect(result).toEqual({ hasTokens: true, loggedIn: false, error: 'Unauthorized' });
    expect(swMock.sync.remove).not.toHaveBeenCalled();
    expect(swMock.sync.set).not.toHaveBeenCalled();
    expect(swMock.state.syncStore.authTokens).toEqual(seeded);

    // The rotated token arrives later and signs this install back in
    seedAuth('token-2');
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { success: true }));

    expect(await handleVerifyAuth(senderMock)).toEqual({ hasTokens: true, loggedIn: true });
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer token-2' }) }),
    );
  });

  it('keeps the cached session on a 5xx from the API error handler', async () => {
    seedAuth('token-1');
    fetchMock.mockResolvedValue(errorHandlerResponse(500, 'Internal Server Error'));

    const result = await handleVerifyAuth(senderMock);

    expect(result).toEqual({ hasTokens: true, loggedIn: true });
    expect(swMock.sync.remove).not.toHaveBeenCalled();
  });

  it('keeps a token that Chrome Sync replaced while the rejected verify was in flight', async () => {
    const seeded = seedAuth('token-1');
    const syncedFromOtherInstall = { ...seeded, accessToken: 'token-2' };
    fetchMock.mockImplementation(async () => {
      swMock.state.syncStore.authTokens = syncedFromOtherInstall;
      return errorHandlerResponse(401, 'Unauthorized');
    });

    const result = await handleVerifyAuth(senderMock);

    expect(result).toEqual({ hasTokens: true, loggedIn: true });
    expect(swMock.sync.remove).not.toHaveBeenCalled();
    expect(swMock.state.syncStore.authTokens).toEqual(syncedFromOtherInstall);
  });

  it('writes back a rotated token on success', async () => {
    seedAuth('token-1');
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, accessToken: 'rotated-token' }));

    const result = await handleVerifyAuth(senderMock);

    expect(result).toEqual({ hasTokens: true, loggedIn: true });
    expect(swMock.sync.remove).not.toHaveBeenCalled();
    expect(swMock.sync.set).toHaveBeenCalledWith(
      expect.objectContaining({ [AUTH_KEY]: expect.objectContaining({ accessToken: 'rotated-token', loggedIn: true }) }),
    );
    expect((swMock.state.syncStore.authTokens as { accessToken: string }).accessToken).toBe('rotated-token');
  });

  it('persists the fresh userProfile from the verify response so feature flags stay current', async () => {
    seedAuth('token-1');
    const freshProfile = {
      id: 'user-1',
      email: 'test@example.com',
      featureFlags: { 'analysis-tools': true },
      featureFlagsSignature: 'signature',
    };
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true, userProfile: freshProfile }));

    const result = await handleVerifyAuth(senderMock);

    expect(result).toEqual({ hasTokens: true, loggedIn: true });
    expect((swMock.state.syncStore.authTokens as { userProfile: unknown }).userProfile).toEqual(freshProfile);
  });

  it('keeps the stored userProfile when the verify response omits it', async () => {
    const seeded = seedAuth('token-1');
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true }));

    const result = await handleVerifyAuth(senderMock);

    expect(result).toEqual({ hasTokens: true, loggedIn: true });
    expect((swMock.state.syncStore.authTokens as { userProfile: unknown }).userProfile).toEqual(seeded.userProfile);
  });
});

describe('Salesforce page context', () => {
  const apiHost = 'acme.my.salesforce.com';
  const page = 'https://acme.lightning.force.com/lightning/o/Account/list';
  const pageSender = { url: page, frameId: 0, tab: { id: 31, index: 2, url: page, cookieStoreId: 'container-a', windowId: 4 } };
  const cookie = { domain: apiHost, secure: true, value: '00D001!api' };
  const listener = swMock.browser.runtime.onMessage.addListener.mock.calls[0][0] as (
    request: MessageRequest,
    sender: Partial<Runtime.MessageSender>,
    respond: (result: MessageResponse) => void,
  ) => boolean;
  const onTabRemoved = swMock.browser.tabs.onRemoved.addListener.mock.calls[0][0] as (tabId: number) => Promise<void>;
  const onCommand = swMock.browser.commands.onCommand.addListener.mock.calls[0][0] as (command: string, tab: unknown) => Promise<void>;
  /** Keyboard shortcuts are the only entry point that opens the tools in a tab */
  const openFromShortcut = (sender: { tab: unknown }) => onCommand('open-jetstream-home-page', sender.tab);
  const send = (request: MessageRequest, sender: unknown) =>
    new Promise<MessageResponse>((resolve) => listener(request, sender as Runtime.MessageSender, resolve));

  const sessionBinding = async (token: string) =>
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  const appSender = async (tab: { id: number; cookieStoreId?: string }, token: string) => {
    const url = `chrome-extension://test/app.html?host=${apiHost}&sessionBinding=${await sessionBinding(token)}`;
    return { url, frameId: 0, tab: { ...tab, url } };
  };

  const confirmSession = async (sender: unknown, token: string) =>
    send({ message: 'CONFIRM_PAGE_SESSION', data: { sessionBinding: await sessionBinding(token) } }, sender);

  beforeEach(() => {
    vi.mocked(initApiClientAndOrg).mockReset();
    vi.mocked(getSessionUsername).mockReset();
    swMock.browser.tabs.create.mockClear();
    swMock.browser.cookies.get.mockReset();
    swMock.browser.cookies.getAll.mockClear();
    swMock.browser.cookies.getAllCookieStores.mockReset();
    swMock.state.sessionStore = {};
  });

  it('opens recovery guidance when the cookie lookup itself fails', async () => {
    swMock.browser.cookies.get.mockRejectedValue(new Error('No host permission'));
    await openFromShortcut(pageSender);
    expect(new URL(swMock.browser.tabs.create.mock.lastCall![0].url).searchParams.has('host')).toBe(false);
  });

  it('refuses a host link without a session binding', async () => {
    swMock.browser.cookies.get.mockResolvedValue(cookie);
    const url = `chrome-extension://test/app.html?host=${apiHost}`;
    const result = await send(
      { message: 'GET_SESSION', data: { salesforceHost: apiHost } },
      { url, frameId: 0, tab: { id: 7, url, cookieStoreId: 'container-a' } },
    );
    expect(result.error?.message).toMatch(/session changed/i);
  });

  it('keeps a separate connection per tab for the same Salesforce user and org', async () => {
    // Tab 1 is a Firefox container tab; tab 2 is a Chrome tab whose store is found through getAllCookieStores
    const liveCookies: Record<string, string> = { 'container-a': '00D001!a', '1': '00D001!b' };
    swMock.browser.cookies.get.mockImplementation(async ({ storeId }: { storeId: string }) => ({ ...cookie, value: liveCookies[storeId] }));
    swMock.browser.cookies.getAllCookieStores.mockResolvedValue([{ id: '1', tabIds: [2] }]);
    vi.mocked(initApiClientAndOrg).mockResolvedValue({ org: { uniqueId: 'user-1-00D001' } } as never);
    const tabA = await appSender({ id: 1, cookieStoreId: 'container-a' }, '00D001!a');
    const tabB = await appSender({ id: 2 }, '00D001!b');

    for (const [sender, key] of [
      [tabA, '00D001!a'],
      [tabB, '00D001!b'],
    ] as const) {
      const session = await send({ message: 'GET_SESSION', data: { salesforceHost: apiHost } }, sender);
      expect(session.data).toEqual({ hostname: apiHost, key });
      expect((await send({ message: 'INIT_ORG', data: { sessionInfo: { hostname: apiHost, key } } }, sender)).error).toBeUndefined();
    }

    const currentOrg = (sender: unknown) => send({ message: 'GET_CURRENT_ORG', data: { uniqueId: 'user-1-00D001' } }, sender);
    expect(((await currentOrg(tabA)).data as { sessionInfo: unknown }).sessionInfo).toEqual({ hostname: apiHost, key: '00D001!a' });
    expect(((await currentOrg(tabB)).data as { sessionInfo: unknown }).sessionInfo).toEqual({ hostname: apiHost, key: '00D001!b' });

    liveCookies['container-a'] = '00D001!switched';
    expect((await currentOrg(tabA)).error?.message).toMatch(/session changed/i);
    expect((await currentOrg(tabB)).error).toBeUndefined();

    await onTabRemoved(2);
    expect((await currentOrg(tabB)).error?.message).toMatch(/no matching salesforce connection/i);
  });

  it('uses only the exact mapped host in the source container and requires selection for distinct sessions', async () => {
    swMock.browser.cookies.get.mockResolvedValueOnce({ value: '00D001!page' }).mockResolvedValueOnce(cookie);
    await openFromShortcut(pageSender);
    expect(swMock.browser.cookies.get.mock.calls).toEqual([
      [{ url: page, name: 'sid', storeId: 'container-a' }],
      [{ url: 'https://' + apiHost, name: 'sid', storeId: 'container-a' }],
      [{ url: page, name: 'sid_Client', storeId: 'container-a' }],
      [{ url: 'https://' + apiHost, name: 'sid_Client', storeId: 'container-a' }],
    ]);
    const creation = swMock.browser.tabs.create.mock.calls[0][0];
    expect(creation).toMatchObject({ cookieStoreId: 'container-a', windowId: 4, index: 3, openerTabId: 31 });
    const url = new URL(creation.url);
    expect(url.searchParams.get('confirm')).toBe('1');
    expect(url.searchParams.get('host')).toBe(apiHost);
    expect(url.href).not.toContain(cookie.value);
    const sender = { ...pageSender, url: url.href, tab: { ...pageSender.tab, url: url.href } };
    swMock.browser.cookies.get.mockResolvedValue({ ...cookie, value: '00D001!different' });
    const changed = await send({ message: 'GET_SESSION', data: { salesforceHost: apiHost } }, sender);
    expect(changed.error?.message).toMatch(/session changed/i);
  });

  it('provides guidance without selecting a cookie for an unmapped Visualforce page', async () => {
    const url = 'https://acme--c.vf.force.com/apex/Example';
    await openFromShortcut({ tab: { ...pageSender.tab, url } });
    expect(new URL(swMock.browser.tabs.create.mock.calls[0][0].url).searchParams.has('host')).toBe(false);
    expect(swMock.browser.cookies.get).not.toHaveBeenCalled();
    expect(swMock.browser.cookies.getAll).not.toHaveBeenCalled();
  });

  it('refuses mismatched org IDs and missing mapped cookies', async () => {
    for (const candidate of [null, { ...cookie, value: '00D002!other' }]) {
      swMock.browser.cookies.get.mockResolvedValueOnce({ value: '00D001!page' }).mockResolvedValueOnce(candidate);
      await openFromShortcut(pageSender);
      expect(new URL(swMock.browser.tabs.create.mock.lastCall![0].url).searchParams.has('host')).toBe(false);
    }
  });

  it('serves session messages only to top-level extension UI and top-level Salesforce pages', async () => {
    const framedSalesforcePage = { ...pageSender, frameId: 2 };
    const framedExtensionPage = { ...pageSender, url: 'chrome-extension://test/popup.html', frameId: 2 };
    for (const sender of [framedSalesforcePage, framedExtensionPage]) {
      for (const message of [
        { message: 'GET_SESSION', data: { salesforceHost: apiHost } },
        { message: 'GET_CURRENT_ORG', data: { sfHost: apiHost } },
        { message: 'INIT_ORG', data: { sessionInfo: { hostname: apiHost, key: 'unused' } } },
      ] as const) {
        expect((await send(message, sender)).error?.message).toMatch(/open jetstream/i);
      }
    }
    expect(swMock.browser.cookies.get).not.toHaveBeenCalled();
  });

  it('gives a Salesforce page only the session of the My Domain host its own URL maps to', async () => {
    swMock.browser.cookies.get.mockImplementation(async ({ url }: { url: string }) =>
      url === page ? { value: '00D001!page' } : { ...cookie, value: '00D001!api' },
    );
    await confirmSession(pageSender, '00D001!api');
    const session = await send({ message: 'GET_SESSION', data: { salesforceHost: apiHost } }, pageSender);
    expect(session.data).toEqual({ hostname: apiHost, key: '00D001!api' });

    const otherHost = await send({ message: 'GET_SESSION', data: { salesforceHost: 'other.my.salesforce.com' } }, pageSender);
    expect(otherHost.error?.message).toMatch(/does not match/i);
  });

  it('asks to confirm the account once per API session', async () => {
    let apiToken = '00D001!api';
    swMock.browser.cookies.get.mockImplementation(async ({ url }: { url: string }) =>
      url === page ? { value: '00D001!page' } : { ...cookie, value: apiToken },
    );
    const pageSession = async () =>
      (await send({ message: 'GET_PAGE_SESSION' }, pageSender)).data as { sessionBinding: string; needsConfirmation: boolean };

    const first = await pageSession();
    expect(first).toEqual({ host: apiHost, sessionBinding: await sessionBinding(apiToken), needsConfirmation: true });

    // Only the session that is live for the caller can be confirmed
    const stale = await send({ message: 'CONFIRM_PAGE_SESSION', data: { sessionBinding: await sessionBinding('00D001!old') } }, pageSender);
    expect(stale.error?.message).toMatch(/session changed/i);
    expect((await pageSession()).needsConfirmation).toBe(true);

    expect(
      (await send({ message: 'CONFIRM_PAGE_SESSION', data: { sessionBinding: first.sessionBinding } }, pageSender)).error,
    ).toBeUndefined();
    expect((await pageSession()).needsConfirmation).toBe(false);
    await openFromShortcut(pageSender);
    expect(new URL(swMock.browser.tabs.create.mock.lastCall![0].url).searchParams.has('confirm')).toBe(false);

    // A new login (or Login As) issues a new token, which asks again
    apiToken = '00D001!relogin';
    expect((await pageSession()).needsConfirmation).toBe(true);
  });

  describe('before the account is confirmed', () => {
    const apiToken = '00D001!api';
    const sessionInfo = { hostname: apiHost, key: apiToken };
    const mockCookies = (pageToken: string) =>
      swMock.browser.cookies.get.mockImplementation(async ({ url, name }: { url: string; name: string }) => {
        if (name !== 'sid') {
          return null;
        }
        return url === page ? { value: pageToken } : { ...cookie, value: apiToken };
      });
    const pageToolsSender = async () => {
      const url = `chrome-extension://test/popup.html?pageTools=1&host=${apiHost}&sessionBinding=${await sessionBinding(apiToken)}&confirm=1`;
      return { url, frameId: 0, tab: { id: 32, url, cookieStoreId: 'container-a' } };
    };

    it.each([
      ['a Salesforce page', async () => pageSender],
      ['a page tools tab', pageToolsSender],
    ])('gives %s only the username until the user confirms', async (_label, getSender) => {
      const sender = await getSender();
      mockCookies('00D001!page');
      vi.mocked(getSessionUsername).mockResolvedValue('admin@acme.test');
      vi.mocked(initApiClientAndOrg).mockResolvedValue({ org: { uniqueId: 'org-user' } } as never);
      const sessionRequests = [
        { message: 'GET_SESSION', data: { salesforceHost: apiHost } },
        { message: 'INIT_ORG', data: { sessionInfo } },
        { message: 'GET_CURRENT_ORG', data: { sfHost: apiHost } },
      ] as const;

      swMock.state.sessionStore[`salesforce-connection-${sender.tab.id}`] = { sessionInfo, org: { uniqueId: 'org-user' } };
      for (const request of sessionRequests) {
        const response = await send(request, sender);
        expect(response.error?.message).toMatch(/confirm which salesforce account/i);
        expect(response.data).toBeNull();
      }
      expect(initApiClientAndOrg).not.toHaveBeenCalled();
      expect((await send({ message: 'GET_SESSION_USERNAME', data: { salesforceHost: apiHost } }, sender)).data).toEqual({
        username: 'admin@acme.test',
      });

      expect((await confirmSession(sender, apiToken)).error).toBeUndefined();
      for (const request of sessionRequests) {
        expect((await send(request, sender)).error).toBeUndefined();
      }
    });

    it('connects without a confirmation when the page uses the API session itself', async () => {
      mockCookies(apiToken);
      expect((await send({ message: 'GET_SESSION', data: { salesforceHost: apiHost } }, pageSender)).data).toEqual(sessionInfo);
    });

    it('connects an app tab, which is only opened once the account is settled', async () => {
      mockCookies('00D001!page');
      const sender = await appSender({ id: 33, cookieStoreId: 'container-a' }, apiToken);
      expect((await send({ message: 'GET_SESSION', data: { salesforceHost: apiHost } }, sender)).data).toEqual(sessionInfo);
    });
  });

  it('skips the confirmation only when Salesforce reports the same user on the page and the API host', async () => {
    const orgId = '00D5g000004tCpa';
    const pageHost = new URL(page).hostname;
    const sameUser = 'g000008KX1j' + orgId.slice(4);
    const otherUser = 'g000008ZZZZ' + orgId.slice(4);
    type StoredCookie = { value: string; domain?: string; hostOnly?: boolean; secure?: boolean };
    let cookies: Record<string, StoredCookie | null> = {};
    swMock.browser.cookies.get.mockImplementation(async ({ url, name }: { url: string; name: string }) => {
      const side = url === page ? 'page' : 'api';
      const stored = cookies[`${side}:${name}`];
      return stored ? { domain: side === 'page' ? pageHost : apiHost, hostOnly: true, secure: true, ...stored } : null;
    });
    const needsConfirmation = async (clientCookies: typeof cookies) => {
      cookies = { 'page:sid': { value: `${orgId}!page` }, 'api:sid': { value: `${orgId}!api` }, ...clientCookies };
      return ((await send({ message: 'GET_PAGE_SESSION' }, pageSender)).data as { needsConfirmation: boolean }).needsConfirmation;
    };
    const both = (pageCookie: StoredCookie, apiCookie: StoredCookie = { value: sameUser }) =>
      needsConfirmation({ 'page:sid_Client': pageCookie, 'api:sid_Client': apiCookie });

    expect(await both({ value: sameUser })).toBe(false);

    expect(await both({ value: sameUser, secure: false })).toBe(true);
    expect(await both({ value: sameUser }, { value: sameUser, secure: false })).toBe(true);
    expect(await both({ value: otherUser })).toBe(true);
    expect(await needsConfirmation({ 'api:sid_Client': { value: sameUser } })).toBe(true);
    expect(await needsConfirmation({ 'page:sid_Client': { value: sameUser } })).toBe(true);
    // A value for another org or a malformed value is not trusted
    const otherOrg = 'g000008KX1j' + 'g00000000ZZ';
    expect(await both({ value: otherOrg }, { value: otherOrg })).toBe(true);
    expect(await both({ value: 'short' }, { value: 'short' })).toBe(true);
    // Neither is a cookie another host can plant: a parent-domain cookie on either side, or one a sibling host shares
    expect(await both({ value: sameUser }, { value: sameUser, domain: '.salesforce.com', hostOnly: false })).toBe(true);
    expect(await both({ value: sameUser, domain: '.force.com', hostOnly: false })).toBe(true);
    expect(await both({ value: sameUser, domain: '.' + pageHost, hostOnly: false })).toBe(true);
  });

  it('lets a page tools tab confirm only the session it was opened for', async () => {
    swMock.browser.cookies.get.mockResolvedValue(cookie);
    const tab = await appSender({ id: 9, cookieStoreId: 'container-a' }, cookie.value);
    const binding = await sessionBinding(cookie.value);
    expect((await send({ message: 'CONFIRM_PAGE_SESSION', data: { sessionBinding: binding } }, tab)).error).toBeUndefined();
    expect(swMock.state.sessionStore[`confirmed-salesforce-session-${binding}`]).toBe(true);

    const other = await sessionBinding('00D001!other');
    expect((await send({ message: 'CONFIRM_PAGE_SESSION', data: { sessionBinding: other } }, tab)).error?.message).toMatch(
      /session changed/i,
    );
  });
});
