import { css } from '@emotion/react';
import { IconName } from '@jetstream/icon-factory';
import { DATE_FORMATS } from '@jetstream/shared/constants';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { Maybe, SalesforceDeployHistoryItem } from '@jetstream/types';
import type { RenderCellProps } from '@jetstream/ui';
import { ColumnWithFilter, DataTable, DataTableGenericContext, DisabledReasonButton, Grid, Icon, setColumnFromType } from '@jetstream/ui';
import { useOperationAccess } from '@jetstream/ui/app-state';
import { formatDate } from 'date-fns/format';
import { FunctionComponent, useContext, useMemo } from 'react';
import { parseSalesforceDate } from '../utils/quick-deploy.utils';
import {
  DeployRequestRecord,
  isCancelableDeployment,
  OrgDeploymentQuickDeployState,
  QUICK_DEPLOY_UNAVAILABLE_LABELS,
} from './org-deployments.utils';

export interface OrgDeploymentRow {
  id: string;
  record: DeployRequestRecord;
  createdDate: Date;
  completedDate: Date | null;
  createdByName: string;
  source: string;
  quickDeployState: OrgDeploymentQuickDeployState;
  isCancelable: boolean;
  /** Canceled from this modal, but Salesforce has not reported it as canceling yet */
  isCancelRequested: boolean;
  /** The matching deployment in this browser's Jetstream history */
  historyItem: Maybe<SalesforceDeployHistoryItem>;
}

export interface OrgDeploymentsTableContext {
  onView: (row: OrgDeploymentRow) => void;
  onQuickDeploy: (row: OrgDeploymentRow) => void;
  onCancel: (row: OrgDeploymentRow) => void;
}

const SOURCE_LABELS: Record<string, string> = {
  Api: 'Metadata API',
  ApexApi: 'Apex',
  Changeset: 'Change set',
};

export function getDeploymentSource({ Type, ChangeSetName }: DeployRequestRecord, historyItem: Maybe<SalesforceDeployHistoryItem>) {
  if (ChangeSetName) {
    return `Change set: ${ChangeSetName}`;
  }
  if (historyItem) {
    return 'Jetstream';
  }
  return (Type && SOURCE_LABELS[Type]) || Type || 'Unknown';
}

function getRowLabel({ record, createdDate, createdByName }: OrgDeploymentRow) {
  return `${record.CheckOnly ? 'validation' : 'deployment'} started by ${createdByName} on ${createdDate.toLocaleString()}`;
}

function formatCount(completed: Maybe<number>, total: Maybe<number>) {
  return `${formatNumber(completed || 0)} / ${formatNumber(total || 0)}`;
}

function StatusRenderer({ row }: RenderCellProps<OrgDeploymentRow>) {
  const { record, quickDeployState, isCancelRequested } = row;
  let icon: IconName = 'success';
  let iconClassName = 'slds-icon slds-icon_x-small slds-icon-text-success';
  let className = 'slds-text-color_success';
  let status: string = record.Status;
  switch (isCancelRequested ? 'Canceling' : record.Status) {
    case 'Failed':
    case 'FinalizingFailed':
      icon = 'error';
      iconClassName = 'slds-icon slds-icon_x-small slds-icon-text-error';
      className = 'slds-text-color_error';
      break;
    case 'SucceededPartial':
      status = 'Partial Success';
      icon = 'warning';
      iconClassName = 'slds-icon slds-icon_x-small slds-icon-text-warning';
      className = 'text-color_warning';
      break;
    case 'Canceled':
    case 'Canceling':
      status = isCancelRequested ? 'Canceling' : record.Status;
      icon = 'ban';
      iconClassName = 'slds-icon slds-icon_x-small slds-icon-text-default';
      className = 'slds-text-color_default';
      break;
    case 'Pending':
    case 'InProgress':
    case 'Finalizing':
      status = record.Status === 'InProgress' ? 'In Progress' : record.Status;
      icon = 'clock';
      iconClassName = 'slds-icon slds-icon_x-small slds-icon-text-default';
      className = 'slds-text-color_default';
      break;
  }
  const quickDeployLabel =
    quickDeployState.unavailableReason && quickDeployState.unavailableReason !== 'notValidation'
      ? QUICK_DEPLOY_UNAVAILABLE_LABELS[quickDeployState.unavailableReason]
      : null;

  return (
    <Grid vertical className="slds-line-height_reset">
      <div className={className}>
        <Icon type="utility" icon={icon} className={iconClassName} />
        {status}
      </div>
      <div className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">{record.CheckOnly ? 'Validation' : 'Deployment'}</div>
      {quickDeployState.canQuickDeploy && quickDeployState.expiresAt && (
        <div className="slds-text-body_small slds-text-color_weak" title={formatDate(quickDeployState.expiresAt, DATE_FORMATS.FULL)}>
          Quick deploy until {quickDeployState.expiresAt.toLocaleDateString()}
        </div>
      )}
      {quickDeployLabel && <div className="slds-text-body_small slds-text-color_weak slds-truncate">{quickDeployLabel}</div>}
      {record.CanceledBy?.Name && (
        <div className="slds-text-body_small slds-text-color_weak slds-truncate">Canceled by {record.CanceledBy.Name}</div>
      )}
    </Grid>
  );
}

