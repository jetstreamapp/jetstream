import { DesktopActionLoadRecord, IpcEventChannel } from '@jetstream/desktop/types';
import { HTTP } from '@jetstream/shared/constants';
import { getErrorMessageAndStackObj } from '@jetstream/shared/utils';
import { app, net, protocol, session } from 'electron';
import logger from 'electron-log';
import { existsSync, readFileSync } from 'node:fs';
import path, { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Browser } from '../browser/browser';
import { SERVER_URL } from '../config/environment';
import { APP_ORIGIN } from '../utils/app-origin.utils';
import { claimAvailableDownloadPath, releaseDownloadPath } from '../utils/download-path.utils';
import { getDesktopRequestHeaders } from '../utils/request-headers.utils';
import { initApiConnection } from '../utils/route.utils';
import { resolveStaticFilePath } from '../utils/static-path.utils';
import { getCspPolicy, markDownloadCompleted, toSafeDownloadFileName } from '../utils/utils';
import { DownloadProgress, startDownloadProgress } from './download-progress.service';
import {
  captureAccountScope,
  getAppData,
  getSalesforceOrgById,
  getUserPreferences,
  isAccountScopeCurrent,
  OrgFileReadError,
} from './persistence.service';
import { getStreamingAccessToken, invalidateStreamingSession } from './streaming-session.service';

const cspPolicy = getCspPolicy();
const platformEventUrl = 'https://*.salesforce.com/cometd/*';
const socketProtocol = SERVER_URL.protocol === 'https:' ? 'wss:' : 'ws:';
const socketOrigin = `${socketProtocol}//${SERVER_URL.host}`;
const desktopSocketRoutes = [
  `${SERVER_URL.protocol}//${SERVER_URL.hostname}/socket.io/*`,
  `${socketProtocol}//${SERVER_URL.hostname}/socket.io/*`,
];

type CredentialTarget = { kind: 'socket' } | { kind: 'org'; uniqueId: string };

/**
 * Single source of truth for which destinations receive credentials: the configured Jetstream socket endpoint, or the
 * CometD endpoint of a stored org at that org's own https instance origin. Everything else gets nothing.
 */
function resolveCredentialTarget(url: URL): CredentialTarget | null {
  if (url.pathname === '/socket.io/' && (url.origin === SERVER_URL.origin || url.origin === socketOrigin)) {
    return { kind: 'socket' };
  }
  // The platform event monitor supplies a versioned endpoint and disables CometD's message-type path suffix.
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.salesforce.com') || !/^\/cometd\/\d+\.\d+$/.test(url.pathname)) {
    return null;
  }
  const uniqueId = url.searchParams.get(HTTP.HEADERS.X_SFDC_ID);
  const org = uniqueId ? getSalesforceOrgById(uniqueId) : null;
  const instanceUrl = org && URL.parse(org.instanceUrl);
  if (!uniqueId || instanceUrl?.protocol !== 'https:' || instanceUrl.origin !== url.origin) {
    return null;
  }
  return { kind: 'org', uniqueId };
}

/**
 * Salesforce's streaming endpoint sets its routing cookies (`sfproxy-id`, `t`) without `Secure` or `SameSite`. The
 * client reaches that endpoint cross-site, where Chromium drops such cookies, so later requests land on a server that
 * has never seen the client and are refused with `403::Unknown client`. Marking them `Secure; SameSite=None` lets
 * Chromium keep them and send them back to the same https origin.
 */
function allowCrossSiteCookies(responseHeaders: Record<string, string[]>) {
  for (const [name, cookies] of Object.entries(responseHeaders)) {
    if (name.toLowerCase() !== 'set-cookie') {
      continue;
    }
    responseHeaders[name] = cookies.map((cookie) => {
      const secure = /;\s*secure\s*(;|$)/i.test(cookie) ? '' : '; Secure';
      const sameSite = /;\s*samesite\s*=/i.test(cookie) ? '' : '; SameSite=None';
      return `${cookie}${secure}${sameSite}`;
    });
  }
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, allowServiceWorkers: true, bypassCSP: true },
  },
]);

/**
 * Top-level folders of the bundle the `app://jetstream` protocol may serve. The production client
 * (`ENV.CLIENT_URL` = `app://jetstream/client/index.html`) lives under `client`, so it needs no
 * special case — every static request, the client page included, goes through the same guard.
 */
const STATIC_SUBDIRS = ['assets', 'client'];

/**
 * Salesforce file content is user-controlled (an uploaded .html or .svg is valid), and this protocol is the app's
 * own privileged origin. Serving the bytes as an opaque attachment means a navigation to this url is saved by the
 * download handler and can never be rendered as a page that runs with the desktop bridge.
 */
function toAttachmentResponse(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, {
    headers: {
      'content-type': 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'content-disposition': 'attachment',
    },
  });
}

