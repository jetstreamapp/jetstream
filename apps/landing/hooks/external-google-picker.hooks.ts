import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useReducer, useRef } from 'react';
import { ENVIRONMENT } from '../utils/environment';
import {
  ERROR_MESSAGES,
  getGoogleConfigFromEnv,
  GoogleConfig,
  initializeGoogleApis,
  reducer,
  runAuthAndPickerFlow,
  runPickerFlow,
  STORAGE_KEY,
  useHashParams,
} from './google-picker-shared';

/**
 * DATA FLOW (Web Extension / Canvas App):
 * 1. Extension or canvas app opens this page in a popup window with mode and nonce as query params
 * 2. Page reads Google config (appId, apiKey, clientId) from build-time environment variables
 *    - Opened from Firefox: page first confirms the opener with the extension's content script (see confirmFirefoxExtensionOrigin)
 * 3. Page loads Google API scripts and initializes OAuth + Picker using the config
 * 4. User clicks "Authorize" button to trigger Google OAuth (requires user gesture for popup)
 * 5. User authenticates with Google and selects a file/folder
 * 6. Page sends results back to the opener via window.opener.postMessage()
 *    with BroadcastChannel as a fallback for iframe contexts (e.g., canvas app)
 *    where window.opener may not be available
 */

const BROADCAST_CHANNEL_NAME = 'jetstream-google-picker';

const FIREFOX_EXTENSION_PROTOCOL = 'moz-extension://';
const EXTENSION_ORIGIN_POLL_MS = 250;
const EXTENSION_ORIGIN_TIMEOUT_MS = 5_000;

/** Handled by content-auth-script.ts in the browser extension */
const EVENT_MAP = {
  EXT_ORIGIN_RESPONSE: 'EXT_ORIGIN_RESPONSE',
  EXT_ORIGIN: 'EXT_ORIGIN',
} as const;

function toOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * The exact origins that may receive the picker result, which carries the Google access token.
 * The opener names itself in the query string and also chooses the nonce, so neither proves anything
 * about who opened the popup. Firefox extension origins cannot be listed here and are confirmed at runtime
 * instead, see confirmFirefoxExtensionOrigin.
 */
const TRUSTED_OPENER_ORIGINS = new Set(
  [toOrigin(ENVIRONMENT.SERVER_URL), toOrigin(ENVIRONMENT.CLIENT_URL)].filter((origin): origin is string => !!origin),
);

const CHROME_EXTENSION_ORIGIN = ENVIRONMENT.WEB_EXTENSION_ID_CHROME ? `chrome-extension://${ENVIRONMENT.WEB_EXTENSION_ID_CHROME}` : null;

function isTrustedOpenerOrigin(origin: string | null | undefined): boolean {
  if (!origin) {
    return false;
  }
  if (TRUSTED_OPENER_ORIGINS.has(origin)) {
    return true;
  }
  if (origin.startsWith('chrome-extension://')) {
    // The id is only missing on the dev server (see ENVIRONMENT), every build accepts a single extension
    return CHROME_EXTENSION_ORIGIN ? origin === CHROME_EXTENSION_ORIGIN : true;
  }
  return false;
}

/**
 * Firefox generates a random moz-extension:// UUID for each browser profile, so there is no stable id to allow-list.
 * Instead, ask the content script the Jetstream extension runs on this page for its own origin and compare.
 * Resolves false if no matching answer arrives, which includes extension versions that predate this message.
 */
function confirmFirefoxExtensionOrigin(origin: string): Promise<boolean> {
  return new Promise((resolve) => {
    const requestOrigin = () => window.postMessage({ message: EVENT_MAP.EXT_ORIGIN }, window.location.origin);

    const finish = (isConfirmed: boolean) => {
      window.removeEventListener('message', handleMessage);
      clearInterval(pollInterval);
      clearTimeout(timeout);
      resolve(isConfirmed);
    };

    const handleMessage = (event: MessageEvent) => {
      // Content scripts post as this window. The opener can also message this page, so it must not be able to answer.
      if (event.source !== window || event.origin !== window.location.origin) {
        return;
      }
      if (event.data?.message === EVENT_MAP.EXT_ORIGIN_RESPONSE && event.data.origin === origin) {
        finish(true);
      }
    };

    const pollInterval = setInterval(requestOrigin, EXTENSION_ORIGIN_POLL_MS);
    const timeout = setTimeout(() => finish(false), EXTENSION_ORIGIN_TIMEOUT_MS);
    window.addEventListener('message', handleMessage);
    requestOrigin();
  });
}

