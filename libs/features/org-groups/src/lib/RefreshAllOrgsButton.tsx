import { ORG_INACTIVITY_EXPIRATION_DAYS } from '@jetstream/shared/utils';
import { SalesforceOrgUi } from '@jetstream/types';
import { ariaDisabledButtonProps, AssistiveStatus, Icon, Spinner, Tooltip } from '@jetstream/ui';
import { useRefreshOrgConnections } from '@jetstream/ui-core';
import classNames from 'classnames';

interface RefreshAllOrgsButtonProps {
  className?: string;
  orgs: SalesforceOrgUi[];
}

export const RefreshAllOrgsButton = ({ className, orgs }: RefreshAllOrgsButtonProps) => {
  const { refreshOrgs, isRefreshing, completedCount, totalCount } = useRefreshOrgConnections();

  return (
    <>
      <Tooltip
        content={`Salesforce ends a connection when an org has not been used for ${ORG_INACTIVITY_EXPIRATION_DAYS} days. Refreshing checks every connection and resets the ${ORG_INACTIVITY_EXPIRATION_DAYS}-day clock so your orgs stay connected.`}
      >
        {/* Stays focusable while its own click disables it — native disabled would drop focus to <body> */}
        <button
          className={classNames('slds-button slds-button_neutral slds-is-relative', className)}
          aria-busy={isRefreshing || undefined}
          {...ariaDisabledButtonProps(isRefreshing, () => refreshOrgs(orgs))}
        >
          <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
          {isRefreshing ? `Refreshing ${completedCount} of ${totalCount}` : 'Refresh All Orgs'}
          {isRefreshing && <Spinner size="small" />}
        </button>
      </Tooltip>
      {/* Announced once when the refresh starts (a per-org count would queue an announcement for every
          completion); the completion toast announces the outcome */}
      <AssistiveStatus message={isRefreshing ? `Refreshing ${totalCount} orgs` : ''} />
    </>
  );
};
