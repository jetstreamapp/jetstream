import { css } from '@emotion/react';
import { AuthenticatePayload, DesktopAuthInfo } from '@jetstream/desktop/types';
import { logger } from '@jetstream/shared/client-logger';
import { disconnectSocket, getOrgGroups, getOrgs } from '@jetstream/shared/data';
import { applyVerifiedFeatureFlags } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { UserProfileUi } from '@jetstream/types';
import { Grid, Toast } from '@jetstream/ui';
import { AppLoading, JetstreamLogoInverse } from '@jetstream/ui-core';
import { DEFAULT_PROFILE, fromAppState } from '@jetstream/ui/app-state';
import { clearLocalStorageScope, isDifferentUserThanPageSession } from '@jetstream/ui/db';
import { useAtomValue, useSetAtom } from 'jotai';
import { useCallback, useEffect, useState } from 'react';
import { flushSync } from 'react-dom';

// The main process only calls the server when its last verification is over 3 hours old, so polling hourly is
// cheap and bounds how long a revoked session (e.g. a team access profile that no longer allows the desktop app) stays signed in
const CHECK_AUTH_TIMER_INTERVAL = 60 * 60 * 1000;

interface LoginProps {
  children: (props: { onLogout: () => void; authInfo: DesktopAuthInfo }) => React.ReactNode;
}

