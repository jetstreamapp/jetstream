import { getBinaryFileRecordQueryMap } from '@jetstream/salesforce-api';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OauthClientUnavailableError } from '../../config/salesforce-oauth-client';
import { desktopRoutes } from '../../controllers/desktop.routes';
import { getOrgFromHeaderOrQuery, initApiConnection } from '../../utils/route.utils';
import { downloadAndZipFilesToDisk } from '../file-download.service';
import { registerIpc } from '../ipc.service';

type IpcHandler = (event: unknown, payload?: unknown) => Promise<unknown>;

const mocks = vi.hoisted(() => {
  const state = {
    handlers: new Map<string, (event: unknown, payload?: unknown) => Promise<unknown>>(),
    deepLinkListeners: new Map<string, (params: Record<string, string>) => void>(),
    appData: {} as Record<string, unknown>,
    orgStorageBound: false,
  };
  return {
    state,
    verifyAuthToken: vi.fn(),
    logout: vi.fn(),
    bindOrgStorageToUser: vi.fn(() => {
      state.orgStorageBound = true;
    }),
    clearOrgState: vi.fn(() => {
      state.orgStorageBound = false;
    }),
    saveAuthResponseToAppData: vi.fn(),
    clearDataHistoryScope: vi.fn(),
    clearRecentDocuments: vi.fn(),
    isAccountScopeCurrent: vi.fn(),
    scopeRecentFilesToUser: vi.fn(),
    openExternalSafe: vi.fn(),
    salesforceOauthInit: vi.fn(),
    salesforceOauthCallback: vi.fn(),
    initConnectionFromOAuthResponse: vi.fn(),
    revokeReplacedOrgTokens: vi.fn(),
    getSalesforceOrgById: vi.fn(),
    captureAccountScope: vi.fn(),
    getOrgSessionId: vi.fn(),
    otherWindow: { webContents: { id: 2, isDestroyed: () => false, send: vi.fn() } },
    sender: { id: 1, isDestroyed: vi.fn(() => false), send: vi.fn() },
    OrgFileReadError: class OrgFileReadError extends Error {},
    AccountChangedError: class AccountChangedError extends Error {
      constructor() {
        super('The signed-in Jetstream account changed while this org was being connected, so it was not saved. Please try again.');
      }
    },
  };
});