/**
 * Since we are unable to set cookies for file paths, we use a custom URL to load the client application
 */
export function registerProtocols() {
  protocol.handle('app', async (req) => {
    const { hostname, pathname, searchParams } = new URL(req.url);
    // Fetch files — `resolveStaticFilePath` refuses anything that would resolve outside the static
    // folders (including Windows backslash traversal, which the URL parser leaves untouched)
    const staticFilePath =
      hostname === 'jetstream' ? resolveStaticFilePath({ rootDir: __dirname, pathname, allowedSubdirs: STATIC_SUBDIRS }) : null;
    if (staticFilePath) {
      return net.fetch(pathToFileURL(staticFilePath).toString());
      // Handle streaming file downloads
    } else if (hostname === 'jetstream' && pathname === '/api/file/stream-download') {
      const uniqueId = searchParams.get(HTTP.HEADERS.X_SFDC_ID);
      const url = searchParams.get('url');
      if (uniqueId && url) {
        try {
          const result = initApiConnection(uniqueId);
          if (result?.jetstreamConn) {
            return toAttachmentResponse(await result.jetstreamConn.org.streamDownload(url));
          }
        } catch (ex) {
          logger.warn('Unable to download Salesforce file', getErrorMessageAndStackObj(ex));
          return new Response(ex instanceof OrgFileReadError ? ex.message : 'Unable to download the Salesforce file.', {
            status: 500,
            headers: { 'content-type': 'text/plain', 'x-content-type-options': 'nosniff' },
          });
        }
      }
    }

    return new Response('Bad Request', {
      status: 400,
      headers: { 'content-type': 'text/plain', 'x-content-type-options': 'nosniff' },
    });
  });
}

export function registerWebRequestHandlers() {
  // Electron's URL filters do not enforce the configured port. Check the complete destination before attaching credentials.
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: [platformEventUrl, ...desktopSocketRoutes] }, (details, callback) => {
    const requestHeaders = details.requestHeaders;
    if (details.method === 'OPTIONS') {
      return callback({ requestHeaders });
    }
    // Fail closed: never send a credential-eligible request without knowing which credentials it should carry
    const cancelRequest = (ex: unknown) => {
      logger.warn('Unable to resolve the desktop request credentials', getErrorMessageAndStackObj(ex));
      callback({ cancel: true });
    };
    try {
      const target = resolveCredentialTarget(new URL(details.url));
      if (target?.kind === 'socket') {
        const { accessToken, deviceId } = getAppData();
        if (accessToken) {
          Object.assign(requestHeaders, getDesktopRequestHeaders({ deviceId, accessToken }).headers);
        }
      } else if (target?.kind === 'org') {
        const connection = initApiConnection(target.uniqueId);
        const streamingToken = connection && getStreamingAccessToken(target.uniqueId, connection.jetstreamConn);
        // Only an org with DPoP-bound tokens that has no streaming session yet has to wait for one
        if (streamingToken instanceof Promise) {
          streamingToken
            .then((token) => callback({ requestHeaders: { ...requestHeaders, Authorization: `Bearer ${token}` } }))
            .catch(cancelRequest);
          return;
        }
        if (streamingToken) {
          requestHeaders.Authorization = `Bearer ${streamingToken}`;
        }
      }
    } catch (ex) {
      return cancelRequest(ex);
    }
    callback({ requestHeaders });
  });

  // Electron supports only one onHeadersReceived listener, so CSP and CORS share this handler.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders: Record<string, string[]> = { ...details.responseHeaders, 'Content-Security-Policy': [cspPolicy] };
    try {
      const targetUrl = new URL(details.url);
      const target = resolveCredentialTarget(targetUrl);
      const socket = target?.kind === 'socket';
      // Chromium can carry custom headers across redirects. These client endpoints are terminal.
      if (target && [301, 302, 303, 307, 308].includes(details.statusCode)) {
        return callback({ cancel: true });
      }
      if (target?.kind === 'org') {
        allowCrossSiteCookies(responseHeaders);
        if (details.statusCode === 401) {
          invalidateStreamingSession(target.uniqueId);
        }
      }
      if (target || (targetUrl.origin === SERVER_URL.origin && targetUrl.pathname.startsWith('/desktop-app/'))) {
        responseHeaders['Access-Control-Allow-Origin'] = [APP_ORIGIN];
        responseHeaders['Access-Control-Allow-Credentials'] = ['true'];
        responseHeaders['Access-Control-Allow-Headers'] = [
          'accept',
          'authorization',
          'content-type',
          'cookie',
          'referer',
          'user-agent',
          'x-sfdc-api-version',
          ...(socket ? [HTTP.HEADERS.X_EXT_DEVICE_ID, HTTP.HEADERS.X_SOURCE] : []),
        ];
        responseHeaders['Access-Control-Allow-Methods'] = ['GET, POST, PUT, DELETE, OPTIONS'];
        responseHeaders['Access-Control-Expose-Headers'] = ['content-type', 'accept', 'set-cookie', 'cookie'];
      }
    } catch (ex) {
      // Without the CORS grant the browser already blocks the cross-origin read, so pass the response through with CSP only
      logger.warn('Unable to resolve the desktop response headers', getErrorMessageAndStackObj(ex));
      return callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [cspPolicy] } });
    }

    callback({ responseHeaders });
  });
}

