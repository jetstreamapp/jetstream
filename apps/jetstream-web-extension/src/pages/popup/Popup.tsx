import { css } from '@emotion/react';
import { ColorScheme } from '@jetstream/types';
import { CheckboxToggle, FeedbackLink, Grid, ScopedNotification, Select } from '@jetstream/ui';
import browser from 'webextension-polyfill';
import JetstreamIcon from '../../components/icons/JetstreamIcon';
import JetstreamLogo from '../../components/icons/JetstreamLogo';
import { JetstreamLogoInverse } from '../../components/icons/JetstreamLogoInverse';
import { PopupButtonOptions } from '../../components/PopupButtonOptions';
import { SalesforcePageTools } from '../../components/SalesforcePageTools';
import { AppWrapperNotJetstreamOwnedPage } from '../../core/AppWrapperNotJetstreamOwnedPage';
import { applyExtensionThemeBeforeMount, ExtensionThemeApplier } from '../../core/ExtensionThemeApplier';
import { environment } from '../../environments/environment';
import { useExtensionErrorTracker } from '../../hooks/useExtensionErrorTracker';
import { useExtensionSettings } from '../../hooks/useExtensionSettings';
import { useResolvedColorScheme } from '../../hooks/useResolvedColorScheme';
import { initAndRenderReact } from '../../utils/web-extension.utils';

applyExtensionThemeBeforeMount().finally(() => {
  initAndRenderReact(
    <AppWrapperNotJetstreamOwnedPage>
      <ExtensionThemeApplier />
      {new URLSearchParams(location.search).has('pageTools') ? <SalesforcePageTools /> : <Component />}
    </AppWrapperNotJetstreamOwnedPage>,
  );
});

export function Component() {
  const {
    authTokens,
    loggedIn,
    enabled,
    setEnabled,
    recordSyncEnabled,
    setRecordSyncEnabled,
    recordSyncDeniedReason,
    colorScheme,
    setColorScheme,
    crashReportingEnabled,
    authError,
    handleLogout,
  } = useExtensionSettings();

  const resolvedScheme = useResolvedColorScheme();

  useExtensionErrorTracker(crashReportingEnabled);

  return (
    <>
      <header className="slds-m-bottom_medium">{resolvedScheme === 'dark' ? <JetstreamLogoInverse /> : <JetstreamLogo />}</header>
      <div>
        {authError && (
          <ScopedNotification theme="error" className="slds-m-bottom_x-small">
            {authError}
          </ScopedNotification>
        )}
        {loggedIn && authTokens && (
          <>
            <p>Logged in as {authTokens.userProfile?.name}</p>
            <button className="slds-button slds-m-top_x-small" onClick={() => handleLogout()}>
              Log Out
            </button>
            <hr className="slds-m-vertical_small" />
            <Grid className="slds-m-bottom_x-small" align="spread">
              <p>Visit any Salesforce page and click the floating Jetstream icon on the right side of the page.</p>
              <div
                css={css`
                  width: 45px;
                `}
              >
                <JetstreamIcon />
              </div>
            </Grid>
            <CheckboxToggle
              id="enable-extension-button"
              checked={enabled}
              label="Jetstream Page Button"
              labelHelp="If disabled, the Jetstream floating button will not be visible when you are on a Salesforce page."
              labelPosition="right"
              onChange={(value) => setEnabled(value)}
            />
            <CheckboxToggle
              id="enable-record-sync-button"
              containerClassname="slds-m-top_x-small"
              checked={recordSyncEnabled}
              label="Data Sync"
              labelHelp={recordSyncDeniedReason ?? 'Enable to sync Query History with the Jetstream server.'}
              disabled={!!recordSyncDeniedReason}
              labelPosition="right"
              onChange={(value) => setRecordSyncEnabled(value)}
            />
            <Select id="color-scheme" className="slds-m-top_x-small" label="Theme">
              <select
                id="color-scheme-select"
                aria-describedby="color-scheme"
                className="slds-select"
                value={colorScheme ?? 'light'}
                onChange={(event) => setColorScheme(event.target.value as ColorScheme)}
              >
                <option value="light">Light Mode</option>
                <option value="dark">Dark Mode</option>
                <option value="system">Match Device</option>
              </select>
            </Select>
            <hr className="slds-m-vertical_small" />
            <p className="slds-m-bottom_x-small">Feedback or Suggestions?</p>
            <div>
              <FeedbackLink type="GH_ISSUE" label="Report a bug or feature request" />
            </div>
            <div>
              <FeedbackLink type="EMAIL" label="Send us an email" />
            </div>
            <hr className="slds-m-vertical_small" />
            <PopupButtonOptions />
            <hr className="slds-m-vertical_small" />
            <a href={`${browser.runtime.getURL('additional-settings.html')}`} className="slds-button" target="_blank" rel="noreferrer">
              Additional Settings
            </a>
          </>
        )}
        {(!loggedIn || !authTokens) && (
          <>
            <p>To get started with Jetstream, sign in to your account.</p>
            <a
              href={`${environment.serverUrl}/web-extension/auth`}
              target="_blank"
              className="slds-button slds-button_brand slds-button_stretch slds-m-top_small"
              rel="noreferrer"
            >
              Sign In
            </a>
          </>
        )}
      </div>
    </>
  );
}
