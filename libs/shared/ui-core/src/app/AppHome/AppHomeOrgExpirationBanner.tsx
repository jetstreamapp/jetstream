import { css } from '@emotion/react';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { ORG_INACTIVITY_EXPIRATION_DAYS } from '@jetstream/shared/utils';
import { ariaDisabledButtonProps, AssistiveStatus, ScopedNotification } from '@jetstream/ui';
import { fromAppState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { RefObject, useEffect, useRef } from 'react';
import { Link } from 'react-router';
import { useExpiringOrgs } from '../../orgs/useOrgExpiration';
import { useRefreshOrgConnections } from '../../orgs/useRefreshOrgConnections';

/** Matches the inline link next to it - the notification theme colors and underlines its links */
const inlineLinkButtonStyles = css`
  background: none;
  border: 0;
  padding: 0;
  font: inherit;
  color: inherit;
  text-decoration: underline;
  cursor: pointer;
`;

interface AppHomeOrgExpirationBannerProps {
  /** False where Jetstream is tied to the org it was opened from, so connections are not managed from here */
  canManageConnections: boolean;
  /** Receives focus when a refresh clears the banner, so keyboard focus is not dropped to <body> */
  fallbackFocusRef?: RefObject<HTMLElement | null>;
}

function getMessage(disconnected: number, expiringSoon: number) {
  const disconnectedText = disconnected === 1 ? '1 org has disconnected' : `${disconnected} orgs have disconnected`;
  const expiringSoonText = expiringSoon === 1 ? '1 org will disconnect soon' : `${expiringSoon} orgs will disconnect soon`;
  if (disconnected > 0 && expiringSoon > 0) {
    return `${disconnectedText} and ${expiringSoonText}`;
  }
  return disconnected > 0 ? disconnectedText : expiringSoonText;
}

export const AppHomeOrgExpirationBanner = ({ canManageConnections, fallbackFocusRef }: AppHomeOrgExpirationBannerProps) => {
  const allOrgs = useAtomValue(fromAppState.salesforceOrgsState);
  const { disconnectedOrgs, expiringOrgs } = useExpiringOrgs(allOrgs);
  const { refreshOrgs, isRefreshing, completedCount, totalCount } = useRefreshOrgConnections();

  const isVisible = disconnectedOrgs.length > 0 || expiringOrgs.length > 0;
  const wasVisibleRef = useRef(isVisible);
  useEffect(() => {
    const wasHidden = wasVisibleRef.current && !isVisible;
    wasVisibleRef.current = isVisible;
    if (wasHidden && document.activeElement === document.body) {
      fallbackFocusRef?.current?.focus({ preventScroll: true });
    }
  }, [isVisible, fallbackFocusRef]);

  if (!isVisible) {
    return null;
  }

  return (
    <div className="slds-m-bottom_x-small" data-testid="org-expiration-banner">
      <ScopedNotification theme={disconnectedOrgs.length > 0 ? 'error' : 'warning'}>
        {getMessage(disconnectedOrgs.length, expiringOrgs.length)}. Salesforce ends a connection when an org has not been used for{' '}
        {ORG_INACTIVITY_EXPIRATION_DAYS} days, and using an org in Jetstream keeps its connection alive.{' '}
        {canManageConnections ? (
          <>
            {/* Stays focusable while its own click disables it - native disabled would drop focus to <body> */}
            <button
              type="button"
              css={inlineLinkButtonStyles}
              aria-busy={isRefreshing || undefined}
              {...ariaDisabledButtonProps(isRefreshing, () => refreshOrgs(allOrgs))}
            >
              {isRefreshing ? `Refreshing ${completedCount} of ${totalCount}…` : 'Refresh all orgs'}
            </button>{' '}
            or <Link to={APP_ROUTES.SALESFORCE_ORG_GROUPS.ROUTE}>view and manage your orgs</Link>.
          </>
        ) : (
          <>
            <Link to={APP_ROUTES.SALESFORCE_ORG_GROUPS.ROUTE}>View and manage your orgs</Link>.
          </>
        )}
      </ScopedNotification>
      <AssistiveStatus message={isRefreshing ? `Refreshing ${totalCount} orgs` : ''} />
    </div>
  );
};
