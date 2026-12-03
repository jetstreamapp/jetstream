import { ORG_INACTIVITY_EXPIRATION_DAYS } from '@jetstream/shared/utils';
import { SalesforceOrgUi } from '@jetstream/types';
import { Tooltip } from '@jetstream/ui';
import { RefreshOrgsButton } from '@jetstream/ui-core';

interface RefreshAllOrgsButtonProps {
  className?: string;
  orgs: SalesforceOrgUi[];
}

export const RefreshAllOrgsButton = ({ className, orgs }: RefreshAllOrgsButtonProps) => {
  return (
    <Tooltip
      content={`Salesforce ends a connection when an org has not been used for ${ORG_INACTIVITY_EXPIRATION_DAYS} days. Refreshing checks every connection and resets the ${ORG_INACTIVITY_EXPIRATION_DAYS}-day clock so your orgs stay connected.`}
    >
      <RefreshOrgsButton className={className} orgs={orgs} idleLabel="Refresh All Orgs" />
    </Tooltip>
  );
};
