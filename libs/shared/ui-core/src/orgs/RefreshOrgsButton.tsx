import { SalesforceOrgUi } from '@jetstream/types';
import { ariaDisabledButtonProps, AssistiveStatus, Icon, Spinner } from '@jetstream/ui';
import classNames from 'classnames';
import { useRefreshOrgConnections } from './useRefreshOrgConnections';

interface RefreshOrgsButtonProps {
  className?: string;
  orgs: SalesforceOrgUi[];
  idleLabel: string;
}

/**
 * Refreshes the connection of every org passed in, showing progress on the button and reporting the outcome in a toast.
 */
export function RefreshOrgsButton({ className, orgs, idleLabel }: RefreshOrgsButtonProps) {
  const { refreshOrgs, isRefreshing, completedCount, totalCount } = useRefreshOrgConnections();

  return (
    <>
      {/* Stays focusable while its own click disables it — native disabled would drop focus to <body> */}
      <button
        className={classNames('slds-button slds-button_neutral slds-is-relative', className)}
        aria-busy={isRefreshing || undefined}
        {...ariaDisabledButtonProps(isRefreshing, () => refreshOrgs(orgs))}
      >
        <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
        {isRefreshing ? `Refreshing ${completedCount} of ${totalCount}` : idleLabel}
        {isRefreshing && <Spinner size="small" />}
      </button>
      {/* Announced once when the refresh starts (a per-org count would queue an announcement for every
          completion); the completion toast announces the outcome */}
      <AssistiveStatus message={isRefreshing ? `Refreshing ${totalCount} orgs` : ''} />
    </>
  );
}
