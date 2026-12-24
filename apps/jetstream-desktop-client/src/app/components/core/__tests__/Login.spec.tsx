import { AuthenticatePayload } from '@jetstream/desktop/types';
import { clearLocalStorageScope, isDifferentUserThanPageSession } from '@jetstream/ui/db';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Login } from '../Login';

vi.mock('@jetstream/shared/client-logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock('@jetstream/shared/data', () => ({
  disconnectSocket: vi.fn(),
  getOrgs: vi.fn(async () => []),
  getOrgGroups: vi.fn(async () => []),
}));
vi.mock('@jetstream/shared/ui-utils', () => ({ applyVerifiedFeatureFlags: vi.fn(async (profile) => profile) }));
vi.mock('@jetstream/ui', () => ({ Grid: ({ children }) => <div>{children}</div>, Toast: () => null }));
vi.mock('@jetstream/ui-core', () => ({ AppLoading: () => <div>Loading</div>, JetstreamLogoInverse: () => null }));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  const userProfileState = atom({ id: 'default' });
  return {
    DEFAULT_PROFILE: { id: 'default' },
    fromAppState: { userProfileState, userProfileSyncState: userProfileState, salesforceOrgsState: atom([]), orgGroupsState: atom([]) },
  };
});
vi.mock('@jetstream/ui/db', () => ({ clearLocalStorageScope: vi.fn(), isDifferentUserThanPageSession: vi.fn(() => false) }));

const sessionFor = (userId: string) => ({
  userProfile: { id: userId },
  authInfo: { deviceId: 'device', accessToken: `token-${userId}` },
});

/** Prevents unload the way `ConfirmPageChange` does while a load or deploy is running */
function PageWithActionInProgress() {
  useEffect(() => {
    const preventUnload = (event: Event) => event.preventDefault();
    window.addEventListener('beforeunload', preventUnload);
    return () => window.removeEventListener('beforeunload', preventUnload);
  }, []);
  return null;
}

describe('Login', () => {
  const checkAuth = vi.fn();
  const logout = vi.fn();
  /** Only counts reloads that would go through: Electron drops one whose page prevents its unload */
  const completedReload = vi.fn();
  let emitSessionChanged: () => Promise<void>;
  let emitAuthenticate: (payload: AuthenticatePayload) => void;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isDifferentUserThanPageSession).mockReturnValue(false);
    vi.stubGlobal('location', {
      reload: () => {
        if (window.dispatchEvent(new Event('beforeunload', { cancelable: true }))) {
          completedReload();
        }
      },
    });
    vi.stubGlobal('electronAPI', {
      checkAuth,
      logout,
      onAuthenticate: (callback: typeof emitAuthenticate) => {
        emitAuthenticate = callback;
        return vi.fn();
      },
      onSessionChanged: (callback: typeof emitSessionChanged) => {
        emitSessionChanged = callback;
        return vi.fn();
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function renderLogin() {
    render(
      <Provider store={createStore()}>
        <Login>
          {({ authInfo }) => (
            <div>
              Signed in with {authInfo.accessToken}
              <PageWithActionInProgress />
            </div>
          )}
        </Login>
      </Provider>,
    );
  }

  async function renderSignedInAs(userId: string) {
    checkAuth.mockResolvedValue(sessionFor(userId));
    renderLogin();
    await screen.findByText(`Signed in with token-${userId}`);
    // The text can be on screen before effects run, and until then `Login` still handles session changes as signed out
    await waitFor(() => expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false));
  }

  it('drops the account and reloads when another window ended the session, even with an action in progress', async () => {
    await renderSignedInAs('user-a');

    checkAuth.mockResolvedValue(undefined);
    await act(() => emitSessionChanged());

    expect(screen.queryByText('Signed in with token-user-a')).toBeNull();
    expect(clearLocalStorageScope).toHaveBeenCalled();
    expect(completedReload).toHaveBeenCalledTimes(1);
    // The session is already over, so the server is not told a second time
    expect(logout).not.toHaveBeenCalled();
  });

  it('reloads instead of showing a different account that signed in from another window', async () => {
    await renderSignedInAs('user-a');

    checkAuth.mockResolvedValue(sessionFor('user-b'));
    vi.mocked(isDifferentUserThanPageSession).mockReturnValue(true);
    await act(() => emitSessionChanged());

    expect(completedReload).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Signed in with/)).toBeNull();
  });

  it('signs in along with another window from the login screen', async () => {
    checkAuth.mockResolvedValue(undefined);
    renderLogin();
    await screen.findByRole('button', { name: 'Login' });

    checkAuth.mockResolvedValue(sessionFor('user-a'));
    await act(() => emitSessionChanged());

    await screen.findByText('Signed in with token-user-a');
    expect(completedReload).not.toHaveBeenCalled();
  });

  it('stays on the login screen when a session it was not part of ends', async () => {
    checkAuth.mockResolvedValue(undefined);
    renderLogin();
    await screen.findByRole('button', { name: 'Login' });

    await act(() => emitSessionChanged());

    expect(screen.getByRole('button', { name: 'Login' })).toBeTruthy();
    expect(completedReload).not.toHaveBeenCalled();
  });

  it('signs in when this window completes the login', async () => {
    checkAuth.mockResolvedValue(undefined);
    renderLogin();
    await screen.findByRole('button', { name: 'Login' });

    await act(async () => emitAuthenticate({ success: true, ...sessionFor('user-a') } as AuthenticatePayload));

    await waitFor(() => expect(screen.getByText('Signed in with token-user-a')).toBeTruthy());
  });
});
