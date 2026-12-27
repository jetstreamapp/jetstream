import { formatNumber } from '@jetstream/shared/ui-utils';
import {
  AutoFullHeightContainer,
  Badge,
  Checkbox,
  ColumnWithFilter,
  DataTable,
  Grid,
  Icon,
  SearchInput,
  setColumnFromType,
  Tooltip,
} from '@jetstream/ui';
import { FunctionComponent, useMemo, useState } from 'react';
import { OrgAlignmentTypeResult } from './orgAlignmentTypes';
import { EXECUTION_STATUS_LABELS, isIncompleteTypeResult } from './orgAlignmentUtils';

interface SummaryRow {
  type: string;
  typeLabel: string;
  statusLabel: string;
  different: number;
  onlyInSource: number;
  onlyInTarget: number;
  same: number;
  notCompared: number;
  managedSkipped: number;
  typeResult: OrgAlignmentTypeResult;
}

const getRowKey = ({ type }: SummaryRow) => type;

function hasDifferences({ counts }: OrgAlignmentTypeResult) {
  return counts.different > 0 || counts.onlyInSource > 0 || counts.onlyInTarget > 0;
}

function canViewComponents({ executionStatus, components }: OrgAlignmentTypeResult) {
  return executionStatus === 'complete' && components.length > 0;
}

/** Whether the type is left out when only types with differences are shown, types that are not finished yet are kept */
function hasNothingToReview(typeResult: OrgAlignmentTypeResult) {
  return typeResult.executionStatus === 'uncomparable' || (typeResult.executionStatus === 'complete' && !hasDifferences(typeResult));
}

function getStatusCell({ type, executionStatus, progressMessage, uncomparableReason, errorMessage, notice }: OrgAlignmentTypeResult) {
  const label = EXECUTION_STATUS_LABELS[executionStatus];
  switch (executionStatus) {
    case 'listing':
    case 'retrieving':
    case 'comparing':
      return <span className="slds-text-color_weak slds-truncate">{progressMessage || 'Processing...'}</span>;
    case 'complete':
      return notice ? (
        <Tooltip id={`org-alignment-summary-notice-${type}`} content={notice}>
          <Badge type="warning">{label}, with a Note</Badge>
        </Tooltip>
      ) : (
        <Badge type="success">{label}</Badge>
      );
    case 'canceled':
      return <Badge type="warning">{label}</Badge>;
    case 'uncomparable':
      return (
        <Tooltip id={`org-alignment-summary-skipped-${type}`} content={uncomparableReason || 'Cannot be compared reliably'}>
          <Badge type="light">{label}</Badge>
        </Tooltip>
      );
    case 'error':
      return (
        <Tooltip id={`org-alignment-summary-error-${type}`} content={errorMessage || 'Failed to compare this type'}>
          <Badge type="error">{label}</Badge>
        </Tooltip>
      );
    default:
      return <Badge type="light">{label}</Badge>;
  }
}

function getColumns(
  canRetry: boolean,
  showManagedSkipped: boolean,
  onViewComponents: (metadataType: string) => void,
  onRetry: (metadataTypes: string[]) => void,
): ColumnWithFilter<SummaryRow>[] {
  const getCountColumn = (key: keyof SummaryRow & string, name: string): ColumnWithFilter<SummaryRow> => ({
    ...setColumnFromType(key, 'number'),
    name,
    key,
    width: 140,
    cellClass: 'slds-text-align_right',
    renderCell: ({ row }) => formatNumber(row[key] as number),
  });

  return [
    {
      key: 'actions',
      name: '',
      width: 40,
      minWidth: 40,
      maxWidth: 40,
      resizable: false,
      sortable: false,
      frozen: true,
      renderCell: ({ row }) => {
        const { type } = row.typeResult;
        const isIncomplete = isIncompleteTypeResult(row.typeResult);
        const canView = canViewComponents(row.typeResult);
        if (!canView && !(isIncomplete && canRetry)) {
          return null;
        }
        const label = canView ? 'View the components of this type' : 'Compare this type again';
        return (
          <div className="slds-grid slds-grid_align-center slds-grid_vertical-align-center h-100 w-100">
            <Tooltip ariaRole="label" content={label}>
              <button
                type="button"
                className="slds-button slds-button_icon"
                onClick={() => (canView ? onViewComponents(type) : onRetry([type]))}
                tabIndex={-1}
              >
                <Icon type="utility" icon={canView ? 'preview' : 'refresh'} className="slds-button__icon" omitContainer title={label} />
              </button>
            </Tooltip>
          </div>
        );
      },
    },
    {
      ...setColumnFromType('typeLabel', 'text'),
      name: 'Metadata Type',
      key: 'typeLabel',
      frozen: true,
      width: 280,
      renderCell: ({ row }) =>
        canViewComponents(row.typeResult) ? (
          <button
            type="button"
            tabIndex={-1}
            className="slds-button slds-truncate"
            title={row.typeLabel}
            onClick={() => onViewComponents(row.type)}
          >
            {row.typeLabel}
          </button>
        ) : (
          row.typeLabel
        ),
    },
    {
      ...setColumnFromType('statusLabel', 'text'),
      name: 'Status',
      key: 'statusLabel',
      width: 220,
      renderCell: ({ row }) => <div className="slds-grid slds-grid_vertical-align-center h-100">{getStatusCell(row.typeResult)}</div>,
    },
    getCountColumn('different', 'Different'),
    getCountColumn('onlyInSource', 'Only in Source'),
    getCountColumn('onlyInTarget', 'Only in Target'),
    getCountColumn('same', 'Same'),
    getCountColumn('notCompared', 'Not Compared'),
    // Not part of Not Compared, which only counts the components that are listed
    ...(showManagedSkipped ? [getCountColumn('managedSkipped', 'Managed Skipped')] : []),
  ];
}