export function useExternalGooglePickerState() {
  const searchParams = useSearchParams();
  const mode = searchParams?.get('mode') as 'file' | 'folder' | 'auth' | null;
  const nonce = searchParams?.get('nonce');
  const openerOrigin = searchParams?.get('openerOrigin') || searchParams?.get('targetOrigin');

  // Google config is read from build-time env vars instead of URL params
  const googleConfig = getGoogleConfigFromEnv();

  // Token params are in the hash fragment so they are never sent to the server
  const hashParams = useHashParams('accessToken', 'accessTokenExpiresAt');
  const googleAccessToken = hashParams.accessToken;
  const googleAccessTokenExpiresAt = hashParams.accessTokenExpiresAt;

  const [{ status, errorMessage }, dispatch] = useReducer(reducer, { status: 'idle' });
  const hasStarted = useRef(false);
  const configRef = useRef<GoogleConfig | null>(null);
  const confirmedExtensionOriginRef = useRef<string | null>(null);

  const sendResultToOpener = useCallback(
    (params: Record<string, string>) => {
      const isTrustedOpener = isTrustedOpenerOrigin(openerOrigin) || confirmedExtensionOriginRef.current === openerOrigin;
      if (!nonce || !openerOrigin || !isTrustedOpener) {
        console.warn('[GOOGLE_PICKER] Bailing: missing nonce/origin or untrusted', { hasNonce: !!nonce, openerOrigin });
        return;
      }

      const payload = { type: 'GOOGLE_PICKER_RESULT', nonce, ...params };

      // Primary: postMessage to opener window
      if (window.opener) {
        window.opener.postMessage(payload, openerOrigin);
      } else {
        console.warn('[GOOGLE_PICKER] window.opener is null, skipping postMessage');
      }

      // Fallback: BroadcastChannel for iframe contexts (e.g., canvas app)
      // where window.opener may not be available
      try {
        const channel = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
        channel.postMessage(payload);
        channel.close();
      } catch (ex) {
        console.warn('[GOOGLE_PICKER] BroadcastChannel failed', ex);
      }
    },
    [nonce, openerOrigin],
  );

  const tryCloseWindow = useCallback(() => {
    setTimeout(() => {
      try {
        window.close();
      } catch {
        // Browser may block window.close() for tabs not opened by script
      }
    }, 1500);
  }, []);

  // Phase 1: Auto-load Google scripts and initialize gapi (no user gesture needed)
  useEffect(() => {
    if (hasStarted.current) {
      return;
    }

    // Prevent re-execution on page refresh
    const didCompleteAlready = sessionStorage.getItem(STORAGE_KEY) === 'true';
    if (didCompleteAlready) {
      dispatch({ type: 'SET_STATUS', status: 'success' });
      return;
    }

    if (!mode || !nonce || !googleConfig) {
      // Wait for params to become available (Next.js initial render quirk)
      if (window.location.href.includes('nonce') && !nonce) {
        return;
      }
      dispatch({ type: 'ERROR', message: ERROR_MESSAGES.MISSING_PARAMS });
      return;
    }

    if (mode !== 'file' && mode !== 'folder' && mode !== 'auth') {
      dispatch({ type: 'ERROR', message: ERROR_MESSAGES.MISSING_PARAMS });
      return;
    }

    hasStarted.current = true;
    configRef.current = googleConfig;
    const startGoogleFlow = () =>
      initializeGoogleApis(dispatch, mode === 'auth', () => {
        if (mode !== 'auth' && configRef.current && googleAccessToken && googleAccessTokenExpiresAt) {
          // User is already authorized - show picker immediately
          runPickerFlow(
            mode,
            configRef.current,
            googleAccessToken,
            googleAccessTokenExpiresAt,
            dispatch,
            sendResultToOpener,
            tryCloseWindow,
          );
        } else {
          // Scripts loaded, show the authorize button
          dispatch({ type: 'SET_STATUS', status: 'awaiting_auth' });
        }
      });

    if (!openerOrigin?.startsWith(FIREFOX_EXTENSION_PROTOCOL)) {
      startGoogleFlow();
      return;
    }

    // Confirm the opener before the user is asked to authorize anything
    confirmFirefoxExtensionOrigin(openerOrigin).then((isConfirmed) => {
      if (!isConfirmed) {
        dispatch({ type: 'ERROR', message: ERROR_MESSAGES.EXTENSION_NOT_CONFIRMED });
        return;
      }
      confirmedExtensionOriginRef.current = openerOrigin;
      startGoogleFlow();
    });
  }, [mode, nonce, googleConfig, openerOrigin, googleAccessToken, googleAccessTokenExpiresAt, sendResultToOpener, tryCloseWindow]);

  // Phase 2: User clicks button to authorize Google and open picker
  const handleAuthorize = useCallback(() => {
    if (!configRef.current || !mode) {
      return;
    }
    runAuthAndPickerFlow(mode, configRef.current, dispatch, sendResultToOpener, tryCloseWindow);
  }, [mode, sendResultToOpener, tryCloseWindow]);

  return { status, errorMessage, handleAuthorize };
}
