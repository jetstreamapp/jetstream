import { logger } from '@jetstream/shared/client-logger';
import { checkOrgHealth, getOrgs } from '@jetstream/shared/data';
import { ORG_INACTIVITY_EXPIRATION_DAYS } from '@jetstream/shared/utils';
import { AddOrgHandlerFn, Maybe, SalesforceOrgUi } from '@jetstream/types';
import { ariaDisabledButtonProps, Badge, fireToast, Grid, Icon, Spinner, Tooltip } from '@jetstream/ui';
import {
  AddOrg,
  getOrgExpirationBadge,
  getOrgExpirationTooltip,
  ORG_SECURE_RECONNECT_BADGE_LABEL,
  ORG_SECURE_RECONNECT_TOOLTIP,
  OrgExpirationBadge,
  OrgExpirationStatus,
  RemoveOrgButton,
  useOrgExpiration,
  useOrgNeedsSecureReconnect,
  useUpdateOrgs,
} from '@jetstream/ui-core';
import { fromAppState } from '@jetstream/ui/app-state';
import { useSetAtom } from 'jotai';
import { useEffect, useRef, useState } from 'react';

/** Id of an org card's heading — the focus target when the card's connection controls disappear under the user */
export function getOrgCardHeadingId(orgUniqueId: string) {
  return `org-card-heading-${orgUniqueId}`;
}

interface SalesforceOrgCardConnectionRefreshProps {
  org: SalesforceOrgUi;
  /**
   * If provided, this will be used instead of the default addOrg function.
   * This is used in the desktop app to open the browser for the login process.
   */
  onAddOrgHandlerFn?: AddOrgHandlerFn;
  onAddOrg: ReturnType<typeof useUpdateOrgs>['handleAddOrg'];
  onRemoveOrg: ReturnType<typeof useUpdateOrgs>['handleRemoveOrg'];
}

/**
 * An org inside the warning window still works and only needs to be used, so it gets amber, a clock and
 * a refresh action. One that has already been cut off gets red, a ban icon and a reconnect action -
 * different at a glance rather than differing only in the tense of a date.
 */
function getConnectionState(orgExpiration: OrgExpirationStatus, connectionError: Maybe<string>, needsSecureReconnect: boolean) {
  const { status } = orgExpiration;
  // A healthy org whose connection predates device-bound tokens: it works, and only reconnecting upgrades it. Any
  // other state already has its own message, and for the ones that end in a reconnect that fixes this as well.
  if (status === 'connected' && needsSecureReconnect) {
    const badge: OrgExpirationBadge = { label: ORG_SECURE_RECONNECT_BADGE_LABEL, icon: 'lock', badgeType: 'warning' };
    return {
      badge,
      tooltip: ORG_SECURE_RECONNECT_TOOLTIP,
      refreshIcon: { isVisible: false, tooltip: '' },
      reconnectOrg: { isVisible: true, canRemove: false },
    };
  }
  const isStillUsable = status === 'expiring';
  return {
    badge: getOrgExpirationBadge(orgExpiration),
    tooltip: getOrgExpirationTooltip(orgExpiration, connectionError) ?? '',
    refreshIcon: {
      isVisible: status === 'expiring' || status === 'error',
      tooltip: isStillUsable
        ? `Refresh the connection now to reset the ${ORG_INACTIVITY_EXPIRATION_DAYS}-day inactivity clock`
        : `There was an error connecting to this org. You can try refreshing the connection otherwise you will need to reconnect the org. Error: ${connectionError}`,
    },
    reconnectOrg: {
      isVisible: status === 'disconnected' || status === 'error',
      canRemove: true,
    },
  };
}

export function SalesforceOrgCardConnectionRefresh({
  org,
  onAddOrgHandlerFn,
  onAddOrg,
  onRemoveOrg,
}: SalesforceOrgCardConnectionRefreshProps) {
  const orgExpiration = useOrgExpiration(org);
  const needsSecureReconnect = useOrgNeedsSecureReconnect(org);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const setOrgs = useSetAtom(fromAppState.salesforceOrgsAsyncState);

  const showsConnectionControls = orgExpiration.status !== 'connected' || needsSecureReconnect;

  // A successful refresh clears the expiry / error state, which removes this whole block — and the
  // Refresh button the keyboard user just activated — so land focus on the card heading instead of
  // letting it fall to <body>
  const previouslyShowedControlsRef = useRef(showsConnectionControls);
  useEffect(() => {
    const controlsDisappeared = previouslyShowedControlsRef.current && !showsConnectionControls;
    previouslyShowedControlsRef.current = showsConnectionControls;
    if (controlsDisappeared && document.activeElement === document.body) {
      document.getElementById(getOrgCardHeadingId(org.uniqueId))?.focus({ preventScroll: true });
    }
  }, [showsConnectionControls, org.uniqueId]);

  const handleRefreshOrg = async () => {
    setIsRefreshing(true);
    try {
      await checkOrgHealth(org);
      fireToast({
        type: 'success',
        message: 'Org connection refreshed successfully',
      });
    } catch (error) {
      logger.error('Error refreshing org', error);
      fireToast({
        type: 'error',
        message: 'Failed to refresh org connection. Reconnect the org to continue using it.',
      });
    } finally {
      /**
       * Re-fetch on failure as well as success - a failed health check is exactly when the server records the
       * connection error, and without this the card keeps showing stale status until the page is reloaded.
       */
      try {
        setOrgs(await getOrgs());
      } catch (error) {
        logger.error('Error re-fetching orgs after refresh', error);
      }
      setIsRefreshing(false);
    }
  };

  if (!showsConnectionControls) {
    return null;
  }

  const { badge, tooltip, refreshIcon, reconnectOrg } = getConnectionState(orgExpiration, org.connectionError, needsSecureReconnect);

  return (
    <Grid verticalAlign="center" className="slds-m-top_xx-small">
      {isRefreshing && <Spinner />}
      {badge && (
        <Grid verticalAlign="center">
          <Tooltip content={tooltip}>
            <Badge type={badge.badgeType}>
              <Icon
                type="utility"
                icon={badge.icon}
                className="slds-icon_xx-small slds-m-right_xx-small"
                containerClassname="slds-icon_container slds-current-color"
              />
              {badge.label}
              {/* The explanation is otherwise tooltip-only on an element that cannot take focus */}
              {tooltip && <span className="slds-assistive-text"> {tooltip}</span>}
            </Badge>
          </Tooltip>
        </Grid>
      )}

      {refreshIcon.isVisible && (
        <Tooltip content={refreshIcon.tooltip}>
          {/* Stays focusable while its own click disables it — native disabled would drop focus to <body> */}
          <button
            className="slds-button slds-button_icon slds-button_icon-container slds-m-left_xx-small"
            {...ariaDisabledButtonProps(isRefreshing, () => handleRefreshOrg())}
          >
            <Icon
              type="utility"
              icon="refresh"
              description={`Refresh ${org.label} connection`}
              className="slds-button__icon"
              omitContainer
            />
          </button>
        </Tooltip>
      )}

      {reconnectOrg.isVisible && (
        <>
          <AddOrg
            omitIcon
            className="slds-button_neutral"
            existingOrg={org}
            label="Reconnect Org"
            popoverLabel="Reconnect Org"
            onAddOrg={onAddOrg}
            onAddOrgHandlerFn={onAddOrgHandlerFn}
          />
          {reconnectOrg.canRemove && <RemoveOrgButton className="slds-m-left_xx-small" org={org} onRemoveOrg={onRemoveOrg} />}
        </>
      )}
    </Grid>
  );
}
