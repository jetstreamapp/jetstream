import { BooleanQueryParamSchema } from '@jetstream/api-types';
import {
  AuthenticateFailurePayload,
  AuthenticateSuccessPayload,
  DesktopAuthInfo,
  DownloadFileResult,
  DownloadZipPayload,
  ElectronApiRequestResponse,
  GooglePickerResult,
  IcpResponse,
  IpcEventChannel,
} from '@jetstream/desktop/types';
import {
  ApiConnection,
  getApiRequestFactoryFn,
  getBinaryFileRecordQueryMap,
  getUntrustedCertificateErrorMessage,
} from '@jetstream/salesforce-api';
import * as oauthService from '@jetstream/salesforce-oauth';
import { HTTP } from '@jetstream/shared/constants';
import type { Method } from '@jetstream/shared/utils';
import {
  AddOrgError,
  getSalesforceOauthClient,
  isRecoverableAddOrgError,
  JetstreamEventStreamFilePayload,
  UserProfileUi,
} from '@jetstream/types';
import { addHours, fromUnixTime } from 'date-fns';
import { app, dialog, ipcMain, shell } from 'electron';
import logger from 'electron-log';
import { jwtDecode } from 'jwt-decode';
import { ResponseBodyError } from 'oauth4webapi';
import { z } from 'zod';
import { openSettingsWindow } from '../browser/settings-window';
import { checkForUpdates, getCurrentUpdateStatus, getUpdatePolicy, installUpdate, refreshUpdatePolicy } from '../config/auto-updater';
import { ENV } from '../config/environment';
import { initMainErrorTracker } from '../config/error-tracker';
import { getDesktopSalesforceOauthClientId, OauthClientUnavailableError } from '../config/salesforce-oauth-client';
import { applySystemCertificateTrust } from '../config/system-certificates';
import { desktopRoutes } from '../controllers/desktop.routes';
import { isTrustedIpcSender } from '../utils/ipc-sender.utils';
import { isOpenableFileType, resolveOpenableFile } from '../utils/openable-file-registry';
import { getOrgFromHeaderOrQuery, handleErrorResponse, initApiConnection } from '../utils/route.utils';
import { openExternalSafe } from '../utils/url.utils';
import { clearRecentDocuments } from '../utils/utils';
import { AuthResponseSuccess, logout, verifyAuthToken } from './api.service';
import {
  abortDataHistoryStreamsForSender,
  clearDataHistoryScope,
  getDataHistoryFolderPath,
  handleDataHistoryOp,
  setDataHistoryFolderPath,
} from './data-history-file.service';
import { deepLink } from './deep-link.service';
import { downloadAndZipFilesToDisk, downloadBulkApiFileAndSaveToDisk } from './file-download.service';
import * as dataService from './persistence.service';
import { broadcastPreferencesChanged } from './preferences-broadcast.service';
import { scopeRecentFilesToUser } from './recent-files.service';
import { broadcastSessionChanged } from './session-broadcast.service';
import { AccountChangedError, initConnectionFromOAuthResponse } from './sfdc-oauth.service';

type MainIpcHandler<Key extends keyof ElectronApiRequestResponse> = (
  event: Electron.IpcMainInvokeEvent,
  payload: Parameters<ElectronApiRequestResponse[Key]>[0],
) => ReturnType<ElectronApiRequestResponse[Key]>;

function registerHandler<Key extends keyof ElectronApiRequestResponse>(key: Key, handler: MainIpcHandler<Key>) {
  ipcMain.handle(key, async (event, payload) => {
    if (!isTrustedIpcSender(event)) {
      logger.warn(`[IPC] Refusing '${key}' from a frame that is not the app's own page`, event.senderFrame?.url);
      throw new Error('Request was not made by the Jetstream app');
    }
    return handler(event, payload);
  });
}

/** Abandon an OAuth flow whose callback never arrived, so its listener does not leak */
const DEEP_LINK_FLOW_TIMEOUT_MS = 900000; // 15 minutes

/** Cancel function for the in-flight flow of each deep-link action, keyed by action name */
const pendingDeepLinkFlows = new Map<string, () => void>();

/**
 * Register a one-shot deep-link listener for an OAuth-style flow, cancelling whatever flow was
 * already pending for the same action.
 *
 * A deep-link event is dispatched to EVERY listener registered for its action, so without this a
 * second "Login" / "Add Org" click (e.g. the first one opened the wrong browser profile) would leave
 * the abandoned listener registered alongside the new one. When the callback finally arrives both
 * run: the current flow succeeds while the abandoned one fails its nonce / PKCE check, surfacing a
 * spurious "error authenticating" toast next to the successful result.
 */