function ComponentsRenderer({ row: { record } }: RenderCellProps<OrgDeploymentRow>) {
  return (
    <Grid vertical className="slds-line-height_reset">
      <div>{formatCount(record.NumberComponentsDeployed, record.NumberComponentsTotal)}</div>
      {!!record.NumberComponentErrors && (
        <div className="slds-text-body_small slds-text-color_error">{formatNumber(record.NumberComponentErrors)} errors</div>
      )}
    </Grid>
  );
}

function TestsRenderer({ row: { record } }: RenderCellProps<OrgDeploymentRow>) {
  if (!record.RunTestsEnabled) {
    return <span className="slds-text-color_weak">None</span>;
  }
  return (
    <Grid vertical className="slds-line-height_reset">
      <div>{formatCount(record.NumberTestsCompleted, record.NumberTestsTotal)}</div>
      {!!record.NumberTestErrors && (
        <div className="slds-text-body_small slds-text-color_error">{formatNumber(record.NumberTestErrors)} failed</div>
      )}
    </Grid>
  );
}

function ActionRenderer({ row }: RenderCellProps<OrgDeploymentRow>) {
  const { onView, onQuickDeploy, onCancel } = useContext(DataTableGenericContext) as OrgDeploymentsTableContext;
  const deployAccess = useOperationAccess('metadata.deploy');
  const rowLabel = getRowLabel(row);

  return (
    <Grid
      vertical
      className="slds-line-height_reset"
      css={css`
        width: 155px;
      `}
    >
      {/* Every row repeats these buttons — the names say which deployment they act on */}
      <div className="slds-p-around_xx-small">
        <button
          className="slds-button slds-button_neutral slds-button_stretch"
          aria-label={`View details for ${rowLabel}`}
          onClick={() => onView(row)}
        >
          View Details
        </button>
      </div>
      {row.quickDeployState.canQuickDeploy && (
        <div className="slds-p-around_xx-small">
          <DisabledReasonButton
            className="slds-button slds-button_neutral slds-button_stretch"
            aria-label={`Quick deploy ${rowLabel}`}
            disabled={!deployAccess.allowed}
            disabledReason={deployAccess.deniedReason}
            tooltip="Deploy the validated components without running tests again"
            // the tooltip wraps the button in an inline-block span, which must be full width for the button to stretch
            tooltipClassName="slds-size_full"
            onClick={() => onQuickDeploy(row)}
          >
            Quick Deploy
          </DisabledReasonButton>
        </div>
      )}
      {row.isCancelable && (
        <div className="slds-p-around_xx-small">
          <DisabledReasonButton
            className="slds-button slds-button_text-destructive slds-button_stretch"
            aria-label={`Cancel ${rowLabel}`}
            disabled={!deployAccess.allowed}
            disabledReason={deployAccess.deniedReason}
            tooltipClassName="slds-size_full"
            onClick={() => onCancel(row)}
          >
            Cancel
          </DisabledReasonButton>
        </div>
      )}
    </Grid>
  );
}

