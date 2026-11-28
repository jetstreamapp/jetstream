import { css } from '@emotion/react';
import { IconName } from '@jetstream/icon-factory';
import { DATE_FORMATS } from '@jetstream/shared/constants';
import { DeployHistoryTableContext, SalesforceDeployHistoryItem } from '@jetstream/types';
import type { RenderCellProps } from '@jetstream/ui';
import { DataTableGenericContext, DisabledReasonButton, Grid, Icon } from '@jetstream/ui';
import { OrgLabelBadge } from '@jetstream/ui-core';
import { useOperationAccess } from '@jetstream/ui/app-state';
import { formatDate } from 'date-fns/format';
import { Fragment, useContext } from 'react';
import { getHistoryQuickDeployState } from '../utils/quick-deploy.utils';

const fallbackLabel = 'Unknown Org';

export function OrgRenderer({ row: item }: RenderCellProps<SalesforceDeployHistoryItem>) {
  const { orgsById } = useContext(DataTableGenericContext) as DeployHistoryTableContext;

  const sourceOrg = item.sourceOrg ? orgsById[item.sourceOrg.uniqueId] : null;
  const destinationOrg = orgsById[item.destinationOrg?.uniqueId];
  const sourceOrgBadge = sourceOrg ? <OrgLabelBadge org={sourceOrg} /> : null;
  const destinationOrgBadge = destinationOrg ? <OrgLabelBadge org={destinationOrg} /> : item.destinationOrg?.label || fallbackLabel;

  return (
    <Fragment>
      {sourceOrgBadge && (
        <Grid
          vertical
          divProps={{
            title: `${item.sourceOrg?.label} to ${item.destinationOrg?.label || fallbackLabel}`,
          }}
        >
          <div>{sourceOrgBadge}</div>
          <div className="slds-m-left_xx-large">
            <Icon
              type="utility"
              icon="arrowdown"
              className="slds-icon slds-icon_x-small slds-icon-text-default"
              description="Right arrow"
            />
            Deploy To
            <Icon
              type="utility"
              icon="arrowdown"
              className="slds-icon slds-icon_x-small slds-icon-text-default"
              description="Right arrow"
            />
          </div>
          <div>{destinationOrgBadge}</div>
        </Grid>
      )}
      {!item.sourceOrg && (
        <Grid vertical className="slds-truncate" divProps={{ title: item.destinationOrg?.label || fallbackLabel }}>
          {destinationOrgBadge}
        </Grid>
      )}
    </Fragment>
  );
}

export function StatusRenderer({ row: item }: RenderCellProps<SalesforceDeployHistoryItem>) {
  const { orgsById, quickDeployedValidationIds } = useContext(DataTableGenericContext) as DeployHistoryTableContext;
  const isValidation = !!item.results?.checkOnly || !!item.deployOptions?.checkOnly;
  const { canQuickDeploy, alreadyQuickDeployed, expiresAt } = getHistoryQuickDeployState(
    item,
    quickDeployedValidationIds,
    !!orgsById[item.destinationOrg?.uniqueId],
  );
  let status: string = item.status;
  let icon: IconName = 'success';
  let iconClassName = 'slds-icon slds-icon_x-small slds-icon-text-success';
  let className = 'slds-text-color_success';
  if (item.status === 'Failed') {
    icon = 'error';
    iconClassName = 'slds-icon slds-icon_x-small slds-icon-text-error';
    className = 'slds-text-color_error';
  } else if (item.status === 'Canceled') {
    icon = 'warning';
    iconClassName = 'slds-icon slds-icon_x-small slds-icon-text-default';
    className = 'slds-text-color_default';
  } else if (item.status === 'SucceededPartial') {
    status = 'Partial Success';
    icon = 'warning';
    iconClassName = 'slds-icon slds-icon_x-small slds-icon-text-warning';
    className = 'text-color_warning';
  }

  return (
    <Grid vertical className="slds-line-height_reset">
      <div className={className}>
        <Icon type="utility" icon={icon} className={iconClassName} />
        {status}
      </div>
      {isValidation && (
        <div className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">
          {alreadyQuickDeployed ? 'Validated, quick deployed' : 'Validation only'}
        </div>
      )}
      {canQuickDeploy && expiresAt && (
        <div className="slds-text-body_small slds-text-color_weak" title={formatDate(expiresAt, DATE_FORMATS.FULL)}>
          Quick deploy until {expiresAt.toLocaleDateString()}
        </div>
      )}
    </Grid>
  );
}

export function ActionRenderer({ row: item }: RenderCellProps<SalesforceDeployHistoryItem>) {
  const { orgsById, quickDeployedValidationIds, onDownload, onView, onQuickDeploy } = useContext(
    DataTableGenericContext,
  ) as DeployHistoryTableContext;
  const deployAccess = useOperationAccess('metadata.deploy');
  const quickDeployState = getHistoryQuickDeployState(item, quickDeployedValidationIds, !!orgsById[item.destinationOrg?.uniqueId]);
  const deploymentLabel = `${item.type} to ${item.destinationOrg?.label || fallbackLabel} on ${new Date(item.start).toLocaleString()}`;

  return (
    <Grid
      vertical
      className="slds-line-height_reset"
      css={css`
        width: 180px;
      `}
    >
      {/* Every row repeats these buttons — the names say which deployment they act on */}
      <div className="slds-p-around_xx-small">
        <button
          className="slds-button slds-button_neutral slds-button_stretch"
          aria-label={`View details for ${deploymentLabel}`}
          onClick={() => onView(item)}
        >
          View Details
        </button>
      </div>
      {item.fileKey && (
        <div className="slds-p-around_xx-small">
          <button
            className="slds-button slds-button_neutral slds-button_stretch"
            aria-label={`Download package for ${deploymentLabel}`}
            onClick={() => onDownload(item)}
          >
            Download Package
          </button>
        </div>
      )}
      {quickDeployState.canQuickDeploy && (
        <div className="slds-p-around_xx-small">
          <DisabledReasonButton
            className="slds-button slds-button_neutral slds-button_stretch"
            aria-label={`Quick deploy ${deploymentLabel}`}
            disabled={!deployAccess.allowed}
            disabledReason={deployAccess.deniedReason}
            tooltip="Deploy the validated components without running tests again"
            // the tooltip wraps the button in an inline-block span, which must be full width for the button to stretch
            tooltipClassName="slds-size_full"
            onClick={() => onQuickDeploy(item)}
          >
            Quick Deploy
          </DisabledReasonButton>
        </div>
      )}
    </Grid>
  );
}