vi.mock('electron', () => ({
  app: { getPath: vi.fn() },
  BrowserWindow: { getAllWindows: () => [{ webContents: mocks.sender }, mocks.otherWindow] },
  dialog: {},
  ipcMain: { handle: (key: string, handler: IpcHandler) => mocks.state.handlers.set(key, handler) },
  shell: {},
}));
vi.mock('electron-log', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('jwt-decode', () => ({ jwtDecode: vi.fn(() => ({})) }));
vi.mock('oauth4webapi', () => ({ ResponseBodyError: class ResponseBodyError extends Error {} }));
vi.mock('@jetstream/salesforce-api', () => ({
  ApiConnection: vi.fn(),
  getApiRequestFactoryFn: vi.fn(),
  getBinaryFileRecordQueryMap: vi.fn(),
  getUntrustedCertificateErrorMessage: vi.fn(),
}));
vi.mock('@jetstream/salesforce-oauth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/salesforce-oauth')>()),
  salesforceOauthInit: mocks.salesforceOauthInit,
  salesforceOauthCallback: mocks.salesforceOauthCallback,
}));
vi.mock('../../browser/settings-window', () => ({ openSettingsWindow: vi.fn() }));
vi.mock('../../config/auto-updater', () => ({
  checkForUpdates: vi.fn(),
  getCurrentUpdateStatus: vi.fn(),
  getUpdatePolicy: vi.fn(),
  installUpdate: vi.fn(),
  refreshUpdatePolicy: vi.fn(),
}));
vi.mock('../../config/environment', () => ({
  ENV: {
    CLIENT_URL: 'app://jetstream/client/index.html',
    SERVER_URL: 'https://desktop.test',
    SFDC_API_VERSION: '66.0',
    DESKTOP_SFDC_CLIENT_ID: 'connected-app-client-id',
    DESKTOP_SFDC_ECA_CLIENT_ID: 'eca-client-id',
  },
}));
vi.mock('../../config/error-tracker', () => ({ initMainErrorTracker: vi.fn() }));
vi.mock('../../config/system-certificates', () => ({ applySystemCertificateTrust: vi.fn() }));
vi.mock('../../controllers/desktop.routes', () => ({ desktopRoutes: { match: vi.fn() } }));
vi.mock('../../utils/utils', () => ({ clearRecentDocuments: mocks.clearRecentDocuments }));
vi.mock('../../utils/route.utils', () => ({
  getOrgFromHeaderOrQuery: vi.fn(),
  handleErrorResponse: (error: Error) =>
    new Response(JSON.stringify({ error: true, message: error.message }), { status: 400, statusText: 'Bad Request' }),
  initApiConnection: vi.fn(),
}));
vi.mock('../../utils/url.utils', () => ({ openExternalSafe: mocks.openExternalSafe }));
vi.mock('../api.service', () => ({ logout: mocks.logout, verifyAuthToken: mocks.verifyAuthToken }));
vi.mock('../data-history-file.service', () => ({
  abortDataHistoryStreamsForSender: vi.fn(),
  clearDataHistoryScope: mocks.clearDataHistoryScope,
  getDataHistoryFolderPath: vi.fn(),
  handleDataHistoryOp: vi.fn(),
  setDataHistoryFolderPath: vi.fn(),
}));
vi.mock('../deep-link.service', () => ({
  deepLink: {
    once: (
      action: string,
      onExpected: (params: Record<string, string>) => void,
      isExpected: (params: Record<string, string>) => boolean,
    ) => {
      const listener = (params: Record<string, string>) => {
        if (isExpected(params)) {
          onExpected(params);
        }
      };
      mocks.state.deepLinkListeners.set(action, listener);
      // Like the real service, only ever removes its own listener
      return () => {
        if (mocks.state.deepLinkListeners.get(action) === listener) {
          mocks.state.deepLinkListeners.delete(action);
        }
      };
    },
  },
}));
vi.mock('../file-download.service', () => ({ downloadAndZipFilesToDisk: vi.fn(), downloadBulkApiFileAndSaveToDisk: vi.fn() }));
vi.mock('../preferences-broadcast.service', () => ({ broadcastPreferencesChanged: vi.fn() }));
vi.mock('../recent-files.service', () => ({ scopeRecentFilesToUser: mocks.scopeRecentFilesToUser }));
vi.mock('../sfdc-oauth.service', () => ({
  AccountChangedError: mocks.AccountChangedError,
  initConnectionFromOAuthResponse: mocks.initConnectionFromOAuthResponse,
  revokeReplacedOrgTokens: mocks.revokeReplacedOrgTokens,
}));
vi.mock('../persistence.service', () => ({
  getAppData: () => mocks.state.appData,
  setAppData: (appData: Record<string, unknown>) => {
    mocks.state.appData = appData;
  },
  saveAuthResponseToAppData: (...args: unknown[]) => {
    mocks.saveAuthResponseToAppData(...args);
    const { accessToken, deviceId, userProfile } = args[0] as { accessToken: string; deviceId: string; userProfile: unknown };
    mocks.state.appData = { ...mocks.state.appData, accessToken, deviceId, userProfile, lastChecked: Date.now() };
  },
  getFullUserProfile: () => {
    if (!mocks.state.appData.userProfile) {
      throw new Error('User profile not found');
    }
    return { id: 'user-1', full: true };
  },
  isOrgStorageBound: () => mocks.state.orgStorageBound,
  bindOrgStorageToUser: mocks.bindOrgStorageToUser,
  clearOrgState: mocks.clearOrgState,
  captureAccountScope: mocks.captureAccountScope,
  isAccountScopeCurrent: mocks.isAccountScopeCurrent,
  OrgFileReadError: mocks.OrgFileReadError,
  getOrgSessionId: mocks.getOrgSessionId,
  getSalesforceOrgById: mocks.getSalesforceOrgById,
  getUserPreferences: vi.fn(),
  setDownloadFolderPath: vi.fn(),
  updateUserPreferencesFromRenderer: vi.fn(),
}));

const trustedFrame = { parent: null, url: 'app://jetstream/client/index.html#/query' };
const { sender, otherWindow } = mocks;

/** Invokes a registered IPC handler the way Electron does for a call from the app's own page */
function invoke(channel: string, payload?: unknown, senderFrame: unknown = trustedFrame) {
  const handler = mocks.state.handlers.get(channel);
  if (!handler) {
    throw new Error(`No handler registered for ${channel}`);
  }
  return handler({ sender, senderFrame }, payload);
}

const userProfile = { id: 'user-1', name: 'User One' };
const verifySuccess = { success: true, userProfile, encryptionKey: 'ab'.repeat(32) };

