import { app, BrowserWindow } from 'electron';
import logger from 'electron-log';
import { Browser } from './browser/browser';
import { closeSettingsWindowIfAlone } from './browser/settings-window';
import { initializeAutoUpdater } from './config/auto-updater';
import { ENV } from './config/environment';
import { initializeSmokeTest } from './config/smoke-test';
import { applySystemCertificateTrust } from './config/system-certificates';
import { initDeepLink } from './services/deep-link.service';
import { renderPendingDownloadProgress } from './services/download-progress.service';
import { registerIpc } from './services/ipc.service';
import { initAppMenu } from './services/menu.service';
import { registerNotificationPoller } from './services/notification.service';
import { getUserPreferences } from './services/persistence.service';
import {
  registerDownloadHandler,
  registerFileOpenHandler,
  registerProtocols,
  registerWebRequestHandlers,
} from './services/protocol.service';
import { isMac } from './utils/utils';

// Increase memory limit for large file operations
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=6144');

logger.transports.file.level = 'info';
logger.transports.console.level = 'debug';
logger.transports.file.maxSize = 10 * 1024 * 1024; // 10 MB

logger.info('App starting...');

initDeepLink();
// macOS sends the file that launched the app before the app is ready
registerFileOpenHandler();
initAppMenu();

app.on('window-all-closed', () => {
  if (!isMac()) {
    app.quit();
  }
});

// Windows and Linux quit when the last window closes, so Settings closes with the last app window rather than
// keeping the app running on its own. macOS keeps it open, like a native Settings window - the dock and
// File > New Window lead back to the app.
app.on('browser-window-created', (_, window) => {
  renderPendingDownloadProgress(window);
  window.on('closed', () => {
    if (!isMac()) {
      closeSettingsWindowIfAlone();
    }
  });
});

logger.info({
  name: app.getName(),
  version: app.getVersion(),
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  node: process.versions.node,
  v8: process.versions.v8,
  appLocation: app.getAppPath(),
  userData: app.getPath('userData'),
});

app.whenReady().then(async () => {
  // Before anything opens a TLS connection - a connection keeps the trust it was opened with
  applySystemCertificateTrust(getUserPreferences().trustSystemCertificates);

  // re-initialize so that recent documents menu is up to date
  initAppMenu();
  registerProtocols();

  let mainWindow = Browser.create(() => registerIpc());

  // In smoke-test mode (packaged-build verification) the app exits as soon as the renderer
  // loads, so skip anything that talks to live services — most importantly the auto-updater,
  // which would otherwise hit the production update feed from CI.
  if (ENV.SMOKE_TEST) {
    initializeSmokeTest(mainWindow);
  } else {
    // Not awaited so window setup below is not delayed by the policy lookups. The menu is rebuilt
    // once they land, because the resolved policy decides whether "Check for Updates" is offered.
    initializeAutoUpdater()
      .then(() => initAppMenu())
      .catch((error) => logger.error('Failed to initialize auto-updater', error));
  }

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0 || !mainWindow || mainWindow.isDestroyed()) {
      mainWindow = Browser.create();
    }
  });

  registerWebRequestHandlers();
  registerDownloadHandler();

  if (!ENV.SMOKE_TEST) {
    registerNotificationPoller();
  }
});