const COLUMNS: ColumnWithFilter<OrgDeploymentRow>[] = [
  {
    ...setColumnFromType('createdDate', 'date'),
    name: 'Started',
    key: 'createdDate',
    width: 165,
  },
  {
    ...setColumnFromType('completedDate', 'date'),
    name: 'Completed',
    key: 'completedDate',
    width: 165,
  },
  {
    ...setColumnFromType('record', 'text'),
    name: 'Status',
    key: 'status',
    width: 230,
    renderCell: StatusRenderer,
    getValue: ({ row }) => row.record.Status,
  },
  {
    ...setColumnFromType('source', 'text'),
    name: 'Source',
    key: 'source',
    width: 150,
  },
  {
    ...setColumnFromType('createdByName', 'text'),
    name: 'Started By',
    key: 'createdByName',
    width: 150,
  },
  {
    ...setColumnFromType('record', 'text'),
    name: 'Components',
    key: 'components',
    width: 115,
    renderCell: ComponentsRenderer,
    getValue: ({ row }) => formatCount(row.record.NumberComponentsDeployed, row.record.NumberComponentsTotal),
  },
  {
    ...setColumnFromType('record', 'text'),
    name: 'Tests',
    key: 'tests',
    width: 90,
    renderCell: TestsRenderer,
    getValue: ({ row }) =>
      row.record.RunTestsEnabled ? formatCount(row.record.NumberTestsCompleted, row.record.NumberTestsTotal) : 'None',
  },
  {
    name: 'Actions',
    key: 'actions',
    width: 175,
    sortable: false,
    resizable: false,
    renderCell: ActionRenderer,
  },
];

const ROW_HEIGHT = 27.5;

function getRowHeight({ row }: { type: 'ROW' | 'GROUP'; row: OrgDeploymentRow }) {
  const actionCount = 1 + (row.quickDeployState.canQuickDeploy ? 1 : 0) + (row.isCancelable ? 1 : 0);
  // room for the status cell's three lines, or one stacked button per action
  return ROW_HEIGHT * Math.max(3, actionCount * 1.5);
}

const getRowKey = ({ id }: OrgDeploymentRow) => id;

export function toOrgDeploymentRow(
  record: DeployRequestRecord,
  quickDeployState: OrgDeploymentQuickDeployState,
  historyItem: Maybe<SalesforceDeployHistoryItem>,
  hasRequestedCancel: boolean,
): OrgDeploymentRow {
  const isCancelable = isCancelableDeployment(record);
  return {
    id: record.Id,
    record,
    createdDate: parseSalesforceDate(record.CreatedDate) as Date,
    completedDate: parseSalesforceDate(record.CompletedDate),
    createdByName: record.CreatedBy?.Name || 'Unknown user',
    source: getDeploymentSource(record, historyItem),
    quickDeployState,
    isCancelable: isCancelable && !hasRequestedCancel,
    isCancelRequested: isCancelable && hasRequestedCancel,
    historyItem,
  };
}

export interface OrgDeploymentsTableProps extends OrgDeploymentsTableContext {
  rows: OrgDeploymentRow[];
}

export const OrgDeploymentsTable: FunctionComponent<OrgDeploymentsTableProps> = ({ rows, onView, onQuickDeploy, onCancel }) => {
  const context: OrgDeploymentsTableContext = useMemo(() => ({ onView, onQuickDeploy, onCancel }), [onView, onQuickDeploy, onCancel]);
  return <DataTable columns={COLUMNS} data={rows} getRowKey={getRowKey} context={context} rowHeight={getRowHeight} />;
};

export default OrgDeploymentsTable;
