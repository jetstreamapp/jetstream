import { app, BrowserWindow, clipboard, Menu, nativeImage } from 'electron';
import log from 'electron-log/main';
import * as path from 'path';
import { ENV } from '../config/environment';
import { isMac } from '../utils/utils';
import { getWindowConfig } from './config';
import { applyNavigationPolicy } from './navigation-policy';

log.transports.file.level = ENV.LOG_LEVEL;
log.initialize({
  includeFutureSessions: false,
});

export interface BrowserWindowOptions {
  /** Defaults to the app's home page */
  url?: string;
  /** Overrides for the default window config */
  windowConfig?: Electron.BrowserWindowConstructorOptions;
  /** Defaults to true - the main app window opens maximized */
  maximize?: boolean;
  /** Defaults to true - in local development the window opens with DevTools docked */
  openDevTools?: boolean;
}

export class Browser {
  public static get nativeIcon(): Electron.NativeImage {
    const icon = isMac() ? path.resolve(__dirname, './assets/icons/icon.icns') : path.resolve(__dirname, './assets/icons/icon.png');
    return nativeImage.createFromPath(icon);
  }

  public static create(callback?: () => void, options?: BrowserWindowOptions): BrowserWindow {
    const browser = new Browser();
    const _browser = browser.createBrowserWindow(options);
    if (callback) {
      callback();
    }
    return _browser;
  }

  public createBrowserWindow({
    url = ENV.CLIENT_URL,
    windowConfig,
    maximize = true,
    openDevTools = true,
  }: BrowserWindowOptions = {}): BrowserWindow {
    const icon = Browser.nativeIcon;
    const browserWindow = new BrowserWindow(getWindowConfig(icon, windowConfig));
    browserWindow.loadURL(url);
    if (maximize) {
      browserWindow.maximize();
    }

    browserWindow.webContents.on('context-menu', this.createContextMenu(browserWindow));

    applyNavigationPolicy(browserWindow.webContents, icon);

    this.createDock();

    browserWindow.once('ready-to-show', () => {
      browserWindow.show();
      // A local-dev convenience only. Docked DevTools claims most of the window width, which
      // collapses the responsive navbar into its "More" overflow menu, and Playwright counts the
      // DevTools view as a second application window - both break the desktop E2E suite.
      if (openDevTools && ENV.ENVIRONMENT === 'development' && !ENV.AUTOMATED_TESTING) {
        browserWindow.webContents.openDevTools();
      }
    });

    return browserWindow;
  }

  private createDock(): void {
    if (isMac() && app.dock) {
      app.dock.setIcon(Browser.nativeIcon);
    }
  }

  private createContextMenu(browserWindow: BrowserWindow) {
    return (
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      event: {
        preventDefault: () => void;
        readonly defaultPrevented: boolean;
      },
      properties: Electron.ContextMenuParams,
    ) => {
      const menuItems: Parameters<typeof Menu.buildFromTemplate>[0] = [];

      if (properties.isEditable) {
        menuItems.push({ label: 'Cut', role: 'cut' }, { label: 'Copy', role: 'copy' }, { label: 'Paste', role: 'paste' });
      }

      if (properties.selectionText) {
        menuItems.push({
          label: 'Copy Selection',
          click: () => {
            // Electron 44 made the clipboard API promise-based. Nothing waits on the copy, so a
            // failure is logged rather than left to surface as an unhandled rejection.
            void clipboard.writeText(properties.selectionText).catch((error) => log.warn('Failed to copy selection to clipboard:', error));
          },
        });
      }

      if (ENV.ENVIRONMENT === 'development') {
        menuItems.push(
          { type: 'separator' },
          {
            label: 'Reload',
            click: () => browserWindow.webContents.reload(),
          },
          {
            id: 'inspect',
            label: 'Inspect Element',
            click() {
              browserWindow.webContents.inspectElement(properties.x, properties.y);

              if (browserWindow.webContents.isDevToolsOpened()) {
                browserWindow.webContents.devToolsWebContents?.focus();
              }
            },
          },
        );
      }

      if (menuItems.length === 0) {
        menuItems.push({ label: 'No actions available', enabled: false });
      }

      const menu = Menu.buildFromTemplate(menuItems);
      menu.popup({ window: browserWindow });
    };
  }
}
