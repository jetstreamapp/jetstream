import { app } from 'electron';
import logger from 'electron-log';
import path from 'node:path';

const JETSTREAM_PROTOCOL = 'jetstream';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Listener = (query: Record<string, string>) => any;

export const initDeepLink = () => {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      // Find the actual script path, which might not be argv[1] if debug flags are present
      // Look for the first arg that ends with .js or doesn't start with --
      let scriptPath = process.argv[1];
      for (let i = 1; i < process.argv.length; i++) {
        const arg = process.argv[i];
        if (arg.endsWith('.js') || (!arg.startsWith('--') && !arg.startsWith('-'))) {
          scriptPath = arg;
          break;
        }
      }
      app.setAsDefaultProtocolClient(JETSTREAM_PROTOCOL, process.execPath, [path.resolve(scriptPath)]);
    }
  } else {
    app.setAsDefaultProtocolClient(JETSTREAM_PROTOCOL);
  }

  app.on('open-url', (_, url) => {
    handleCustomUrl(url);
  });

  const gotTheLock = app.requestSingleInstanceLock();

  if (!gotTheLock) {
    logger.error('Deep link: another instance is running, exiting');
    app.quit();
  } else {
    app.on('second-instance', (_, commands) => {
      const targetUrl = commands.pop();
      if (!targetUrl) {
        return;
      }
      handleCustomUrl(targetUrl);
    });
  }

  app.whenReady().then(() => {
    const customUrl = process.argv.find((item) => item.startsWith(`${JETSTREAM_PROTOCOL}://`));
    if (customUrl) {
      handleCustomUrl(customUrl);
    }
  });
};

/**
 * Parse custom URL and emit event to any listeners.
 *
 * Sensitive params (e.g., access tokens) are sent in the URL hash fragment
 * so they don't appear in system logs or URL caches. The hash is merged
 * into the query object before dispatching to listeners, then discarded.
 */
export const handleCustomUrl = (targetUrl: string) => {
  try {
    const url = new URL(targetUrl);

    if (url.protocol !== 'jetstream:') {
      logger.error(`Deep link: invalid protocol: ${url.protocol}`);
      return;
    }

    const action = url.hostname;
    // Log only the action and parameter names — never their values — so tokens carried in the
    // query string or hash fragment are never written to the persistent log file. The action and
    // param names are user-controlled, so strip control characters to prevent log forging.
    const paramNames = getDeepLinkParamNames(url).map(sanitizeForLog).join(', ');
    logger.info(`Deep link: handling action "${sanitizeForLog(action)}" with params: ${paramNames || '(none)'}`);

    const query = Object.fromEntries(url.searchParams.entries());

    // Merge hash fragment params (sensitive data like tokens) into the query object
    if (url.hash && url.hash.length > 1) {
      const hashParams = new URLSearchParams(url.hash.slice(1));
      for (const [key, value] of hashParams.entries()) {
        query[key] = value;
      }
    }

    const emitCount = listeners.emit(action, query);
    logger.info(`Deep link: emitted for ${emitCount} listeners`);
  } catch (error) {
    logger.error(`Deep link: error parsing URL: ${error}`);
  }
};

/**
 * Replace control characters before logging user-controlled deep-link values. Percent-decoded
 * param names can contain newlines or ANSI escapes, which would otherwise forge/corrupt log lines (CWE-117).
 */
// oxlint-disable-next-line no-control-regex -- stripping control characters is the purpose of this sanitizer
const sanitizeForLog = (value: string): string => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');

/** Collect parameter names from both the query string and hash fragment, without their (possibly sensitive) values. */
const getDeepLinkParamNames = (url: URL): string[] => {
  const names = new Set(url.searchParams.keys());
  if (url.hash && url.hash.length > 1) {
    for (const key of new URLSearchParams(url.hash.slice(1)).keys()) {
      names.add(key);
    }
  }
  return [...names];
};

class ListenersMap {
  private map: Map<string, Set<Listener>> = new Map();

  add(action: string, listener: Listener) {
    if (!this.map.has(action)) {
      this.map.set(action, new Set());
    }
    this.map.get(action)?.add(listener);

    return this.map.get(action)?.size;
  }

  remove(action: string, listener: Listener) {
    const listeners = this.map.get(action);
    if (!listeners) {
      return;
    }

    listeners.delete(listener);

    if (listeners.size === 0) {
      this.map.delete(action);
      return;
    }

    return listeners.size;
  }

  emit(action: string, query: Record<string, string>) {
    const actionListeners = this.map.get(action);
    if (!actionListeners) {
      return;
    }

    actionListeners.forEach((listener) => listener(query));

    return actionListeners.size;
  }
}

const listeners = new ListenersMap();

export const deepLink = {
  on: (event: string, listener: Listener) => {
    const count = listeners.add(event, listener);
    logger.info(`Deep link: listener added for event ${event}. Total event listeners: ${count}`);
  },
  remove: (event: string, listener: Listener) => {
    const count = listeners.remove(event, listener);
    logger.info(`Deep link: listener removed for event ${event}. Total event listeners: ${count}`);
  },
  /**
   * `isExpected` tells the callback of this flow apart from one left over from an earlier attempt (e.g. a browser tab
   * that was still open). Any other callback is ignored and the listener keeps waiting for its own.
   */
  once: (event: string, listener: Listener, isExpected: (query: Record<string, string>) => boolean) => {
    const onceListener: Listener = (query) => {
      if (!isExpected(query)) {
        logger.warn(`Deep link: ignoring a callback for event ${event} that does not belong to the current flow`);
        return;
      }
      deepLink.remove(event, onceListener);
      listener(query);
    };
    deepLink.on(event, onceListener);
    return () => deepLink.remove(event, onceListener);
  },
};
