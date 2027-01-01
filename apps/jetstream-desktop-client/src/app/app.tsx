import { css } from '@emotion/react';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { openDesktopSettings } from '@jetstream/shared/ui-utils';
import { Announcement } from '@jetstream/types';
import { AppToast, ConfirmationServiceProvider, ModalPromiseContainer, SkipToContent } from '@jetstream/ui';
import {
  AppLoading,
  AppMainContent,
  ErrorBoundaryFallback,
  HeaderNavbar,
  NavigationBlocker,
  NotificationsRequestModal,
  ThemeApplier,
  ViewEditCloneRecordWrapper,
} from '@jetstream/ui-core';
import { Suspense, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { Location } from 'react-router';
import { AppRoutes } from './AppRoutes';
import { AnnouncementAlerts } from './components/core/AnnouncementAlerts';
import AppInitializer from './components/core/AppInitializer';
import AppStateResetOnOrgChange from './components/core/AppStateResetOnOrgChange';
import { DesktopPreferencesSync } from './components/core/DesktopPreferencesSync';
import { DownloadFileStreamDesktop } from './components/core/DownloadFileStreamDesktop';
import lazy from './components/core/LazyLoad';
import { Login } from './components/core/Login';
import LogInitializer from './components/core/LogInitializer';
import './components/core/monaco-loader';
import { addDesktopOrg, isSettingsWindow } from './utils/utils';

/**
 * macOS windows have no title bar (`titleBarStyle: 'hidden'`), so the header keeps empty, draggable space clear of the
 * traffic lights (placed at x: 23 by the desktop window config, ending around 76px). Elsewhere the native title bar
 * already names the app, so no logo is shown.
 */
const LOGO_PLACEHOLDER_WIDTH = /Mac/.test(navigator.platform) ? '5.5rem' : '0';

const Settings = lazy(() => import('./components/settings/Settings'));

// Settings is the only page in the Settings window, so its code loads alongside sign-in instead of after it
if (isSettingsWindow()) {
  Settings.preload();
}

/**
 * Settings opens in its own window (see `OpenSettingsWindow` in AppRoutes). Letting that route through mid-action would
 * unmount and remount the page underneath, so open the window directly and cancel the navigation instead of prompting.
 */
function handleBlockedNavigation(nextLocation: Location) {
  if (nextLocation.pathname !== APP_ROUTES.SETTINGS.ROUTE) {
    return false;
  }
  openDesktopSettings(nextLocation.hash.replace(/^#/, '') || undefined);
  return true;
}

export const App = () => {
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);

  return (
    <ConfirmationServiceProvider>
      <Suspense fallback={<AppLoading />}>
        <Login>
          {({ onLogout, authInfo }) => (
            <AppInitializer authInfo={authInfo} onAnnouncements={setAnnouncements}>
              <ThemeApplier />
              {/* First in DOM order so it is the first tab stop even while a toast or modal is mounted.
                  The Settings window has no header to skip past. */}
              {!isSettingsWindow() && <SkipToContent className="desktop-skip-to-content" />}
              <ModalPromiseContainer />
              <LogInitializer />
              <DesktopPreferencesSync />
              {isSettingsWindow() ? (
                // The Settings window has a native title bar and only ever shows the Settings page. It does not use
                // `app-container`, whose top margin makes room for the main window's fixed header. The route never
                // changes in this window, so the main content only takes focus for a `#section` deep link - the same
                // section SettingsLayout scrolls to.
                <AppMainContent className="slds-p-horizontal_xx-small slds-p-vertical_xx-small">
                  <Suspense fallback={<AppLoading />}>
                    <ErrorBoundary FallbackComponent={ErrorBoundaryFallback}>
                      <Settings />
                    </ErrorBoundary>
                  </Suspense>
                </AppMainContent>
              ) : (
                <>
                  <NavigationBlocker onBlockedNavigation={handleBlockedNavigation} />
                  <AppStateResetOnOrgChange />
                  <NotificationsRequestModal loadDelay={10000} />
                  <DownloadFileStreamDesktop />
                  <ViewEditCloneRecordWrapper />
                  <div>
                    <div
                      className="desktop-header-drag-region"
                      css={css`
                        app-region: drag;
                      `}
                      data-testid="header"
                    >
                      <HeaderNavbar
                        logoPlaceholderWidth={LOGO_PLACEHOLDER_WIDTH}
                        isDesktop
                        isBillingEnabled={false}
                        onAddOrgHandlerFn={addDesktopOrg}
                        onLogoutHandlerFn={onLogout}
                      />
                    </div>
                    <AppMainContent>
                      <AnnouncementAlerts announcements={announcements} />
                      <Suspense fallback={<AppLoading />}>
                        <ErrorBoundary FallbackComponent={ErrorBoundaryFallback}>
                          <AppRoutes />
                        </ErrorBoundary>
                      </Suspense>
                    </AppMainContent>
                  </div>
                </>
              )}
              {/* Keep after the header so toast no-drag rects override its drag rect (see main.css) */}
              <AppToast />
            </AppInitializer>
          )}
        </Login>
      </Suspense>
    </ConfirmationServiceProvider>
  );
};

export default App;
