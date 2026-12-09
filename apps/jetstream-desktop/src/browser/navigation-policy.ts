import { HTTP } from '@jetstream/shared/constants';
import log from 'electron-log/main';
import { ENV } from '../config/environment';
import { initApiConnection } from '../utils/route.utils';
import { openExternalSafe } from '../utils/url.utils';
import { getWindowConfig } from './config';

const clientUrl = new URL(ENV.CLIENT_URL);

/**
 * Full origin check (protocol + host). With an app://jetstream/... CLIENT_URL the host alone is just
 * "jetstream", so a matching-host link on another scheme must not be treated as internal.
 */
function isSameAppOrigin(url: URL): boolean {
  return url.protocol === clientUrl.protocol && url.host === clientUrl.host;
}

/**
 * Locks a privileged window to the app: popups, navigations and redirects that leave the app origin are
 * refused and, when they use a safe scheme, handed to the default browser instead.
 *
 * Every window that carries the desktop preload needs this, including the children the app opens with
 * `window.open` (e.g. Query Results in a new tab). Electron creates those with the same preload, so a child
 * that could be navigated to an external page would hand that page the desktop IPC bridge. Each child gets
 * the same policy as soon as it is created, and so does any window it opens in turn.
 */
export function applyNavigationPolicy(webContents: Electron.WebContents, icon: Electron.NativeImage): void {
  webContents.setWindowOpenHandler((details) => {
    let url: URL;
    try {
      url = new URL(details.url);
    } catch {
      return { action: 'deny' };
    }

    // Frontdoor login
    const orgUniqueId = url.searchParams.get(HTTP.HEADERS.X_SFDC_ID);
    const returnUrl = url.searchParams.get('returnUrl');
    if (url.pathname === '/static/sfdc/login' && orgUniqueId) {
      let connection: ReturnType<typeof initApiConnection>;
      try {
        connection = initApiConnection(orgUniqueId);
      } catch (ex) {
        // e.g. the saved orgs could not be read: nothing is opened, rather than an unhandled error in the handler
        log.error('[FRONTDOOR] Unable to load the org', ex);
        return { action: 'deny' };
      }
      if (connection) {
        connection.jetstreamConn.org
          .getFrontdoorLoginUrl(returnUrl)
          .then((sfdcUrl) => openExternalSafe(sfdcUrl))
          .catch((ex) => log.error('[FRONTDOOR] Unable to open Salesforce', ex));
        return { action: 'deny' };
      }
    }

    // Open all external links in the browser (only safe schemes are actually opened)
    if (!isSameAppOrigin(url)) {
      openExternalSafe(details.url);
      return { action: 'deny' };
    }

    return {
      action: 'allow',
      outlivesOpener: true,
      overrideBrowserWindowOptions: getWindowConfig(icon, { show: true }),
    };
  });

  // In-app (SPA) routing uses the history API and does not trigger these events.
  const handleWindowNavigation = (event: Electron.Event, targetUrl: string) => {
    const parsedUrl = URL.parse(targetUrl);
    if (!parsedUrl) {
      event.preventDefault();
      return;
    }
    if (!isSameAppOrigin(parsedUrl)) {
      event.preventDefault();
      openExternalSafe(targetUrl);
    }
  };
  webContents.on('will-navigate', handleWindowNavigation);
  webContents.on('will-redirect', handleWindowNavigation);

  webContents.on('did-create-window', (childWindow) => {
    applyNavigationPolicy(childWindow.webContents, icon);
  });
}
