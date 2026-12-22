import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useExternalGooglePickerState } from '../hooks/external-google-picker.hooks';

const GOOGLE_ACCESS_TOKEN = 'google-access-token';
const NONCE = 'picker-nonce';
const PUBLISHED_EXTENSION_ORIGIN = 'chrome-extension://nhahnhcpbhlkmpkdgbbadffnhblhlomm';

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

/** Opens the picker for the given opener, delivers a result and returns what the opener window received */
function deliverResultTo(openerOrigin: string) {
  const postMessage = vi.fn();
  vi.stubGlobal('opener', { postMessage });
  mocks.searchParams = new URLSearchParams({ mode: 'file', nonce: NONCE, openerOrigin });
  renderHook(() => useExternalGooglePickerState());

  expect(mocks.runPickerFlow).toHaveBeenCalledTimes(1);
  const sendResultToOpener = mocks.runPickerFlow.mock.calls[0][5] as (params: Record<string, string>) => void;
  sendResultToOpener({ status: 'success', googleAccessToken: GOOGLE_ACCESS_TOKEN });
  return postMessage;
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

  it.each(['https://getjetstream.app', 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'])(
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
});
