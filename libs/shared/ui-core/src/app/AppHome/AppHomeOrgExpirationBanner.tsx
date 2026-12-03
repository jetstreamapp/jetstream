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
import { useRefreshOrgConnections } from '../../orgs/useRefreshOrgConnections';
import { useUpdateOrgs } from '../../orgs/useUpdateOrgs';

/** Beyond this the list would push the home page tools out of view - the rest are a click away on the Orgs page */
const MAX_DISCONNECTED_ORGS_SHOWN = 5;

interface AppHomeOrgExpirationBannerProps {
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
export const AppHomeOrgExpirationBanner = ({ onAddOrgHandlerFn }: AppHomeOrgExpirationBannerProps) => {
  const allOrgs = useAtomValue(fromAppState.salesforceOrgsState);
  const { disconnectedOrgs, expiringOrgs } = useExpiringOrgs(allOrgs);
  const { refreshOrgs, isRefreshing, completedCount, totalCount } = useRefreshOrgConnections();
  const { handleAddOrg, handleRemoveOrg } = useUpdateOrgs();

  if (disconnectedOrgs.length === 0 && expiringOrgs.length === 0) {
    return null;
  }

  // Where Jetstream is tied to the org it was opened from, connections are not managed from here
  const showActions = !isBrowserExtension() && !isCanvasApp();
  const visibleDisconnectedOrgs = disconnectedOrgs.slice(0, MAX_DISCONNECTED_ORGS_SHOWN);
  const hiddenDisconnectedCount = disconnectedOrgs.length - visibleDisconnectedOrgs.length;

  const handleReconnected = (org: SalesforceOrgUi) => handleAddOrg(org, false);

  const handleRemove = async (org: SalesforceOrgUi) => {
    if (
      await ConfirmationModalPromise({ content: `Are you sure you want to remove ${org.label} from Jetstream?`, confirm: 'Remove Org' })
    ) {
      await handleRemoveOrg(org);
    }
  };

  return (
    <div className="slds-m-bottom_x-small" data-testid="org-expiration-banner">
      <ScopedNotification theme={disconnectedOrgs.length > 0 ? 'error' : 'warning'}>
        {getMessage(disconnectedOrgs.length, expiringOrgs.length)}. Salesforce ends a connection when an org has not been used for{' '}
        {ORG_INACTIVITY_EXPIRATION_DAYS} days, and using an org in Jetstream keeps its connection alive.{' '}
        <Link to={APP_ROUTES.SALESFORCE_ORG_GROUPS.ROUTE}>View and manage your orgs</Link>.
      </ScopedNotification>

      {showActions && (
        <div className="slds-box slds-box_x-small slds-m-top_xx-small">
          {expiringOrgs.length > 0 && (
            <div className="slds-grid slds-grid_vertical-align-center slds-wrap slds-gutters_xx-small">
              <p className="slds-col">
                {expiringOrgs.length} {pluralizeFromNumber('org', expiringOrgs.length)} still {expiringOrgs.length === 1 ? 'works' : 'work'}
                . Refreshing resets the {ORG_INACTIVITY_EXPIRATION_DAYS}-day clock.
              </p>
              <div className="slds-col slds-grow-none">
                {/* Stays focusable while its own click disables it — native disabled would drop focus to <body> */}
                <button
                  className="slds-button slds-button_neutral slds-is-relative"
                  aria-busy={isRefreshing || undefined}
                  {...ariaDisabledButtonProps(isRefreshing, () => refreshOrgs(expiringOrgs))}
                >
                  <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
                  {isRefreshing
                    ? `Refreshing ${completedCount} of ${totalCount}`
                    : `Refresh ${expiringOrgs.length} ${pluralizeFromNumber('org', expiringOrgs.length)}`}
                  {isRefreshing && <Spinner size="small" />}
                </button>
                <AssistiveStatus message={isRefreshing ? `Refreshing ${totalCount} orgs` : ''} />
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
                    <button
                      className="slds-button slds-button_icon slds-button_icon-border slds-button_icon-error slds-m-left_xx-small"
                      title={`Remove ${org.label}`}
                      onClick={() => handleRemove(org)}
                    >
                      <Icon type="utility" icon="delete" className="slds-button__icon" omitContainer />
                      <span className="slds-assistive-text">Remove {org.label}</span>
                    </button>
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