export interface OrgAlignmentSummaryTableProps {
  typeResults: OrgAlignmentTypeResult[];
  /** Types that failed or were canceled */
  incompleteTypes: string[];
  isRunning: boolean;
  /** Changes whenever content above the table grows or collapses so the table height is measured again */
  layoutKey: string;
  onViewComponents: (metadataType: string) => void;
  onRetry: (metadataTypes: string[]) => void;
}

export const OrgAlignmentSummaryTable: FunctionComponent<OrgAlignmentSummaryTableProps> = ({
  typeResults,
  incompleteTypes,
  isRunning,
  layoutKey,
  onViewComponents,
  onRetry,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [onlyTypesWithDifferences, setOnlyTypesWithDifferences] = useState(true);

  const showManagedSkipped = typeResults.some(({ counts }) => counts.managedSkipped > 0);

  const columns = useMemo(
    () => getColumns(!isRunning, showManagedSkipped, onViewComponents, onRetry),
    [isRunning, onRetry, onViewComponents, showManagedSkipped],
  );

  const rows = useMemo(
    () =>
      typeResults
        .filter((typeResult) => !onlyTypesWithDifferences || !hasNothingToReview(typeResult))
        .map((typeResult): SummaryRow => ({
          type: typeResult.type,
          typeLabel: typeResult.typeLabel === typeResult.type ? typeResult.type : `${typeResult.typeLabel} (${typeResult.type})`,
          statusLabel: EXECUTION_STATUS_LABELS[typeResult.executionStatus],
          different: typeResult.counts.different,
          onlyInSource: typeResult.counts.onlyInSource,
          onlyInTarget: typeResult.counts.onlyInTarget,
          same: typeResult.counts.same,
          notCompared: typeResult.counts.uncomparable,
          managedSkipped: typeResult.counts.managedSkipped,
          typeResult,
        })),
    [onlyTypesWithDifferences, typeResults],
  );

  return (
    <div>
      <Grid align="spread" verticalAlign="center" wrap className="slds-m-bottom_x-small">
        <Grid verticalAlign="center" wrap>
          <div className="slds-m-right_small">
            <SearchInput
              id="org-alignment-type-summary-search"
              placeholder="Search metadata types..."
              value={searchTerm}
              onChange={(value) => setSearchTerm(value || '')}
            />
          </div>
          <Checkbox
            id="org-alignment-only-types-with-differences"
            label="Only show types with differences"
            checked={onlyTypesWithDifferences}
            onChange={setOnlyTypesWithDifferences}
          />
        </Grid>
        {incompleteTypes.length > 0 && !isRunning && (
          <button type="button" className="slds-button slds-button_neutral" onClick={() => onRetry(incompleteTypes)}>
            <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
            Retry {formatNumber(incompleteTypes.length)} Incomplete {incompleteTypes.length === 1 ? 'Type' : 'Types'}
          </button>
        )}
      </Grid>
      {rows.length === 0 && typeResults.length > 0 && (
        <p className="slds-m-bottom_x-small" role="status">
          No differences were found in the metadata types that were compared.
        </p>
      )}
      <AutoFullHeightContainer fillHeight setHeightAttr bottomBuffer={25} minHeight="22rem" recalculateKey={layoutKey}>
        <DataTable columns={columns} data={rows} getRowKey={getRowKey} includeQuickFilter quickFilterText={searchTerm} />
      </AutoFullHeightContainer>
    </div>
  );
};

export default OrgAlignmentSummaryTable;