function startDeepLinkFlow(
  action: string,
  handleCallback: (params: Record<string, string>) => Promise<void>,
  isExpectedCallback: (params: Record<string, string>) => boolean,
) {
  pendingDeepLinkFlows.get(action)?.();

  let disposeListener: () => void = () => undefined;

  const cancel = () => {
    clearTimeout(timeout);
    disposeListener();
    // Only clear the map entry if a newer flow has not already replaced this one
    if (pendingDeepLinkFlows.get(action) === cancel) {
      pendingDeepLinkFlows.delete(action);
    }
  };

  disposeListener = deepLink.once(
    action,
    (params) => {
      handleCallback(params).finally(cancel);
    },
    isExpectedCallback,
  );
  // Declared after `cancel` (which clears it) — safe because `cancel` only ever runs from an async
  // path: this timer, or the deep-link callback's `.finally`, which is never synchronous.
  const timeout = setTimeout(cancel, DEEP_LINK_FLOW_TIMEOUT_MS);
  pendingDeepLinkFlows.set(action, cancel);
}

/** webContents ids that already have the stream-cleanup listeners bound (see below) */
const dataHistoryStreamOwners = new Set<number>();

/**
 * A renderer that reloads or closes while a history capture is streaming never sends
 * `stream-close`/`stream-abort`, so its main-process write streams would stay open for the life of
 * the app — leaking file handles and permanently blocking "Change Folder". Bind teardown once per
 * webContents. `did-navigate` fires only for real document navigations (SPA routing emits
 * `did-navigate-in-page` instead), so in-app navigation never cancels an in-flight capture.
 */
function registerDataHistoryStreamCleanup(sender: Electron.WebContents): void {
  if (dataHistoryStreamOwners.has(sender.id)) {
    return;
  }
  dataHistoryStreamOwners.add(sender.id);
  const abortStreams = () => void abortDataHistoryStreamsForSender(sender.id);
  sender.on('did-navigate', abortStreams);
  sender.once('destroyed', () => {
    dataHistoryStreamOwners.delete(sender.id);
    abortStreams();
  });
}

const handleDataHistoryRequest: MainIpcHandler<'dataHistoryRequest'> = async (event, payload) => {
  registerDataHistoryStreamCleanup(event.sender);
  return await handleDataHistoryOp(payload, { senderId: event.sender.id });
};

const handleGetDataHistoryFolder: MainIpcHandler<'getDataHistoryFolder'> = async () => {
  return getDataHistoryFolderPath();
};