export function Login({ children }: LoginProps) {
  const [loading, setLoading] = useState(true);
  const [authInfo, setAuthInfo] = useState<DesktopAuthInfo>();
  const [loginError, setLoginError] = useState<string | null>(null);
  // Shown in place of an empty org list, which would otherwise look like the saved orgs were wiped
  const [orgsLoadError, setOrgsLoadError] = useState<string | null>(null);
  // Read the non-suspending view: the profile that counts here comes from the main process (`checkAuth`
  // below), so there is no reason to hold the sign in check behind the initial profile request. Suspending
  // on that request and then replacing it with a plain value also trips React's conditional `use()` warning.
  const userProfile = useAtomValue(fromAppState.userProfileSyncState);
  const setUserProfile = useSetAtom(fromAppState.userProfileState);
  const setOrgs = useSetAtom(fromAppState.salesforceOrgsState);
  const setOrgGroups = useSetAtom(fromAppState.orgGroupsState);

  const refreshOrgsAndGroups = useCallback(async () => {
    const [orgsResult, orgGroupsResult] = await Promise.allSettled([getOrgs(), getOrgGroups()]);
    if (orgsResult.status === 'fulfilled') {
      setOrgs(orgsResult.value);
    } else {
      logger.warn('Error refreshing orgs', orgsResult.reason);
    }
    if (orgGroupsResult.status === 'fulfilled') {
      setOrgGroups(orgGroupsResult.value);
    } else {
      logger.warn('Error refreshing org groups', orgGroupsResult.reason);
    }
    const failure = [orgsResult, orgGroupsResult].find((result): result is PromiseRejectedResult => result.status === 'rejected');
    setOrgsLoadError(failure ? getErrorMessage(failure.reason) : null);
  }, [setOrgs, setOrgGroups]);

  /**
   * Rebuild this window from scratch because the account it was showing is no longer the signed-in one.
   *
   * The signed-in app is unmounted before reloading: a page with an action in progress prevents its own unload,
   * and Electron then drops the reload without a prompt, which would leave the previous account on screen.
   */
  const resetAndReload = useCallback(() => {
    disconnectSocket();
    clearLocalStorageScope();
    flushSync(() => {
      setLoading(true);
      setAuthInfo(undefined);
      setUserProfile(DEFAULT_PROFILE);
    });
    window.location.reload();
  }, [setUserProfile]);

  /**
   * Adopt the signed-in user, or reload the renderer first when this is a different account than the
   * one local storage was already scoped to. `handleLogout` reloads for the normal sign out path, but
   * a session that expires drops back to the login screen in place — without this, the next account
   * to sign in from there would inherit the previous user's in-memory state.
   *
   * Returns false when a reload is underway, so callers skip the rest of their sign in work.
   */
  const applySignedInUser = useCallback(
    async (userProfile: UserProfileUi) => {
      if (isDifferentUserThanPageSession(userProfile.id)) {
        resetAndReload();
        return false;
      }
      // Verify the feature flag signature before trusting flags from the main process (fail-closed to code defaults)
      setUserProfile(await applyVerifiedFeatureFlags(userProfile));
      return true;
    },
    [resetAndReload, setUserProfile],
  );

  const authenticationEventHandler = useCallback(
    async (response: AuthenticatePayload) => {
      if (response.success) {
        setLoginError(null);
        if (!(await applySignedInUser(response.userProfile))) {
          return;
        }
        setAuthInfo(response.authInfo);
        // Re-fetch orgs and org groups now that the encryption key is set on the main process
        await refreshOrgsAndGroups();
      } else {
        logger.warn('Login failed', response);
        setLoginError(response.error || 'Unable to complete sign in. Please try again.');
      }
    },
    [applySignedInUser, refreshOrgsAndGroups],
  );

  const handleLogout = useCallback(async () => {
    // Tear down the authenticated data-sync socket before clearing session state so it is not
    // reused by the next account that signs in on the same running app instance.
    setLoading(true);
    disconnectSocket();
    // Unbind the per-user Dexie/localforage stores so nothing can read this account's local data
    // between here and the reload below.
    clearLocalStorageScope();
    setLoginError(null);
    setUserProfile(DEFAULT_PROFILE);
    try {
      await window.electronAPI?.logout();
    } catch (ex) {
      logger.error('Error during logout', ex);
    }
    // Reload the renderer so all in-memory state and the per-user local databases are rebuilt from
    // scratch for the next account. The Dexie/localforage stores are scoped and selected at init,
    // so a fresh boot guarantees the next user never reads the previous user's local data.
    window.location.reload();
  }, [setUserProfile]);

  useEffect(() => {
    setLoading(true);
    if (!window.electronAPI) {
      return;
    }

    // Register authentication event listener and get cleanup function
    const unsubscribeAuth = window.electronAPI.onAuthenticate(authenticationEventHandler);

    window.electronAPI
      .checkAuth()
      .then(async (response) => {
        if (response) {
          const { authInfo, userProfile } = response;
          if (!(await applySignedInUser(userProfile))) {
            return;
          }
          setAuthInfo(authInfo);
          // Re-fetch orgs and org groups after auth completes — the encryption key
          // is now set on the main process, so orgs can be decrypted successfully.
          await refreshOrgsAndGroups();
        }
      })
      .finally(() => setLoading(false));

    // Check auth occasionally in case of token expiry or revocation
    const interval = setInterval(() => {
      window.electronAPI?.checkAuth().then(async (response) => {
        if (response) {
          const { authInfo, userProfile } = response;
          if (!(await applySignedInUser(userProfile))) {
            return;
          }
          setAuthInfo(authInfo);
        } else {
          // The session ended without going through `handleLogout` (expired or revoked) and this
          // renderer stays mounted, so unbind the stores here too rather than leaving the departing
          // account's local data readable until the next sign in.
          clearLocalStorageScope();
          setAuthInfo(undefined);
          setUserProfile(DEFAULT_PROFILE);
        }
      });
    }, CHECK_AUTH_TIMER_INTERVAL);

    return () => {
      clearInterval(interval);
      unsubscribeAuth();
    };
  }, [authenticationEventHandler, applySignedInUser, setUserProfile, refreshOrgsAndGroups]);

  // Another window signed in or out, or found out that the session was revoked
  useEffect(() => {
    return window.electronAPI?.onSessionChanged(async () => {
      const session = await window.electronAPI?.checkAuth().catch((ex) => {
        logger.error('Error checking the session after it changed in another window', ex);
        return undefined;
      });
      if (session) {
        if (await applySignedInUser(session.userProfile)) {
          setAuthInfo(session.authInfo);
          await refreshOrgsAndGroups();
        }
      } else if (authInfo) {
        resetAndReload();
      }
    });
  }, [authInfo, applySignedInUser, refreshOrgsAndGroups, resetAndReload]);

  function handleLogin() {
    setLoginError(null);
    window.electronAPI?.login();
  }

  /**
   * Logged in children renderer
   */
  if (authInfo && userProfile?.id && userProfile.id !== DEFAULT_PROFILE.id) {
    return (
      <>
        {children({ onLogout: handleLogout, authInfo })}
        {orgsLoadError && (
          // Rendered here rather than through fireToast: a toast fired before the app shell mounts is dropped
          <div
            className="slds-notify_container"
            css={css`
              z-index: 10000;
              pointer-events: none;
              .slds-notify {
                pointer-events: auto;
              }
            `}
          >
            <Toast type="error" showIcon onClose={() => setOrgsLoadError(null)}>
              {orgsLoadError}
              <button
                className="slds-button slds-m-left_x-small"
                css={css`
                  color: inherit;
                  text-decoration: underline;
                `}
                onClick={() => refreshOrgsAndGroups()}
              >
                Retry
              </button>
            </Toast>
          </div>
        )}
      </>
    );
  }

  /**
   * Loading
   */
  if (loading) {
    return <AppLoading />;
  }

  /**
   * Not logged in
   */
  return (
    <div
      css={css`
        height: 100vh;
        width: 100vw;
        display: flex;
        justify-content: center;
        align-items: center;
        background-color: #111827;
        app-region: drag;
      `}
    >
      <Grid
        vertical
        css={css`
          width: 500px;
        `}
      >
        <JetstreamLogoInverse className="slds-m-bottom_xx-large" />
        {loginError && (
          <div
            role="alert"
            className="slds-m-bottom_medium"
            css={css`
              background-color: #7f1d1d;
              color: #fee2e2;
              padding: 0.75rem 1rem;
              border-radius: 0.25rem;
              text-align: center;
              app-region: no-drag;
            `}
          >
            {loginError}
          </div>
        )}
        <button
          css={css`
            background-image: linear-gradient(to right, #14b8a6, #0891b2);
            color: rgba(255, 255, 255);
            border-color: transparent;
            text-wrap-mode: nowrap;
            :hover {
              background-image: linear-gradient(to right, #0d9488, #0e7490);
            }
            app-region: no-drag;
          `}
          className="slds-button slds-button_brand"
          onClick={handleLogin}
        >
          Login
        </button>
      </Grid>
    </div>
  );
}
