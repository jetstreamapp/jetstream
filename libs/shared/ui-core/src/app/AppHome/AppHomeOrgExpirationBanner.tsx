import { css } from '@emotion/react';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { isBrowserExtension, isCanvasApp } from '@jetstream/shared/ui-utils';
import { ORG_INACTIVITY_EXPIRATION_DAYS, pluralizeFromNumber } from '@jetstream/shared/utils';
import { AddOrgHandlerFn, SalesforceOrgUi } from '@jetstream/types';
import { ariaDisabledButtonProps, AssistiveStatus, ConfirmationModalPromise, Icon, ScopedNotification, Spinner } from '@jetstream/ui';
import { fromAppState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { Link } from 'react-router';
import { OrgLabelBadge } from '../../orgs/OrgLabelBadge';
import { ReconnectOrgButton } from '../../orgs/ReconnectOrgButton';
import { useExpiringOrgs } from '../../orgs/useOrgExpiration';
import { RefreshOrgsButton } from '../../orgs/RefreshOrgsButton';
import { RemoveOrgButton } from '../../orgs/RemoveOrgButton';
import { RefObject, useEffect, useRef } from 'react';
import { useUpdateOrgs } from '../../orgs/useUpdateOrgs';

/** Beyond this the list would push the home page tools out of view - the rest are a click away on the Orgs page */
const MAX_DISCONNECTED_ORGS_SHOWN = 5;

interface AppHomeOrgExpirationBannerProps {
  /** False where Jetstream is tied to the org it was opened from, so connections are not managed from here */
  canManageConnections: boolean;
  /** Receives focus when the banner disappears after its last action, so keyboard focus is not dropped to <body> */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  /**
   * If provided, this will be used instead of the default addOrg function.
   * This is used in the desktop app to open the browser for the login process.
   */
  onAddOrgHandlerFn?: AddOrgHandlerFn;
}

function getMessage(disconnected: number, expiringSoon: number) {
  const disconnectedText = disconnected === 1 ? '1 org has disconnected' : `${disconnected} orgs have disconnected`;
  const expiringSoonText = expiringSoon === 1 ? '1 org will disconnect soon' : `${expiringSoon} orgs will disconnect soon`;
  if (disconnected > 0 && expiringSoon > 0) {
    return `${disconnectedText} and ${expiringSoonText}`;
  }
  return disconnected > 0 ? disconnectedText : expiringSoonText;
}

/**
 * Lets the user act on expiring and disconnected orgs right from the home page: one click refreshes every
 * org that still works, and each disconnected org can be reconnected or removed in place.
 *
 * The actions render below the notification rather than inside it - the SLDS 2 warning theme restyles every
 * button inside it.
 */
export const AppHomeOrgExpirationBanner = ({
  canManageConnections,
  fallbackFocusRef,
  onAddOrgHandlerFn,
}: AppHomeOrgExpirationBannerProps) => {
  const allOrgs = useAtomValue(fromAppState.salesforceOrgsState);
  const { disconnectedOrgs, expiringOrgs } = useExpiringOrgs(allOrgs);
  const { handleAddOrg, handleRemoveOrg } = useUpdateOrgs();
  const manageOrgsLinkRef = useRef<HTMLAnchorElement>(null);

  // A successful refresh or remove unmounts the control the user just activated (or the whole banner), so hand
  // focus to the next stable element instead of letting it fall to <body>
  const orgCount = disconnectedOrgs.length + expiringOrgs.length;
  const previousOrgCountRef = useRef(orgCount);
  useEffect(() => {
    const orgsWereResolved = orgCount < previousOrgCountRef.current;
    previousOrgCountRef.current = orgCount;
    if (orgsWereResolved && document.activeElement === document.body) {
      (manageOrgsLinkRef.current ?? fallbackFocusRef?.current)?.focus({ preventScroll: true });
    }
  }, [orgCount, fallbackFocusRef]);

  if (disconnectedOrgs.length === 0 && expiringOrgs.length === 0) {
    return null;
  }

  const visibleDisconnectedOrgs = disconnectedOrgs.slice(0, MAX_DISCONNECTED_ORGS_SHOWN);
  const hiddenDisconnectedCount = disconnectedOrgs.length - visibleDisconnectedOrgs.length;

  const handleReconnected = (org: SalesforceOrgUi) => handleAddOrg(org, false);

  return (
    <div className="slds-m-bottom_x-small" data-testid="org-expiration-banner">
      <ScopedNotification theme={disconnectedOrgs.length > 0 ? 'error' : 'warning'}>
        {getMessage(disconnectedOrgs.length, expiringOrgs.length)}. Salesforce ends a connection when an org has not been used for{' '}
        {ORG_INACTIVITY_EXPIRATION_DAYS} days, and using an org in Jetstream keeps its connection alive.{' '}
        <Link ref={manageOrgsLinkRef} to={APP_ROUTES.SALESFORCE_ORG_GROUPS.ROUTE}>
          View and manage your orgs
        </Link>
        .
      </ScopedNotification>

      {canManageConnections && (
        <div className="slds-box slds-box_x-small slds-m-top_xx-small">
          {expiringOrgs.length > 0 && (
            <div className="slds-grid slds-grid_vertical-align-center slds-wrap slds-gutters_xx-small">
              <p className="slds-col">
                {expiringOrgs.length} {pluralizeFromNumber('org', expiringOrgs.length)} still {expiringOrgs.length === 1 ? 'works' : 'work'}
                . Refreshing resets the {ORG_INACTIVITY_EXPIRATION_DAYS}-day clock.
              </p>
              <div className="slds-col slds-grow-none">
                <RefreshOrgsButton
                  orgs={expiringOrgs}
                  idleLabel={`Refresh ${expiringOrgs.length} ${pluralizeFromNumber('org', expiringOrgs.length)}`}
                />
              </div>
            </div>
          )}

          {visibleDisconnectedOrgs.length > 0 && (
            <ul
              aria-label="Disconnected orgs"
              className={expiringOrgs.length > 0 ? 'slds-m-top_x-small' : undefined}
              css={css`
                display: flex;
                flex-direction: column;
                gap: 0.25rem;
              `}
            >
              {visibleDisconnectedOrgs.map((org) => (
                <li key={org.uniqueId} className="slds-grid slds-grid_vertical-align-center slds-wrap slds-gutters_xx-small">
                  <div className="slds-col slds-truncate">
                    <OrgLabelBadge org={org} className="slds-m-right_xx-small" />
                    <span className="slds-text-color_weak">{org.username}</span>
                  </div>
                  <div className="slds-col slds-grow-none">
                    <ReconnectOrgButton org={org} onReconnected={handleReconnected} onAddOrgHandlerFn={onAddOrgHandlerFn} />
                    <RemoveOrgButton className="slds-m-left_xx-small" org={org} onRemoveOrg={handleRemoveOrg} />
                  </div>
                </li>
              ))}
            </ul>
          )}

          {hiddenDisconnectedCount > 0 && (
            <p className="slds-m-top_x-small">
              <Link to={APP_ROUTES.SALESFORCE_ORG_GROUPS.ROUTE}>
                View {hiddenDisconnectedCount} more disconnected {pluralizeFromNumber('org', hiddenDisconnectedCount)}
              </Link>
            </p>
          )}
        </div>
      )}
    </div>
  );
};
