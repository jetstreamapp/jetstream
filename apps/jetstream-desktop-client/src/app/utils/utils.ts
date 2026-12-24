import { SETTINGS_WINDOW_PARAM } from '@jetstream/desktop/types';
import { AddOrgError, AddOrgHandlerFn, SalesforceOrgUi } from '@jetstream/types';

let stopListeningForAddOrgResult: (() => void) | undefined;

/**
 * Starting a flow abandons the one before it (the main process does the same), so only the callbacks of the latest
 * flow are waiting. An abandoned one must not run for a later org: the callbacks differ, and some switch the selected org.
 */
export const addDesktopOrg: AddOrgHandlerFn = async (
  { loginUrl, addLoginTrue, orgGroupId, loginHint, oauthClient },
  callback: (org: SalesforceOrgUi) => void,
  onError?: (error: AddOrgError) => void,
) => {
  if (!window.electronAPI) {
    return;
  }

  // A flow that could not be started leaves the one before it waiting
  await window.electronAPI.addOrg({ loginUrl, addLoginTrue, orgGroupId, loginHint, oauthClient });

  stopListeningForAddOrgResult?.();
  const stopListeningForAddedOrg = window.electronAPI.onOrgAdded((org) => {
    stopListening();
    callback(org);
  });
  const stopListeningForFailure = window.electronAPI.onOrgAddFailed((error) => {
    stopListening();
    onError?.(error);
  });
  function stopListening() {
    stopListeningForAddedOrg();
    stopListeningForFailure();
    stopListeningForAddOrgResult = undefined;
  }
  stopListeningForAddOrgResult = stopListening;
};

/** True in the standalone Settings window, which shows only the Settings page */
export function isSettingsWindow() {
  return new URLSearchParams(window.location.search).get(SETTINGS_WINDOW_PARAM.name) === SETTINGS_WINDOW_PARAM.value;
}
