import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useExternalGooglePickerState } from '../hooks/external-google-picker.hooks';
import { ERROR_MESSAGES } from '../hooks/google-picker-shared';
import { ENVIRONMENT } from '../utils/environment';

const GOOGLE_ACCESS_TOKEN = 'google-access-token';
const NONCE = 'picker-nonce';
const WEB_APP_ORIGIN = new URL(ENVIRONMENT.CLIENT_URL as string).origin;
const PUBLISHED_EXTENSION_ORIGIN = 'chrome-extension://nhahnhcpbhlkmpkdgbbadffnhblhlomm';
const FIREFOX_EXTENSION_ORIGIN = 'moz-extension://3f0c2f6e-8a4b-4d1e-9c57-2b6d8e1a4f90';
const OTHER_FIREFOX_EXTENSION_ORIGIN = 'moz-extension://b7d5a1c2-1f3e-4c6a-8d90-5e2f7a9b0c13';

const mocks = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
  runPickerFlow: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => mocks.searchParams,
}));

// Google's scripts are never loaded: initialization completes immediately and the picker "returns" a selection
vi.mock('../hooks/google-picker-shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hooks/google-picker-shared')>()),
  getGoogleConfigFromEnv: () => ({ appId: 'app-id', apiKey: 'api-key', clientId: 'client-id' }),
  useHashParams: () => ({ accessToken: 'google-access-token', accessTokenExpiresAt: '1' }),
  initializeGoogleApis: (_dispatch: unknown, _authOnly: boolean, onReady: () => void) => onReady(),
  runPickerFlow: mocks.runPickerFlow,
}));

/** Renders the picker page as if it was opened by a window with the given origin */
function openPickerFrom(openerOrigin: string) {
  const postMessage = vi.fn();
  vi.stubGlobal('opener', { postMessage });
  mocks.searchParams = new URLSearchParams({ mode: 'file', nonce: NONCE, openerOrigin });
  return { postMessage, ...renderHook(() => useExternalGooglePickerState()) };
}

/** Opens the picker for the given opener, delivers a result and returns what the opener window received */
function deliverResultTo(openerOrigin: string) {
  const { postMessage } = openPickerFrom(openerOrigin);
  sendPickerResult();
  return postMessage;
}

function sendPickerResult() {
  expect(mocks.runPickerFlow).toHaveBeenCalledTimes(1);
  const sendResultToOpener = mocks.runPickerFlow.mock.calls[0][5] as (params: Record<string, string>) => void;
  sendResultToOpener({ status: 'success', googleAccessToken: GOOGLE_ACCESS_TOKEN });
}

/**
 * Stands in for the extension's content script, which runs on this page and answers with its own origin.
 * jsdom does not set `source` on messages sent with postMessage, so the answer is dispatched directly.
 */
function answerExtensionOriginRequests(
  extensionOrigin: string,
  { source = window, origin = window.location.origin }: { source?: MessageEventSource | null; origin?: string } = {},
) {
  vi.spyOn(window, 'postMessage').mockImplementation((message) => {
    if (message?.message === 'EXT_ORIGIN') {
      const data = { message: 'EXT_ORIGIN_RESPONSE', origin: extensionOrigin };
      window.dispatchEvent(new MessageEvent('message', { data, source, origin }));
    }
  });
}

describe('external Google picker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        postMessage = vi.fn();
        close = vi.fn();
      },
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([WEB_APP_ORIGIN, 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'])(
    'never writes the access token or nonce to the console (opener %s)',
    (openerOrigin) => {
      const consoleSpies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
      consoleSpies.forEach((spy) => spy.mockImplementation(() => undefined));

      deliverResultTo(openerOrigin);

      const consoleOutput = JSON.stringify(consoleSpies.flatMap((spy) => spy.mock.calls));
      expect(consoleOutput).not.toContain(GOOGLE_ACCESS_TOKEN);
      expect(consoleOutput).not.toContain(NONCE);
    },
  );

  it.each([PUBLISHED_EXTENSION_ORIGIN, WEB_APP_ORIGIN])('delivers the result to %s', (openerOrigin) => {
    const postMessage = deliverResultTo(openerOrigin);

    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'GOOGLE_PICKER_RESULT', nonce: NONCE, googleAccessToken: GOOGLE_ACCESS_TOKEN }),
      openerOrigin,
    );
  });

  it.each(['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', `${PUBLISHED_EXTENSION_ORIGIN}.example.com`, 'https://example.com'])(
    'does not deliver the result to %s when no extension id is configured for the build',
    (openerOrigin) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      expect(deliverResultTo(openerOrigin)).not.toHaveBeenCalled();
    },
  );

  describe('opened by a Firefox extension', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('delivers the result when the Jetstream content script confirms the opener', async () => {
      answerExtensionOriginRequests(FIREFOX_EXTENSION_ORIGIN);
      const { postMessage } = openPickerFrom(FIREFOX_EXTENSION_ORIGIN);
      await act(() => vi.advanceTimersByTimeAsync(0));
      sendPickerResult();

      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'GOOGLE_PICKER_RESULT', nonce: NONCE, googleAccessToken: GOOGLE_ACCESS_TOKEN }),
        FIREFOX_EXTENSION_ORIGIN,
      );
    });

    it.each([
      ['no content script answers', () => vi.spyOn(window, 'postMessage').mockImplementation(() => undefined)],
      ['the content script belongs to a different origin', () => answerExtensionOriginRequests(FIREFOX_EXTENSION_ORIGIN)],
      ['the opener answers for itself', () => answerExtensionOriginRequests(OTHER_FIREFOX_EXTENSION_ORIGIN, { source: null })],
      [
        'the answer comes from another origin',
        () => answerExtensionOriginRequests(OTHER_FIREFOX_EXTENSION_ORIGIN, { origin: OTHER_FIREFOX_EXTENSION_ORIGIN }),
      ],
    ])('shows an error and never starts the Google flow when %s', async (_scenario, setup) => {
      setup();
      const { postMessage, result } = openPickerFrom(OTHER_FIREFOX_EXTENSION_ORIGIN);
      await act(() => vi.advanceTimersByTimeAsync(10_000));

      expect(result.current.status).toBe('error');
      expect(result.current.errorMessage).toBe(ERROR_MESSAGES.EXTENSION_NOT_CONFIRMED);
      expect(mocks.runPickerFlow).not.toHaveBeenCalled();
      expect(postMessage).not.toHaveBeenCalled();
    });
  });
});
