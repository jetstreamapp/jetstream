import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { pluralizeFromNumber } from '@jetstream/shared/utils';
import { ScopedNotification } from '@jetstream/ui';
import { fromAppState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { Link } from 'react-router';
import { useOrgsNeedingSecureReconnect } from '../../orgs/useOrgSecureReconnect';

/**
 * Asks desktop users to reconnect orgs whose connection was made before connections were bound to a device key.
 * Those orgs work until Salesforce enforces the requirement, so this is a heads-up and not an error.
 */
export const AppHomeOrgSecureReconnectBanner = () => {
  const allOrgs = useAtomValue(fromAppState.salesforceOrgsState);
  const orgsToReconnect = useOrgsNeedingSecureReconnect(allOrgs);

  if (orgsToReconnect.length === 0) {
    return null;
  }

  const orgCount = orgsToReconnect.length;

  return (
    <div className="slds-m-bottom_x-small" data-testid="org-secure-reconnect-banner">
      <ScopedNotification theme="warning">
        {orgCount} {pluralizeFromNumber('org', orgCount)} {orgCount === 1 ? 'needs' : 'need'} to be reconnected. Salesforce is requiring
        stronger security for app connections, and connections made before this version of Jetstream will stop working once that is
        enforced. Your orgs keep working until then, and reconnecting takes a few seconds for each one.{' '}
        <Link to={APP_ROUTES.SALESFORCE_ORG_GROUPS.ROUTE}>View and reconnect your orgs</Link>.
      </ScopedNotification>
    </div>
  );
};
