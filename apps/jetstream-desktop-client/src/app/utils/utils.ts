import { SETTINGS_WINDOW_PARAM } from '@jetstream/desktop/types';
import { AddOrgHandlerFn, SalesforceOrgUi } from '@jetstream/types';

let stopListeningForAddedOrg: (() => void) | undefined;

/**
 * Starting a flow abandons the one before it (the main process does the same), so only the callback of the latest
 * flow is waiting. An abandoned one must not run for a later org: the callbacks differ, and some switch the selected org.
 */
export const addDesktopOrg: AddOrgHandlerFn = async (
  { loginUrl, addLoginTrue, orgGroupId, loginHint },
  callback: (org: SalesforceOrgUi) => void,
) => {
  if (!window.electronAPI) {
    return;
  }

  await window.electronAPI.addOrg({ loginUrl, addLoginTrue, orgGroupId, loginHint });

  stopListeningForAddedOrg?.();
  stopListeningForAddedOrg = window.electronAPI.onOrgAdded((org) => {
    stopListeningForAddedOrg?.();
    stopListeningForAddedOrg = undefined;
    callback(org);
  });
};

/** True in the standalone Settings window, which shows only the Settings page */
export function isSettingsWindow() {
  return new URLSearchParams(window.location.search).get(SETTINGS_WINDOW_PARAM.name) === SETTINGS_WINDOW_PARAM.value;
}
