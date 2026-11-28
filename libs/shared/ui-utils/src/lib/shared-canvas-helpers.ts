import { isBrowserExtension } from './shared-browser-extension-helpers';

export const isCanvasApp = () => {
  try {
    return !!globalThis.__IS_CANVAS_APP__;
  } catch {
    return false;
  }
};

/** The browser extension and the canvas app only ever work with one org, so tools that need a second org are left out */
export const isSingleOrgApp = () => isBrowserExtension() || isCanvasApp();
