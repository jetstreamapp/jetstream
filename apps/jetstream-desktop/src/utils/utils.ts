import { app } from 'electron';
import { basename } from 'node:path';
import { ENV, SERVER_URL } from '../config/environment';
import { initAppMenu } from '../services/menu.service';

export const isDev = () => !app.isPackaged;
export const isMac = () => process.platform === 'darwin';
export const isWindows = () => process.platform === 'win32';
export const isLinux = () => process.platform === 'linux';

/**
 * The built client only loads scripts from files. In local development the client comes from the Vite dev server, which
 * injects an inline script for React Fast Refresh, so inline scripts stay allowed there.
 */
const inlineScriptSources = ENV.ENVIRONMENT === 'development' ? [`'unsafe-inline'`] : [];

const CspPolicy = {
  'default-src': [`'self'`, 'https://*.google.com', 'https://*.googleapis.com', 'https://*.gstatic.com'],
  'base-uri': [`'self'`],
  'block-all-mixed-content': [],
  'connect-src': [
    `'self'`,
    'app://jetstream',
    SERVER_URL.toString(),
    `ws://${SERVER_URL.host}`,
    `wss://${SERVER_URL.host}`,
    'https://*.salesforce.com',
    'https://*.betterstackdata.com',
    'https://docs.getjetstream.app',
    'https://www.googleapis.com',
  ],
  'font-src': [`'self'`, 'data:'],
  'frame-ancestors': ["'self'", 'https://getjetstream.app', 'https://*.google.com', 'https://*.googleapis.com', 'https://*.gstatic.com'],
  // 'frame-src': [`'self'`, '*.google.com', '*.googleapis.com', '*.gstatic.com'],
  'img-src': [`'self'`, 'data:', 'https://*.googleusercontent.com', 'https://*.gravatar.com'],
  'script-src': [`'self'`, ...inlineScriptSources, 'https://*.google.com'],
  'script-src-attr': [`'none'`],
  'style-src': [`'self'`, `'unsafe-inline'`],
  'worker-src': [`'self'`, 'blob:'],
};

export function getCspPolicy() {
  const cspPolicy = Object.entries(CspPolicy)
    .map(([key, value]) => `${key} ${value.join(' ')}`)
    .join('; ');
  return cspPolicy;
}

/**
 * `basename()` strips path separators but still lets bare dot-segments (`.`/`..`) through, and those
 * resolve to a directory when joined onto a download folder (e.g. `join(dir, '..')` === the parent).
 * Reject them (return `null`) so callers can fall back to a save prompt or a safe default name instead
 * of writing to the folder root.
 */
export function toSafeDownloadFileName(fileName: string): string | null {
  const safeName = basename(fileName);
  if (safeName === '' || safeName === '.' || safeName === '..') {
    return null;
  }
  return safeName;
}

/**
 * Add a completed download to the recent downloads menu and, on macOS, bounce the Dock's Downloads stack
 * (which only happens when the file is in the Downloads folder)
 */
export function markDownloadCompleted(filePath: string) {
  app.addRecentDocument(filePath);
  initAppMenu();
  app.dock?.downloadFinished(filePath);
}

export function clearRecentDocuments() {
  app.clearRecentDocuments();
  initAppMenu();
}
