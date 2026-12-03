import { addOrg } from '@jetstream/shared/ui-utils';
import { AddOrgHandlerFn, SalesforceOrgUi } from '@jetstream/types';
import { fromAppState } from '@jetstream/ui/app-state';
import classNames from 'classnames';
import { useAtomValue } from 'jotai';
import { getReconnectLoginUrl } from './salesforce-login-url.utils';

interface ReconnectOrgButtonProps {
  className?: string;
  org: SalesforceOrgUi;
  onReconnected: (org: SalesforceOrgUi) => void;
  /**
   * If provided, this will be used instead of the default addOrg function.
   * This is used in the desktop app to open the browser for the login process.
   */
  onAddOrgHandlerFn?: AddOrgHandlerFn;
}

/**
 * Opens the Salesforce login for an org the user already has, skipping the Add Org popover: the login url is
 * derived from the org and the username is passed as a login hint, so there is nothing for the user to choose.
 * The org keeps its org group. Re-authorizing an existing org is allowed regardless of the member's access profile.
 */
export function ReconnectOrgButton({ className, org, onReconnected, onAddOrgHandlerFn = addOrg }: ReconnectOrgButtonProps) {
  const { serverUrl } = useAtomValue(fromAppState.applicationCookieState);

  function handleReconnect() {
    onAddOrgHandlerFn(
      {
        serverUrl,
        loginUrl: getReconnectLoginUrl(org),
        orgGroupId: org.jetstreamOrganizationId,
        loginHint: org.username,
      },
      onReconnected,
    );
  }

  return (
    <button className={classNames('slds-button slds-button_neutral', className)} onClick={handleReconnect}>
      Reconnect <span className="slds-assistive-text">{org.label}</span>
    </button>
  );
}
