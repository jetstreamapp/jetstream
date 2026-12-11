import { SalesforceOrgUi } from '@jetstream/types';
import { useFeatureFlag } from '@jetstream/ui/app-state';
import { useMemo } from 'react';

/**
 * Salesforce is requiring desktop connections to be bound to a key that stays on the device (DPoP). A connection made
 * before the desktop app supported that keeps working until Salesforce enforces it, and cannot be upgraded in place:
 * the org has to be reconnected. `tokenBinding` is only set by the desktop app, so nothing is ever flagged elsewhere.
 */
const isConnectedWithoutDeviceKey = (org: SalesforceOrgUi | null | undefined) => org?.tokenBinding === 'bearer';

export const ORG_SECURE_RECONNECT_BADGE_LABEL = 'Reconnect needed';

export const ORG_SECURE_RECONNECT_TOOLTIP =
  'This org still works. Salesforce is requiring stronger security for app connections, and this connection was made before Jetstream supported it. Reconnect the org so it keeps working once Salesforce enforces the change.';

/** Whether to ask the user to reconnect this org. Always false until reconnecting actually produces a bound connection. */
export function useOrgNeedsSecureReconnect(org: SalesforceOrgUi | null | undefined): boolean {
  const isEnabled = useFeatureFlag('desktop-dpop');
  return isEnabled && isConnectedWithoutDeviceKey(org);
}

export function useOrgsNeedingSecureReconnect(orgs: SalesforceOrgUi[]): SalesforceOrgUi[] {
  const isEnabled = useFeatureFlag('desktop-dpop');
  return useMemo(() => (isEnabled ? orgs.filter(isConnectedWithoutDeviceKey) : []), [isEnabled, orgs]);
}