function signIn(overrides: Record<string, unknown> = {}) {
  mocks.state.appData = { deviceId: 'device-1', accessToken: 'token-1', userProfile, lastChecked: Date.now(), ...overrides };
  mocks.state.orgStorageBound = true;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

/** Deep-link callback the browser relay page sends once the user authenticates */
function deliverLoginCallback(token: string, accessToken = 'login-token') {
  const listener = mocks.state.deepLinkListeners.get('auth');
  if (!listener) {
    throw new Error('No login flow is waiting for a callback');
  }
  listener({ token, accessToken });
}

/** The nonce the login handler put in the browser url, which the callback has to echo back */
function getLoginNonce() {
  const loginUrl = new URL(mocks.openExternalSafe.mock.lastCall![0]);
  return loginUrl.searchParams.get('token')!;
}

describe('ipc.service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.deepLinkListeners.clear();
    mocks.state.appData = { deviceId: 'device-1' };
    mocks.state.orgStorageBound = false;
    mocks.clearDataHistoryScope.mockResolvedValue(undefined);
    mocks.logout.mockResolvedValue({ success: true });
    sender.isDestroyed.mockReturnValue(false);
    sender.send.mockReset();
    registerIpc();
  });

  describe('sender validation', () => {
    it('serves a call from the app page', async () => {
      await expect(invoke('checkAuth')).resolves.toBeUndefined();
    });

    it.each([
      ['an external page', { parent: null, url: 'https://evil.example/' }],
      ['a subframe of the app', { parent: {}, url: 'app://jetstream/client/index.html' }],
      ['a frame that has gone away', null],
    ])('refuses a call from %s without running the handler', async (_description, senderFrame) => {
      signIn();

      await expect(invoke('logout', undefined, senderFrame)).rejects.toThrow('not made by the Jetstream app');

      expect(mocks.logout).not.toHaveBeenCalled();
      expect(mocks.state.appData.accessToken).toBe('token-1');
    });
  });

  describe('login', () => {
    async function startLogin() {
      await invoke('login');
      return getLoginNonce();
    }

    it('signs in once the callback is verified', async () => {
      mocks.verifyAuthToken.mockResolvedValue(verifySuccess);
      const nonce = await startLogin();

      deliverLoginCallback(nonce);

      await vi.waitFor(() => expect(sender.send).toHaveBeenCalled());
      expect(mocks.bindOrgStorageToUser).toHaveBeenCalledWith({ userId: 'user-1', encryptionKey: verifySuccess.encryptionKey });
      expect(mocks.scopeRecentFilesToUser).toHaveBeenCalledWith('user-1');
      expect(mocks.state.appData.accessToken).toBe('login-token');
    });

    it('keeps waiting for its own callback when one from an earlier attempt arrives', async () => {
      mocks.verifyAuthToken.mockResolvedValue(verifySuccess);
      const nonce = await startLogin();

      deliverLoginCallback('nonce-of-an-earlier-attempt', 'stale-token');
      deliverLoginCallback(nonce);

      await vi.waitFor(() => expect(sender.send).toHaveBeenCalled());
      expect(sender.send).toHaveBeenCalledExactlyOnceWith('authenticate', expect.objectContaining({ success: true }));
      expect(mocks.verifyAuthToken).toHaveBeenCalledTimes(1);
    });

    it('still signs in the other windows when the one that started the login was closed', async () => {
      mocks.verifyAuthToken.mockResolvedValue(verifySuccess);
      const nonce = await startLogin();
      sender.isDestroyed.mockReturnValue(true);
      sender.send.mockImplementation(() => {
        throw new TypeError('Object has been destroyed');
      });

      deliverLoginCallback(nonce);

      await vi.waitFor(() => expect(otherWindow.webContents.send).toHaveBeenCalledWith('session-changed'));
      expect(mocks.state.appData.accessToken).toBe('login-token');
    });

    it('tells only the other windows that an account signed in', async () => {
      mocks.verifyAuthToken.mockResolvedValue(verifySuccess);
      const nonce = await startLogin();

      deliverLoginCallback(nonce);

      await vi.waitFor(() => expect(otherWindow.webContents.send).toHaveBeenCalledWith('session-changed'));
      expect(sender.send).not.toHaveBeenCalledWith('session-changed');
    });

    it('does not restore a session when the user signs out while the login callback is being verified', async () => {
      const verification = deferred<typeof verifySuccess>();
      mocks.verifyAuthToken.mockReturnValue(verification.promise);
      const nonce = await startLogin();
      deliverLoginCallback(nonce);

      await invoke('logout');
      verification.resolve(verifySuccess);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mocks.saveAuthResponseToAppData).not.toHaveBeenCalled();
      expect(mocks.bindOrgStorageToUser).not.toHaveBeenCalled();
      expect(mocks.state.appData.accessToken).toBeUndefined();
      expect(sender.send).not.toHaveBeenCalled();
    });

    it('stops listening for a login callback once the user signs out', async () => {
      await startLogin();
      expect(mocks.state.deepLinkListeners.has('auth')).toBe(true);

      await invoke('logout');

      expect(mocks.state.deepLinkListeners.has('auth')).toBe(false);
    });

    it('ignores the callback of a login that a newer login replaced while it was being verified', async () => {
      const firstVerification = deferred<typeof verifySuccess>();
      mocks.verifyAuthToken.mockReturnValueOnce(firstVerification.promise);
      const firstNonce = await startLogin();
      deliverLoginCallback(firstNonce, 'first-token');

      mocks.verifyAuthToken.mockResolvedValueOnce(verifySuccess);
      const secondNonce = await startLogin();
      firstVerification.resolve({ ...verifySuccess, userProfile: { id: 'someone-else', name: 'Someone Else' } });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.bindOrgStorageToUser).not.toHaveBeenCalled();

      deliverLoginCallback(secondNonce, 'second-token');
      await vi.waitFor(() => expect(mocks.bindOrgStorageToUser).toHaveBeenCalledTimes(1));
      expect(mocks.bindOrgStorageToUser).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }));
      expect(mocks.state.appData.accessToken).toBe('second-token');
    });
  });

  describe('logout', () => {
    it('ends the session locally: profile, org binding and history scope', async () => {
      signIn();

      await invoke('logout');

      expect(mocks.logout).toHaveBeenCalledWith({ deviceId: 'device-1', accessToken: 'token-1' });
      expect(mocks.state.appData).toMatchObject({ deviceId: 'device-1', accessToken: undefined, userProfile: undefined });
      expect(mocks.clearOrgState).toHaveBeenCalledTimes(1);
      expect(mocks.clearDataHistoryScope).toHaveBeenCalledTimes(1);
      expect(mocks.clearRecentDocuments).toHaveBeenCalledTimes(1);
    });

    it('tells the other windows once the session is gone, without waiting for the server', async () => {
      signIn();
      const serverLogout = deferred<{ success: boolean }>();
      mocks.logout.mockReturnValueOnce(serverLogout.promise);
      let sessionSeenByOtherWindow: Promise<unknown> | undefined;
      otherWindow.webContents.send.mockImplementationOnce(() => {
        sessionSeenByOtherWindow = invoke('checkAuth');
      });

      const loggingOut = invoke('logout');

      await vi.waitFor(() => expect(otherWindow.webContents.send).toHaveBeenCalledWith('session-changed'));
      await expect(sessionSeenByOtherWindow).resolves.toBeUndefined();
      expect(sender.send).not.toHaveBeenCalled();
      serverLogout.resolve({ success: true });
      await loggingOut;
    });

    it('signs out locally even when the server cannot be reached', async () => {
      signIn();
      mocks.logout.mockResolvedValue({ success: false, error: 'Could not reach the server.' });

      await invoke('logout');

      expect(mocks.state.appData.accessToken).toBeUndefined();
      expect(mocks.clearOrgState).toHaveBeenCalledTimes(1);
    });

    it('keeps a login the user started while the server was still signing them out', async () => {
      signIn();
      const serverLogout = deferred<{ success: boolean }>();
      mocks.logout.mockReturnValueOnce(serverLogout.promise);
      mocks.verifyAuthToken.mockResolvedValue(verifySuccess);

      const loggingOut = invoke('logout');
      await vi.waitFor(() => expect(mocks.logout).toHaveBeenCalledWith({ deviceId: 'device-1', accessToken: 'token-1' }));
      expect(mocks.state.orgStorageBound).toBe(false);
      expect(mocks.state.appData.accessToken).toBeUndefined();
      expect(mocks.clearDataHistoryScope).toHaveBeenCalledTimes(1);
      await expect(invoke('checkAuth')).resolves.toBeUndefined();
      const loggingIn = invoke('login');
      expect(mocks.openExternalSafe).not.toHaveBeenCalled();

      serverLogout.resolve({ success: true });
      await Promise.all([loggingOut, loggingIn]);
      deliverLoginCallback(getLoginNonce());
      await vi.waitFor(() => expect(mocks.state.appData.accessToken).toBe('login-token'));
    });
  });

  describe('request', () => {
    const requestPayload = {
      url: 'app://jetstream/api/query',
      request: { method: 'GET', url: 'app://jetstream/api/query', headers: {} },
    };

    it('returns a successful empty 204 through IPC', async () => {
      const handler = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
      vi.mocked(desktopRoutes.match).mockReturnValue({ handler, params: {} } as never);
      vi.mocked(getOrgFromHeaderOrQuery).mockReturnValue(undefined);

      await expect(invoke('request', requestPayload)).resolves.toMatchObject({ status: 204, body: undefined });
    });

    it('returns a CSV response as text', async () => {
      const handler = vi.fn(async () => new Response('Id,Name\n1,Acme', { headers: { 'content-type': 'text/csv; charset=UTF-8' } }));
      vi.mocked(desktopRoutes.match).mockReturnValue({ handler, params: {} } as never);

      await expect(invoke('request', requestPayload)).resolves.toMatchObject({ status: 200, body: 'Id,Name\n1,Acme' });
    });

    it('answers with the error response when the saved orgs cannot be read', async () => {
      const handler = vi.fn();
      vi.mocked(desktopRoutes.match).mockReturnValue({ handler, params: {} } as never);
      vi.mocked(getOrgFromHeaderOrQuery).mockImplementation(() => {
        throw new mocks.OrgFileReadError('Your saved orgs could not be read.');
      });

      await expect(invoke('request', requestPayload)).resolves.toMatchObject({
        status: 400,
        body: { error: true, message: 'Your saved orgs could not be read.' },
      });
      expect(handler).not.toHaveBeenCalled();
    });

    it('answers with the error response when the app the org is connected with is not configured', async () => {
      const handler = vi.fn();
      vi.mocked(desktopRoutes.match).mockReturnValue({ handler, params: {} } as never);
      vi.mocked(getOrgFromHeaderOrQuery).mockImplementation(() => {
        throw new OauthClientUnavailableError();
      });

      await expect(invoke('request', requestPayload)).resolves.toMatchObject({
        status: 400,
        body: { error: true, message: expect.stringContaining('not configured to connect with the external client app') },
      });
      expect(handler).not.toHaveBeenCalled();
    });

    it('does not hide an unexpected failure while looking up the org', async () => {
      vi.mocked(desktopRoutes.match).mockReturnValue({ handler: vi.fn(), params: {} } as never);
      vi.mocked(getOrgFromHeaderOrQuery).mockImplementation(() => {
        throw new Error('boom');
      });

      await expect(invoke('request', requestPayload)).rejects.toThrow('boom');
    });
  });

  describe('downloadZipToFile', () => {
    it.each([true, false])('ties the queried files to the starting account (scope current: %s)', async (current) => {
      const scope = { sessionId: 'session-a', jetstreamUserId: 'user-a' };
      mocks.captureAccountScope.mockReset().mockReturnValue(scope);
      let activeScope = scope;
      mocks.isAccountScopeCurrent.mockImplementation((startedFor) => startedFor === activeScope);
      const query = deferred<{ queryResults: { records: unknown[] } }>();
      const connection = { query: { query: vi.fn(() => query.promise) } };
      vi.mocked(initApiConnection).mockReturnValueOnce({ jetstreamConn: connection } as never);
      vi.mocked(getBinaryFileRecordQueryMap).mockReturnValueOnce({
        Attachment: { getQuery: () => ['SOQL'], transformToBinaryFileDownload: () => [] },
      } as never);

      const download = invoke('downloadZipToFile', {
        orgId: 'org',
        sobject: 'Attachment',
        recordIds: ['record'],
        fileName: 'files.zip',
        jobId: 'job',
      });
      expect(connection.query.query).toHaveBeenCalled();
      if (!current) {
        activeScope = { sessionId: 'session-b', jetstreamUserId: 'user-b' };
        mocks.captureAccountScope.mockReturnValue(activeScope);
      }
      query.resolve({ queryResults: { records: [] } });
      const result = await download;

      if (current) {
        expect(downloadAndZipFilesToDisk).toHaveBeenCalledWith(connection, [], 'files.zip', 'job', scope, sender);
      } else {
        expect(result).toMatchObject({ success: false, error: expect.stringContaining('account changed') });
        expect(downloadAndZipFilesToDisk).not.toHaveBeenCalled();
      }
    });
  });

  describe('addOrg', () => {
    const addOrgPayload = { loginUrl: 'https://login.salesforce.com', orgGroupId: 'group-1' };
    const scopeAtClick = { sessionId: 'session-a', jetstreamUserId: 'user-1' };
    const scopeAfterwards = { sessionId: 'session-b', jetstreamUserId: 'user-2' };

    beforeEach(() => {
      mocks.salesforceOauthInit.mockResolvedValue({
        authorizationUrl: new URL('https://login.salesforce.com/authorize'),
        code_verifier: 'verifier',
        nonce: 'nonce',
        state: 'state',
      });
      mocks.salesforceOauthCallback.mockResolvedValue({
        access_token: 'access',
        refresh_token: 'refresh',
        userInfo: { user_id: '005', organization_id: '00D', urls: { custom_domain: 'https://acme.my.salesforce.com' } },
      });
      mocks.initConnectionFromOAuthResponse.mockResolvedValue({ uniqueId: '00D-005' });
      mocks.captureAccountScope.mockReturnValueOnce(scopeAtClick).mockReturnValue(scopeAfterwards);
      mocks.getOrgSessionId.mockReturnValue('session-a');
    });

    function deliverAddOrgCallback(state = 'state') {
      const listener = mocks.state.deepLinkListeners.get('addOrg');
      if (!listener) {
        throw new Error('No add org flow is waiting for a callback');
      }
      listener({ code: 'code', state });
    }

    it('saves the org for the account that started the flow, even if another account is signed in by the callback', async () => {
      await invoke('addOrg', addOrgPayload);

      deliverAddOrgCallback();

      await vi.waitFor(() => expect(sender.send).toHaveBeenCalledWith('org-added', { uniqueId: '00D-005' }));
      expect(mocks.initConnectionFromOAuthResponse).toHaveBeenCalledWith(
        expect.objectContaining({ accountScope: scopeAtClick, orgGroupId: 'group-1' }),
      );
    });

    it('sends the added org without its stored token', async () => {
      mocks.initConnectionFromOAuthResponse.mockResolvedValue({ uniqueId: '00D-005', accessToken: 'stored-token' });
      await invoke('addOrg', addOrgPayload);

      deliverAddOrgCallback();

      await vi.waitFor(() => expect(sender.send).toHaveBeenCalledExactlyOnceWith('org-added', { uniqueId: '00D-005' }));
    });

    it('ignores the callback of an earlier attempt', async () => {
      await invoke('addOrg', addOrgPayload);

      deliverAddOrgCallback('state-of-an-earlier-attempt');
      deliverAddOrgCallback();

      await vi.waitFor(() => expect(sender.send).toHaveBeenCalled());
      expect(sender.send).toHaveBeenCalledExactlyOnceWith('org-added', { uniqueId: '00D-005' });
    });

    it('shows the org storage error when saving the org fails', async () => {
      mocks.initConnectionFromOAuthResponse.mockRejectedValue(new mocks.OrgFileReadError('Could not read saved orgs.'));
      await invoke('addOrg', addOrgPayload);
      deliverAddOrgCallback();
      await vi.waitFor(() =>
        expect(sender.send).toHaveBeenCalledWith('toast-message', { type: 'error', message: 'Could not read saved orgs.' }),
      );
    });

    it('tells the user the org was not saved when the account changed during the connection', async () => {
      mocks.initConnectionFromOAuthResponse.mockRejectedValue(new mocks.AccountChangedError());
      await invoke('addOrg', addOrgPayload);

      deliverAddOrgCallback();

      await vi.waitFor(() =>
        expect(sender.send).toHaveBeenCalledWith('toast-message', {
          type: 'error',
          message: expect.stringContaining('account changed while this org was being connected'),
        }),
      );
      expect(sender.send).not.toHaveBeenCalledWith('org-added', expect.anything());
    });

    it('connects with the connected app when no client is chosen', async () => {
      await invoke('addOrg', addOrgPayload);
      deliverAddOrgCallback();

      await vi.waitFor(() => expect(sender.send).toHaveBeenCalledWith('org-added', { uniqueId: '00D-005' }));
      expect(mocks.salesforceOauthInit).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'connected-app-client-id' }));
      expect(mocks.salesforceOauthCallback).toHaveBeenCalledWith(
        expect.objectContaining({ clientId: 'connected-app-client-id' }),
        expect.anything(),
        expect.anything(),
      );
      expect(mocks.initConnectionFromOAuthResponse).toHaveBeenCalledWith(expect.objectContaining({ oauthClient: 'CONNECTED_APP' }));
    });

    it('connects and saves the org with the external client app when chosen', async () => {
      await invoke('addOrg', { ...addOrgPayload, oauthClient: 'ECA' });
      deliverAddOrgCallback();

      await vi.waitFor(() => expect(sender.send).toHaveBeenCalledWith('org-added', { uniqueId: '00D-005' }));
      expect(mocks.salesforceOauthInit).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'eca-client-id' }));
      expect(mocks.initConnectionFromOAuthResponse).toHaveBeenCalledWith(expect.objectContaining({ oauthClient: 'ECA' }));
    });

    it('reports a missing external client app to the dialog instead of showing a toast', async () => {
      await invoke('addOrg', { ...addOrgPayload, oauthClient: 'ECA' });
      const listener = mocks.state.deepLinkListeners.get('addOrg');
      mocks.salesforceOauthCallback.mockRejectedValue(new Error('authorization failed'));
      listener?.({ error: 'invalid_client', error_description: 'app must be installed into org', state: 'state' });

      await vi.waitFor(() =>
        expect(sender.send).toHaveBeenCalledWith('org-add-failed', {
          error: 'app_not_installed',
          oauthClient: 'ECA',
          message: expect.stringContaining('external client app package is not installed'),
        }),
      );
      expect(sender.send).not.toHaveBeenCalledWith('toast-message', expect.anything());
    });

    it('shows a toast when the connected app is refused, since the dialog has no other app to offer', async () => {
      await invoke('addOrg', addOrgPayload);
      const listener = mocks.state.deepLinkListeners.get('addOrg');
      mocks.salesforceOauthCallback.mockRejectedValue(new Error('authorization failed'));
      listener?.({ error: 'invalid_client', error_description: 'app must be installed into org', state: 'state' });

      await vi.waitFor(() =>
        expect(sender.send).toHaveBeenCalledWith('toast-message', {
          type: 'error',
          message: expect.stringContaining('only allows connected apps that an admin has installed'),
        }),
      );
      expect(sender.send).not.toHaveBeenCalledWith('org-add-failed', expect.anything());
    });

    it.each(['ECA', 'CONNECTED_APP'])('sends nothing when %s is refused after the window was closed', async (oauthClient) => {
      await invoke('addOrg', { ...addOrgPayload, oauthClient });
      const listener = mocks.state.deepLinkListeners.get('addOrg');
      mocks.salesforceOauthCallback.mockRejectedValue(new Error('authorization failed'));
      sender.isDestroyed.mockReturnValue(true);
      listener?.({ error: 'invalid_client', error_description: 'app must be installed into org', state: 'state' });

      await vi.waitFor(() => expect(sender.isDestroyed).toHaveBeenCalled());
      expect(sender.send).not.toHaveBeenCalled();
    });

    it('stops waiting for the Salesforce callback when the user signs out', async () => {
      await invoke('addOrg', addOrgPayload);
      expect(mocks.state.deepLinkListeners.has('addOrg')).toBe(true);

      await invoke('logout');

      expect(mocks.state.deepLinkListeners.has('addOrg')).toBe(false);
    });

    it('stops waiting for the Salesforce callback when the server rejects the session', async () => {
      signIn({ lastChecked: Date.now() - 4 * 60 * 60 * 1000 });
      mocks.verifyAuthToken.mockResolvedValue({ success: false, error: 'Invalid session' });
      await invoke('addOrg', addOrgPayload);

      await invoke('checkAuth');

      expect(mocks.state.deepLinkListeners.has('addOrg')).toBe(false);
    });

    it('stops waiting for the Salesforce callback when a different account signs in', async () => {
      mocks.verifyAuthToken.mockResolvedValue(verifySuccess);
      await invoke('addOrg', addOrgPayload);
      await invoke('login');
      // The new login switches the org session from the one the org flow started in
      mocks.getOrgSessionId.mockReturnValueOnce('session-a').mockReturnValue('session-b');

      deliverLoginCallback(getLoginNonce());

      await vi.waitFor(() => expect(mocks.bindOrgStorageToUser).toHaveBeenCalled());
      expect(mocks.state.deepLinkListeners.has('addOrg')).toBe(false);
    });

    it('keeps waiting when the same session is simply re-verified', async () => {
      signIn({ lastChecked: Date.now() - 4 * 60 * 60 * 1000 });
      mocks.verifyAuthToken.mockResolvedValue(verifySuccess);
      await invoke('addOrg', addOrgPayload);

      await invoke('checkAuth');

      expect(mocks.state.deepLinkListeners.has('addOrg')).toBe(true);
    });
  });

  describe('checkAuth', () => {
    /** Past the 3 hour interval, so the next check goes to the server */
    const staleCheck = () => Date.now() - 4 * 60 * 60 * 1000;

    it('returns the cached session without asking the server while the last check is recent', async () => {
      signIn();

      await expect(invoke('checkAuth')).resolves.toEqual({
        userProfile: { id: 'user-1', full: true },
        authInfo: { deviceId: 'device-1', accessToken: 'token-1' },
      });
      expect(mocks.verifyAuthToken).not.toHaveBeenCalled();
    });

    it('keeps the cached session and org binding when the server cannot be reached', async () => {
      signIn({ lastChecked: staleCheck() });
      mocks.verifyAuthToken.mockResolvedValue({ success: false, networkError: true, error: 'offline' });

      await expect(invoke('checkAuth')).resolves.toEqual({
        userProfile: { id: 'user-1', full: true },
        authInfo: { deviceId: 'device-1', accessToken: 'token-1' },
      });

      expect(mocks.state.appData.accessToken).toBe('token-1');
      expect(mocks.clearOrgState).not.toHaveBeenCalled();
      expect(mocks.state.orgStorageBound).toBe(true);
    });

    it('tears the session down exactly like a logout when the server rejects it', async () => {
      signIn({ lastChecked: staleCheck() });
      mocks.verifyAuthToken.mockResolvedValue({ success: false, error: 'Invalid session' });

      await expect(invoke('checkAuth')).resolves.toBeUndefined();

      expect(mocks.state.appData).toMatchObject({ deviceId: 'device-1', accessToken: undefined, userProfile: undefined });
      // The org binding is what lets Salesforce requests and downloads resolve a connection
      expect(mocks.clearOrgState).toHaveBeenCalledTimes(1);
      expect(mocks.state.orgStorageBound).toBe(false);
      expect(mocks.clearDataHistoryScope).toHaveBeenCalledTimes(1);
      expect(mocks.clearRecentDocuments).toHaveBeenCalledTimes(1);
      expect(otherWindow.webContents.send).toHaveBeenCalledWith('session-changed');
      // Nothing to tell the server: it is the one that rejected the session
      expect(mocks.logout).not.toHaveBeenCalled();
    });

    it('does not cancel a login the user started while the rejected session was being checked', async () => {
      signIn({ lastChecked: staleCheck() });
      const verification = deferred<{ success: false; error: string }>();
      mocks.verifyAuthToken.mockReturnValueOnce(verification.promise);
      const check = invoke('checkAuth');

      await invoke('login');
      verification.resolve({ success: false, error: 'Invalid session' });
      await check;

      expect(mocks.state.deepLinkListeners.has('auth')).toBe(true);
    });

    it('leaves a newer login intact when the old token is rejected after a concurrent login completed', async () => {
      signIn({ lastChecked: staleCheck() });
      const verification = deferred<{ success: false; error: string }>();
      mocks.verifyAuthToken.mockReturnValueOnce(verification.promise);
      const check = invoke('checkAuth');

      mocks.state.appData = { ...mocks.state.appData, accessToken: 'newer-token' };
      verification.resolve({ success: false, error: 'Invalid session' });

      await expect(check).resolves.toEqual({
        userProfile: { id: 'user-1', full: true },
        authInfo: { deviceId: 'device-1', accessToken: 'newer-token' },
      });
      expect(mocks.clearOrgState).not.toHaveBeenCalled();
      expect(mocks.state.appData.accessToken).toBe('newer-token');
    });

    it('does not write a verified session back after a logout started while it was verifying', async () => {
      signIn({ lastChecked: staleCheck() });
      const verification = deferred<typeof verifySuccess>();
      mocks.verifyAuthToken.mockReturnValueOnce(verification.promise);
      const check = invoke('checkAuth');

      await invoke('logout');
      verification.resolve(verifySuccess);

      await expect(check).resolves.toBeUndefined();
      expect(mocks.state.appData.accessToken).toBeUndefined();
      expect(mocks.bindOrgStorageToUser).not.toHaveBeenCalled();
    });

    it('binds org storage and the account recent files after a successful verification', async () => {
      signIn({ lastChecked: staleCheck() });
      mocks.verifyAuthToken.mockResolvedValue(verifySuccess);

      await invoke('checkAuth');

      expect(mocks.bindOrgStorageToUser).toHaveBeenCalledWith({ userId: 'user-1', encryptionKey: verifySuccess.encryptionKey });
      expect(mocks.scopeRecentFilesToUser).toHaveBeenCalledWith('user-1');
    });
  });
});