const handlePickDataHistoryFolder: MainIpcHandler<'pickDataHistoryFolder'> = async (event) => {
  // The chosen path deliberately never transits the renderer: the dialog is shown AND applied here
  // in the main process, so a compromised renderer cannot silently redirect all history (existing
  // and future Salesforce data) to a path it chose — only a real user gesture in the OS dialog can.
  const result = await dialog.showOpenDialog({
    buttonLabel: 'Select Folder',
    defaultPath: app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled) {
    return null;
  }
  const folderPath = await setDataHistoryFolderPath(result.filePaths[0]);
  broadcastPreferencesChanged(dataService.getUserPreferences(), { exclude: event.sender });
  return folderPath;
};

/**
 * `shell.openPath` launches whatever the OS associates with the file, so the renderer is never
 * allowed to name the file: only a path the main process itself downloaded (and registered in
 * `openable-file-registry`) is accepted, resolved to its canonical absolute form.
 *
 * The one non-download the renderer may open is the data history folder: it is main-owned (only the
 * native picker behind `pickDataHistoryFolder` can change it) and the history page / settings "open
 * folder" buttons pass back exactly the value `getDataHistoryFolder` handed them.
 */
function requireOpenableFile(filePath: string): string {
  if (filePath === getDataHistoryFolderPath()) {
    return filePath;
  }
  const resolvedPath = resolveOpenableFile(filePath);
  if (!resolvedPath) {
    logger.warn('[FILE] Refusing to open a path that was not downloaded by the main process', filePath);
    throw new Error('Only files downloaded by Jetstream can be opened');
  }
  return resolvedPath;
}

const handleOpenFile: MainIpcHandler<'openFile'> = async (_event, filePath: string): Promise<void> => {
  const resolvedPath = requireOpenableFile(filePath);
  // A registered download is still named by the renderer (it picks `fileName` when auto-save is on), so the
  // registry alone would let it register, say, an `.hta` holding Salesforce data and then launch it here.
  // Revealing in the file manager (`showFileInFolder`) runs nothing, so only opening is restricted by type.
  if (resolvedPath !== getDataHistoryFolderPath() && !isOpenableFileType(resolvedPath)) {
    logger.warn('[FILE] Refusing to open a downloaded file whose type Jetstream does not produce', resolvedPath);
    throw new Error('Only files of a type Jetstream produces can be opened');
  }
  try {
    await shell.openPath(resolvedPath);
  } catch (ex) {
    logger.error('Error opening file', ex);
    throw ex;
  }
};

const handleShowFileInFolder: MainIpcHandler<'showFileInFolder'> = async (_event, filePath: string): Promise<void> => {
  const resolvedPath = requireOpenableFile(filePath);
  try {
    shell.showItemInFolder(resolvedPath);
  } catch (ex) {
    logger.error('Error showing file in folder', ex);
    throw ex;
  }
};

// Ensure that the IPC handlers are only registered once - otherwise electron will throw an error
let ipcRegistered = false;

export function registerIpc(): void {
  if (ipcRegistered) {
    return; // Prevent duplicate registration
  }
  ipcRegistered = true;
  registerHandler('login', handleLoginEvent);
  registerHandler('logout', handleLogoutEvent);
  registerHandler('addOrg', handleAddOrgEvent);
  registerHandler('checkAuth', handleCheckAuthEvent);
  registerHandler('pickDownloadFolder', handlePickDownloadFolder);
  registerHandler('getPreferences', handleGetPreferences);
  registerHandler('setPreferences', handleSetPreferences);
  registerHandler('openSettings', handleOpenSettings);
  registerHandler('configureCrashReporter', handleConfigureCrashReporter);
  // Handle API requests to Salesforce
  registerHandler('request', handleRequestEvent);
  // Handle zip download to file
  registerHandler('downloadZipToFile', handleDownloadZipToFile);
  registerHandler('downloadBulkApiFile', handleDownloadBulkApiFile);
  // Handle file operations
  registerHandler('openFile', handleOpenFile);
  registerHandler('showFileInFolder', handleShowFileInFolder);
  // Handle native Data History storage
  registerHandler('dataHistoryRequest', handleDataHistoryRequest);
  registerHandler('getDataHistoryFolder', handleGetDataHistoryFolder);
  registerHandler('pickDataHistoryFolder', handlePickDataHistoryFolder);
  // Handle auto-update requests
  registerHandler('checkForUpdates', handleCheckForUpdatesEvent);
  registerHandler('getUpdateStatus', handleGetUpdateStatusEvent);
  registerHandler('getUpdatePolicy', handleGetUpdatePolicyEvent);
  registerHandler('installUpdate', handleInstallUpdateEvent);
  // Handle Google Picker
  registerHandler('openGooglePicker', handleOpenGooglePickerEvent);
}

/**
 * For results that arrive after the user has been to the browser and back: sending to a window that was closed in the
 * meantime throws.
 */
function sendToRenderer(sender: Electron.WebContents, channel: (typeof IpcEventChannel)[keyof typeof IpcEventChannel], payload: unknown) {
  if (!sender.isDestroyed()) {
    sender.send(channel, payload);
  }
}

const handlePickDownloadFolder: MainIpcHandler<'pickDownloadFolder'> = async (event) => {
  // Same shape as `pickDataHistoryFolder`: the dialog is shown AND the chosen path applied here in the
  // main process. Every download is silently written under this folder once set, so a renderer that
  // could pick the path itself could drop arbitrary content into e.g. a startup folder without a prompt.
  const result = await dialog.showOpenDialog({
    buttonLabel: 'Select Folder',
    defaultPath: dataService.getUserPreferences().fileDownload?.downloadPath || app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled) {
    return null;
  }
  const updatedPreferences = dataService.setDownloadFolderPath(result.filePaths[0]);
  broadcastPreferencesChanged(updatedPreferences, { exclude: event.sender });
  return updatedPreferences;
};

const handleGetPreferences: MainIpcHandler<'getPreferences'> = async () => {
  return dataService.getUserPreferences();
};

const handleSetPreferences: MainIpcHandler<'setPreferences'> = async (event, payload) => {
  // The folder paths in the preferences are owned by the main process — only the OS folder dialogs
  // the user drives (`pickDataHistoryFolder`, `pickDownloadFolder`) may set them. The renderer
  // round-trips its whole preferences snapshot through here on every toggle, so without this a
  // snapshot taken before a relocation would silently point history back at the old folder — and
  // any renderer code could aim all history I/O, or every download, at an arbitrary path.
  const updatedPreferences = dataService.updateUserPreferencesFromRenderer(payload);
  broadcastPreferencesChanged(updatedPreferences, { exclude: event.sender });
  applySystemCertificateTrust(updatedPreferences.trustSystemCertificates);
  // Start or stop the background update timers immediately, so the toggle takes effect without a
  // restart. An administrator policy still wins - refreshing re-applies the full precedence chain.
  await refreshUpdatePolicy();
  return updatedPreferences;
};

const handleOpenSettings: MainIpcHandler<'openSettings'> = async (_, payload) => {
  // The section only becomes a URL hash on the app's own page, but anything other than a string is ignored
  openSettingsWindow(typeof payload?.section === 'string' ? payload.section : null);
};

const handleConfigureCrashReporter: MainIpcHandler<'configureCrashReporter'> = async (_, dsn) => {
  initMainErrorTracker(dsn);
};

/**
 * Identifies the newest login attempt. A callback is only allowed to commit credentials while its own attempt is
 * still the current one, so starting another login or signing out cancels every callback already waiting on the
 * server to verify its token.
 */
let loginAttemptGeneration = 0;

const handleLoginEvent: MainIpcHandler<'login'> = async (event) => {
  const loginAttempt = ++loginAttemptGeneration;
  // The server can reuse a device's current token on sign-in. Let revocation finish before requesting another one.
  if (inFlightLogout) {
    await inFlightLogout;
    if (loginAttempt !== loginAttemptGeneration) {
      return;
    }
  }
  const { deviceId } = dataService.getAppData();
  // This is used to ensure the callback is coming from the same device
  const token = crypto.randomUUID();
  const loginUrl = `${ENV.SERVER_URL}/desktop-app/auth?deviceId=${deviceId}&token=${token}`;
  openExternalSafe(loginUrl);

  const handleCallback = async (requestUrlParams: Record<string, string>) => {
    try {
      // The desktop already knows its own deviceId (the closure `deviceId` above); the callback URL
      // only echoes it back. Accept it when present and assert it matches, but no longer require it,
      // so the browser relay page can stop putting the deviceId in the jetstream:// callback URL.
      // The `token` nonce (also generated here) is what proves the callback belongs to this login.
      const queryParams = z
        .object({ deviceId: z.literal(deviceId).optional(), token: z.literal(token), accessToken: z.string() })
        .parse(requestUrlParams);

      const accessToken = queryParams.accessToken;

      const response = await verifyAuthToken({ accessToken, deviceId });

      // Checked after the last await, so nothing below can commit credentials for a login that was
      // superseded or signed out while the server was verifying it. The renderer already knows - it started
      // the newer login or the logout - so there is nothing to report back.
      if (loginAttempt !== loginAttemptGeneration) {
        logger.warn('Ignoring a login callback for a login that was superseded or signed out');
        return;
      }

      if (response.success) {
        const successResponse = response as AuthResponseSuccess;
        // Use the rotated token if the server provided one, otherwise keep the original token
        const activeAccessToken = successResponse.accessToken || accessToken;
        dataService.saveAuthResponseToAppData({
          deviceId,
          accessToken: activeAccessToken,
          userProfile: successResponse.userProfile,
        });

        // Unconditional: a success response cannot reach here without a 64-char encryptionKey, since
        // AuthResponseSuccessSchema requires it and a schema mismatch is returned as a failure. Guarding
        // on it would only hide a contract regression as a silent "signed in but org storage unbound".
        bindSignedInUser(successResponse);

        const payload: AuthenticateSuccessPayload = {
          // Desktop-shaped profile (local preferences + server feature flags/signature)
          userProfile: dataService.getFullUserProfile(),
          authInfo: { deviceId, accessToken: activeAccessToken },
          success: true,
        };
        sendToRenderer(event.sender, IpcEventChannel.authenticate, payload);
        broadcastSessionChanged({ exclude: event.sender });
      } else {
        // show error message to user
        // ensure auth state is cleared out if it existed
        const payload: AuthenticateFailurePayload = { success: false, error: response.error };
        sendToRenderer(event.sender, IpcEventChannel.authenticate, payload);
      }
    } catch (ex) {
      logger.error('Error handling callback', ex);
      const payload: AuthenticateFailurePayload = { success: false, error: 'There was an unknown error authenticating your account' };
      sendToRenderer(event.sender, IpcEventChannel.authenticate, payload);
    }
  };

  startDeepLinkFlow('auth', handleCallback, (params) => params.token === token);
};

// A sign-in requested during logout waits for the device token to be revoked.
let inFlightLogout: Promise<void> | null = null;

const handleLogoutEvent: MainIpcHandler<'logout'> = async (event) => {
  loginAttemptGeneration++;
  pendingDeepLinkFlows.get('auth')?.();
  inFlightLogout ??= doHandleLogout(event.sender).finally(() => {
    inFlightLogout = null;
  });
  return inFlightLogout;
};

/**
 * Binds org storage (and the per-account recent files) to the account that just authenticated. Shared by the
 * login callback and a successful auth check so both always bind the same things.
 */
function bindSignedInUser({ userProfile, encryptionKey }: Pick<AuthResponseSuccess, 'userProfile' | 'encryptionKey'>) {
  const previousSessionId = dataService.getOrgSessionId();
  // Unconditional: a success response cannot reach here without a 64-char encryptionKey, since
  // AuthResponseSuccessSchema requires it and a schema mismatch is returned as a failure. Guarding
  // on it would only hide a contract regression as a silent "signed in but org storage unbound".
  dataService.bindOrgStorageToUser({ userId: userProfile.id, encryptionKey });
  scopeRecentFilesToUser(userProfile.id);
  // A different account took over without signing out first: what the previous one was connecting is not theirs
  if (previousSessionId && previousSessionId !== dataService.getOrgSessionId()) {
    pendingDeepLinkFlows.get('addOrg')?.();
  }
}

/**
 * The one local teardown for a session that has ended, whether the user signed out or the server definitively
 * rejected the desktop token. Everything that grants access on behalf of the signed-in account goes here, so the
 * two paths cannot drift apart: the Jetstream session, the org binding (which is what lets Salesforce connections
 * resolve), downloaded-file permissions and the account's data history.
 *
 * It never touches a login in progress: after a rejected token that is the user re-authenticating, which is exactly
 * how they recover. Sign-out abandons its own pending login before it calls this (see `handleLogoutEvent`).
 *
 * `sender` is the window that ended the session. The others are told, so none keeps showing the account's data.
 */
async function clearLocalSession(sender: Electron.WebContents): Promise<void> {
  // An org the account was in the middle of connecting must not complete into whoever signs in next
  pendingDeepLinkFlows.get('addOrg')?.();

  dataService.setAppData({
    ...dataService.getAppData(),
    accessToken: undefined,
    userProfile: undefined,
    expiresAt: undefined,
    lastChecked: undefined,
  });

  // Also forgets the downloaded files the renderer may open or reveal
  dataService.clearOrgState();
  broadcastSessionChanged({ exclude: sender });
  try {
    clearRecentDocuments();
  } catch (ex) {
    logger.warn('Could not clear recent documents', ex);
  }
  // The history tree is per-account: unbind it (and tear down in-flight captures) so nothing can
  // keep reading or writing under the signed-out user's directory
  await clearDataHistoryScope();
}

async function doHandleLogout(sender: Electron.WebContents): Promise<void> {
  const { deviceId, accessToken } = dataService.getAppData();
  try {
    await clearLocalSession(sender);
  } finally {
    if (deviceId && accessToken) {
      await logout({ deviceId, accessToken });
    }
  }
}

/** The OAuth `error` and `error_description` from the callback, or from the error Salesforce returned on the token exchange */
function getOauthErrorFields(queryParams: Record<string, string>, ex: unknown): { error?: string; errorDescription?: string } {
  if (queryParams.error) {
    return { error: queryParams.error, errorDescription: queryParams.error_description };
  }
  if (ex && typeof ex === 'object' && 'error' in ex && typeof ex.error === 'string') {
    const errorDescription = 'error_description' in ex && typeof ex.error_description === 'string' ? ex.error_description : undefined;
    return { error: ex.error, errorDescription };
  }
  return {};
}

const handleAddOrgEvent: MainIpcHandler<'addOrg'> = async (event, payload) => {
  // Captured before anything is awaited: the org is saved for the account that clicked "Add org", however long the
  // browser round trip takes and whoever is signed in by the time it comes back
  const accountScope = dataService.captureAccountScope();
  const oauthClient = getSalesforceOauthClient(payload.oauthClient);
  const clientId = getDesktopSalesforceOauthClientId(oauthClient);
  const { authorizationUrl, code_verifier, nonce, state } = await oauthService.salesforceOauthInit({
    clientId,
    redirectUri: ENV.DESKTOP_SFDC_CALLBACK_URL,
    loginUrl: payload.loginUrl,
    addLoginParam: payload.addLoginTrue,
    loginHint: payload.loginHint,
  });

  openExternalSafe(authorizationUrl.toString());

  const handleCallback = async (queryParams: Record<string, string>) => {
    try {
      const { access_token, refresh_token, userInfo } = await oauthService.salesforceOauthCallback(
        {
          clientId,
          redirectUri: ENV.DESKTOP_SFDC_CALLBACK_URL,
          loginUrl: payload.loginUrl,
        },
        new URLSearchParams(queryParams),
        {
          code_verifier,
          nonce,
          state,
        },
      );

      const jetstreamConn = new ApiConnection({
        apiRequestAdapter: getApiRequestFactoryFn(fetch),
        userId: userInfo.user_id,
        organizationId: userInfo.organization_id,
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        accessToken: access_token!,
        apiVersion: ENV.SFDC_API_VERSION,
        instanceUrl: userInfo.urls.custom_domain || payload.loginUrl,
        refreshToken: refresh_token,
        logger: logger as any,
        enableLogging: false,
      });

      const salesforceOrg = await initConnectionFromOAuthResponse({
        jetstreamConn,
        orgGroupId: payload.orgGroupId,
        accountScope,
        oauthClient,
      });

      sendToRenderer(event.sender, IpcEventChannel.orgAdded, { ...salesforceOrg, accessToken: undefined });
    } catch (ex) {
      const oauthError = getOauthErrorFields(queryParams, ex);
      if (oauthService.isAppNotInstalledOauthError({ ...oauthError, oauthClient })) {
        logger.warn('[ADD ORG] The Salesforce app is not installed in the org', { oauthClient, ...oauthError });
        const addOrgError: AddOrgError = { ...oauthService.getSalesforceOauthErrorForClient({ ...oauthError, oauthClient }), oauthClient };
        if (isRecoverableAddOrgError(addOrgError)) {
          sendToRenderer(event.sender, IpcEventChannel.orgAddFailed, addOrgError);
        } else {
          // Nothing in the app offers another way to connect, so this is explained like every other failure
          sendToRenderer(event.sender, IpcEventChannel.toastMessage, { type: 'error', message: addOrgError.message });
        }
        return;
      }

      let message = queryParams.error_description
        ? (queryParams.error_description as string)
        : 'There was an error authenticating with Salesforce.';

      if (ex instanceof ResponseBodyError) {
        message = `There was an error authenticating with Salesforce. ${ex.error_description || ''}`.trim();
      }
      if (ex instanceof AccountChangedError || ex instanceof dataService.OrgFileReadError) {
        message = ex.message;
      }
      // The token exchange is the first request to Salesforce, so this is where a TLS-inspecting proxy shows up
      message = getUntrustedCertificateErrorMessage(ex, new URL(payload.loginUrl).hostname) ?? message;

      logger.error('Error handling callback', ex);
      sendToRenderer(event.sender, IpcEventChannel.toastMessage, { type: 'error', message });
    }
  };

  startDeepLinkFlow('addOrg', handleCallback, (params) => params.state === state);
};

const handleOpenGooglePickerEvent: MainIpcHandler<'openGooglePicker'> = async (event, payload) => {
  const { mode, nonce: clientNonce } = payload;
  const { deviceId, accessToken } = dataService.getAppData();

  if (!accessToken || !deviceId) {
    event.sender.send(IpcEventChannel.toastMessage, {
      type: 'error',
      message: 'You must be logged in to use Google Drive integration',
    });
    throw new Error('You must be logged in to use Google Drive integration');
  }

  const nonce = crypto.randomUUID();
  const pickerParams = new URLSearchParams({
    mode,
    nonce,
  });

  // Sensitive token params go in the hash fragment so they are never sent to the server
  const hashParams = new URLSearchParams();
  if (payload.accessToken) {
    hashParams.set('accessToken', payload.accessToken);
  }
  if (payload.accessTokenExpiresAt) {
    hashParams.set('accessTokenExpiresAt', `${payload.accessTokenExpiresAt}`);
  }
  const hashFragment = hashParams.toString() ? `#${hashParams.toString()}` : '';
  const pickerUrl = `${ENV.SERVER_URL}/desktop-app/google-picker?${pickerParams.toString()}${hashFragment}`;

  openExternalSafe(pickerUrl);

  const handleCallback = async (queryParams: Record<string, string>) => {
    try {
      const parsed = z
        .discriminatedUnion('status', [
          z.object({
            nonce: z.literal(nonce),
            status: z.literal('success'),
            mode: z.enum(['file', 'folder', 'auth']).default(mode),
            googleAccessToken: z.string(),
            googleAccessTokenExpiresAt: z.coerce.number().optional(),
            fileId: z.string().optional(),
            fileName: z.string().optional(),
            mimeType: z.string().optional(),
            folderId: z.string().optional(),
            folderName: z.string().optional(),
          }),
          z.object({
            nonce: z.literal(nonce),
            status: z.literal('cancelled'),
          }),
          z.object({
            nonce: z.literal(nonce),
            status: z.literal('error'),
            errorMessage: z.string().optional(),
          }),
        ])
        .parse(queryParams);

      let result: GooglePickerResult;

      if (parsed.status === 'cancelled') {
        result = { status: 'cancelled', nonce: clientNonce };
      } else if (parsed.status === 'error') {
        result = { status: 'error', error: parsed.errorMessage || 'Unknown error', nonce: clientNonce };
      } else {
        result = {
          status: 'success',
          mode: parsed.mode || mode,
          googleAccessToken: parsed.googleAccessToken,
          googleAccessTokenExpiresAt: parsed.googleAccessTokenExpiresAt,
          fileId: parsed.fileId,
          fileName: parsed.fileName,
          mimeType: parsed.mimeType,
          folderId: parsed.folderId,
          folderName: parsed.folderName,
          nonce: clientNonce,
        };
      }

      sendToRenderer(event.sender, IpcEventChannel.googlePickerResult, result);
    } catch (ex) {
      logger.error('Error handling Google Picker callback', ex);
      const result: GooglePickerResult = { status: 'error', error: 'Invalid response from Google Picker', nonce: clientNonce };
      sendToRenderer(event.sender, IpcEventChannel.googlePickerResult, result);
    } finally {
      clearTimeout(timeout);
    }
  };

  const disposeListener = deepLink.once('googlePicker', handleCallback, (params) => params.nonce === nonce);

  // Remove the listener if it was not already removed - e.g. picker flow did not complete within 15 minutes
  const timeout = setTimeout(() => {
    disposeListener();
    const result: GooglePickerResult = { status: 'error', error: 'Picker timed out', nonce: clientNonce };
    sendToRenderer(event.sender, IpcEventChannel.googlePickerResult, result);
  }, 900000); // 15 minutes in milliseconds
};

const handleCheckAuthEvent: MainIpcHandler<'checkAuth'> = async (
  event,
): Promise<{ userProfile: UserProfileUi; authInfo: DesktopAuthInfo } | undefined> => {
  // Check auth occasionally to ensure token is still valid
  const AUTH_CHECK_INTERVAL_HOURS = 3;
  const appData = dataService.getAppData();
  const { deviceId, accessToken, lastChecked } = appData;
  if (accessToken && appData.userProfile) {
    const userProfile = dataService.getFullUserProfile();
    if (!lastChecked || lastChecked < addHours(new Date(), -AUTH_CHECK_INTERVAL_HOURS).getTime() || !dataService.isOrgStorageBound()) {
      const response = await verifyAuthToken({ accessToken, deviceId });
      // Re-read app data immediately before writing to detect a concurrent logout or login
      // that ran while we were awaiting verifyAuthToken. Without this, spreading the stale
      // `appData` snapshot can resurrect a session that handleLogoutEvent just cleared, or
      // clobber a newer login. setAppData below is synchronous, so once we pass these
      // checks there is no further await window for a concurrent handler to slip into.
      const latestAppData = dataService.getAppData();
      if (!latestAppData.accessToken) {
        // Concurrent logout cleared app data — do not write the rotated token back.
        return;
      }
      if (latestAppData.accessToken !== accessToken) {
        // A concurrent login replaced the token while we were verifying. The rotated
        // token we received was issued for the OLD login, so do not write it. Surface
        // the newer session to the caller instead. Pair the newer accessToken with
        // latestAppData.deviceId so we never return a mixed-snapshot authInfo.
        return latestAppData.userProfile && latestAppData.deviceId
          ? {
              userProfile: dataService.getFullUserProfile(),
              authInfo: { deviceId: latestAppData.deviceId, accessToken: latestAppData.accessToken },
            }
          : undefined;
      }

      if (!response.success) {
        if ('networkError' in response && response.networkError) {
          // Transport failure (offline, DNS, upstream proxy, a temporary server error, etc.) — keep
          // the cached session and try again on the next interval instead of forcing re-login.
          logger.warn('Auth check skipped due to network or server error, keeping cached session', response.error);
          return { userProfile, authInfo: { deviceId, accessToken } };
        }
        logger.error('Authentication error', response.error);
        // The server revoked this session: end it exactly as a sign-out does, so the Salesforce connections it
        // unlocked stop working too and not just the Jetstream profile.
        await clearLocalSession(event.sender).catch((ex) => logger.error('Error clearing the rejected session', ex));
        return;
      }
      const successResponse = response as AuthResponseSuccess;
      // Use the rotated token if the server provided one, otherwise keep the current token
      const activeAccessToken = successResponse.accessToken || accessToken;
      logger.info('Authentication check successful', successResponse.accessToken ? '(token rotated)' : '');

      // If the token was rotated, decode the new expiry from the JWT
      let expiresAt = latestAppData.expiresAt;
      if (successResponse.accessToken) {
        try {
          const decoded = jwtDecode<{ exp?: number }>(successResponse.accessToken);
          if (typeof decoded.exp === 'number' && Number.isFinite(decoded.exp)) {
            expiresAt = fromUnixTime(decoded.exp).getTime();
          }
        } catch {
          // If decode fails, keep the old expiresAt
        }
      }
      dataService.setAppData({
        ...latestAppData,
        accessToken: activeAccessToken,
        userProfile: successResponse.userProfile,
        expiresAt,
        lastChecked: Date.now(),
      });
      bindSignedInUser(successResponse);
      // Desktop-shaped profile (local preferences + server feature flags/signature) — matches the other return paths
      return { userProfile: dataService.getFullUserProfile(), authInfo: { deviceId, accessToken: activeAccessToken } };
    }

    return { userProfile, authInfo: { deviceId, accessToken } };
  }
};

const handleRequestEvent: MainIpcHandler<'request'> = async (_, { url: urlString, request: rawRequest }): Promise<IcpResponse> => {
  logger.debug('[REQUEST]', urlString, rawRequest);

  const url = new URL(urlString);

  const route = desktopRoutes.match(rawRequest.method as Method, url.pathname);

  if (!route) {
    return { headers: {}, status: 404, statusText: 'Not Found' };
  }

  const request = new Request(rawRequest.url, {
    method: rawRequest.method,
    headers: new Headers(rawRequest.headers),
    body: rawRequest.body as string | null,
  });

  let sourceOrg: ReturnType<typeof getOrgFromHeaderOrQuery>;
  let targetOrg: ReturnType<typeof getOrgFromHeaderOrQuery>;
  let orgLookupFailure: Response | undefined;

  try {
    sourceOrg = getOrgFromHeaderOrQuery(request, HTTP.HEADERS.X_SFDC_ID, HTTP.HEADERS.X_SFDC_API_VERSION);
    if (request.headers.has(HTTP.HEADERS.X_SFDC_ID_TARGET) || url.searchParams.has(HTTP.HEADERS.X_SFDC_ID_TARGET)) {
      targetOrg = getOrgFromHeaderOrQuery(request, HTTP.HEADERS.X_SFDC_ID_TARGET, HTTP.HEADERS.X_SFDC_API_TARGET_VERSION);
    }
  } catch (ex) {
    // These have a message for the user, so they are reported like any other request error for the renderer to show
    if (!(ex instanceof dataService.OrgFileReadError || ex instanceof OauthClientUnavailableError)) {
      throw ex;
    }
    orgLookupFailure = handleErrorResponse(ex);
  }

  const response =
    orgLookupFailure ??
    (await route.handler({
      request,
      params: route.params,
      jetstreamConn: sourceOrg?.jetstreamConn,
      org: sourceOrg?.org,
      targetJetstreamConn: targetOrg?.jetstreamConn,
      targetOrg: targetOrg?.org,
      // urlOverride
    }));

  const isCsv = response.headers.get(HTTP.HEADERS.CONTENT_TYPE)?.startsWith('text/csv');

  return {
    headers: Object.fromEntries(response.headers.entries()),
    status: response.status,
    statusText: response.statusText,
    // FIXME: based on content type, need to parse the body accordingly - every other route returns JSON
    body: response.body === null ? undefined : await (isCsv ? response.text() : response.json()),
  };
};

const handleCheckForUpdatesEvent: MainIpcHandler<'checkForUpdates'> = async (event, userInitiated) => {
  checkForUpdates(userInitiated);
  // Send current status immediately
  event.sender.send(IpcEventChannel.updateStatus, getCurrentUpdateStatus());
};

const handleGetUpdateStatusEvent: MainIpcHandler<'getUpdateStatus'> = async (_event) => {
  return getCurrentUpdateStatus();
};

const handleGetUpdatePolicyEvent: MainIpcHandler<'getUpdatePolicy'> = async (_event) => {
  return getUpdatePolicy();
};

const handleInstallUpdateEvent: MainIpcHandler<'installUpdate'> = async (_event) => {
  installUpdate();
};

const handleDownloadZipToFile: MainIpcHandler<'downloadZipToFile'> = async (
  event,
  payload: DownloadZipPayload,
): Promise<DownloadFileResult> => {
  try {
    const startedForScope = dataService.captureAccountScope();
    const { orgId, nameFormat, sobject, recordIds, fileName, jobId } = payload;

    const connectionResult = initApiConnection(orgId);
    if (!connectionResult) {
      throw new Error('Could not initialize Salesforce connection');
    }
    const { jetstreamConn } = connectionResult;

    const queryMap = getBinaryFileRecordQueryMap(nameFormat);
    const fileQueryInfo = queryMap[sobject];

    if (!fileQueryInfo) {
      throw new Error(`Unsupported sObject for binary download: ${sobject}`);
    }

    const queries = fileQueryInfo.getQuery(recordIds);
    const records: unknown[] = [];
    for (const soql of queries) {
      const { queryResults } = await jetstreamConn.query.query(soql);
      if (!dataService.isAccountScopeCurrent(startedForScope)) {
        throw new Error('The signed-in Jetstream account changed. Please start the download again.');
      }
      records.push(...queryResults.records);
    }
    const files = fileQueryInfo.transformToBinaryFileDownload(records);

    const result = await downloadAndZipFilesToDisk(jetstreamConn, files, fileName, jobId, startedForScope, event.sender);
    return result;
  } catch (ex) {
    logger.error('Error handling downloadZipToFile', ex);
    return {
      success: false,
      error: ex instanceof Error ? ex.message : 'An unknown error occurred',
    };
  }
};

const handleDownloadBulkApiFile: MainIpcHandler<'downloadBulkApiFile'> = async (
  event,
  payload: JetstreamEventStreamFilePayload,
): Promise<DownloadFileResult> => {
  try {
    const { fileName, link } = payload;

    const url = new URL(link);
    const [jobId, batchId] = url.pathname.split('/').slice(3, 5); // /static/bulk/750fo00000486tzAAA/751fo000004618rAAA/file
    const orgUniqueId = url.searchParams.get(HTTP.HEADERS.X_SFDC_ID);
    const type = z.enum(['request', 'result']).parse(url.searchParams.get('type'));
    const isQuery = BooleanQueryParamSchema.parse(url.searchParams.get('isQuery'));

    if (!orgUniqueId) {
      throw new Error('Missing org identifier for Bulk API file download');
    }

    const connectionResult = initApiConnection(orgUniqueId);
    if (!connectionResult) {
      throw new Error('Could not initialize Salesforce connection');
    }
    const { jetstreamConn } = connectionResult;

    return await downloadBulkApiFileAndSaveToDisk({
      jetstreamConn,
      fileName,
      jobId,
      batchId,
      isQuery,
      type,
      sender: event.sender,
    });
  } catch (ex) {
    logger.error('Error handling handleDownloadBulkApiFile', ex);
    return {
      success: false,
      error: ex instanceof Error ? ex.message : 'An unknown error occurred',
    };
  }
};