export function registerDownloadHandler() {
  session.defaultSession.on('will-download', (_, item, webContents) => {
    // A download that completes after the account changed is not recorded in the new account's recent files
    const startedForScope = captureAccountScope();
    let claimedDownloadPath: string | null = null;
    // Chromium starts downloading while its save dialog is still open, so the icon only shows the download once a
    // destination is set - the auto-save path below, or the one accepted in the dialog (getSavePath() is '' until then)
    let iconProgress: DownloadProgress | null = null;
    const startIconProgressOnceSaving = () => {
      if (!iconProgress && item.getSavePath()) {
        // getTotalBytes() is 0 when the size is unknown, which shows as indeterminate
        iconProgress = startDownloadProgress(webContents, item.getTotalBytes());
      }
    };
    item.on('updated', () => {
      startIconProgressOnceSaving();
      iconProgress?.update(item.getReceivedBytes(), item.getTotalBytes());
    });
    item.once('done', (_, state) => {
      iconProgress?.finish();
      if (claimedDownloadPath) {
        releaseDownloadPath(claimedDownloadPath);
      }
      if (state === 'completed') {
        logger.info(`Download completed: ${item.getSavePath()}`);
        if (isAccountScopeCurrent(startedForScope)) {
          markDownloadCompleted(item.getSavePath());
        }
      }
    });

    const downloadPreferences = getUserPreferences().fileDownload;
    if (
      !downloadPreferences ||
      !downloadPreferences.omitPrompt ||
      !downloadPreferences.downloadPath ||
      !existsSync(downloadPreferences.downloadPath)
    ) {
      // Electron shows a save dialog, which asks before replacing an existing file
      return;
    }
    // A dot-segment filename ('.'/'..') would resolve to a directory and escape the download folder,
    // so fall back to a deterministic safe name rather than trusting the server-supplied filename.
    // This keeps the auto-save (omitPrompt) contract deterministic instead of relying on Electron's
    // default download handling.
    const safeFilename = toSafeDownloadFileName(item.getFilename()) ?? 'download';
    // Chromium replaces an existing file at the save path, so pick a free name like a browser would
    claimedDownloadPath = claimAvailableDownloadPath(join(downloadPreferences.downloadPath, safeFilename));
    if (!claimedDownloadPath) {
      logger.warn(`No available file name for ${safeFilename}, prompting instead`);
      return;
    }
    item.setSavePath(claimedDownloadPath);
    startIconProgressOnceSaving();
  });
}

export function registerFileOpenHandler() {
  app.on('open-file', async (event, filePath) => {
    event.preventDefault();
    // Must stay in sync with mac.extendInfo.CFBundleDocumentTypes in electron-builder.config.js - macOS only
    // routes open-file events for the types declared there
    function isAllowedExtension(extension?: string): boolean {
      switch (extension) {
        case '.csv':
        case '.xlsx':
          return true;
        default:
          return false;
      }
    }
    try {
      const name = path.basename(filePath);
      const extension = path.extname(name).toLowerCase();
      if (!isAllowedExtension(extension)) {
        return;
      }
      // Node reads files under 32KB into a shared pool, so `.buffer` is the entire 64KB pool rather than
      // this file's bytes - slice out the view or every small file arrives surrounded by unrelated data.
      const fileBuffer = readFileSync(filePath);
      const fileData: DesktopActionLoadRecord = {
        action: 'LOAD_RECORD',
        payload: {
          fileContent: {
            content: fileBuffer.buffer.slice(fileBuffer.byteOffset, fileBuffer.byteOffset + fileBuffer.byteLength),
            filename: name,
            extension,
            isPasteFromClipboard: false,
          },
        },
      };

      // When the file launched the app, no window can be created yet
      await app.whenReady();
      const newWindow = Browser.create();
      if (newWindow.webContents?.isLoading()) {
        newWindow.webContents.once('did-finish-load', () => {
          newWindow.webContents.send(IpcEventChannel.action, fileData);
        });
      } else if (newWindow) {
        newWindow.webContents.send(IpcEventChannel.action, fileData);
      }
    } catch (ex) {
      logger.error('Error opening file:', getErrorMessageAndStackObj(ex));
    }
  });
}
