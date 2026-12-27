import { BadgeType, ListItem } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  Badge,
  ColumnWithFilter,
  ComboboxWithItems,
  DataTable,
  dataTableDateFormatter,
  DataTableSelectedContext,
  Grid,
  Icon,
  SearchInput,
  SELECT_COLUMN_KEY,
  SelectColumn,
  setColumnFromType,
  Tooltip,
} from '@jetstream/ui';
import { FunctionComponent, ReactNode, useCallback, useMemo } from 'react';
import { OrgAlignmentComponentItem, OrgAlignmentDiffStatus, OrgAlignmentStatusFilter } from './orgAlignmentTypes';
import { getStatusLabel } from './orgAlignmentUtils';

export const ALL_TYPES_FILTER = 'ALL';
export const ANY_TIME_FILTER = 'ANY';

const MODIFIED_FILTER_ITEMS: ListItem[] = [
  { id: ANY_TIME_FILTER, value: ANY_TIME_FILTER, label: 'Modified Any Time' },
  ...['1', '7', '30', '90'].map((days) => ({
    id: days,
    value: days,
    label: days === '1' ? 'Modified in the Last Day' : `Modified in the Last ${days} Days`,
  })),
];

const STATUS_BADGE_TYPES: Record<OrgAlignmentDiffStatus, BadgeType> = {
  different: 'warning',
  onlyInSource: 'inverse',
  onlyInTarget: 'inverse',
  same: 'success',
  uncomparable: 'light',
};

interface ComponentRow {
  key: string;
  fullName: string;
  typeLabel: string;
  statusLabel: string;
  sourceModifiedBy: string | null;
  sourceModifiedDate: Date | null;
  targetModifiedBy: string | null;
  targetModifiedDate: Date | null;
  component: OrgAlignmentComponentItem;
}

const getRowKey = ({ key }: ComponentRow) => key;

const toDate = (value: Date | string | null | undefined) => (value ? new Date(value) : null);

function getColumns(
  orgLabels: { source: string; target: string },
  onView: (component: OrgAlignmentComponentItem) => void,
): ColumnWithFilter<ComponentRow>[] {
  return [
    { ...SelectColumn, key: SELECT_COLUMN_KEY, resizable: false },
    {
      key: 'view',
      name: '',
      width: 40,
      minWidth: 40,
      maxWidth: 40,
      resizable: false,
      sortable: false,
      frozen: true,
      renderCell: ({ row }) => {
        if (row.component.status === 'uncomparable') {
          return null;
        }
        const isOneSided = row.component.status === 'onlyInSource' || row.component.status === 'onlyInTarget';
        const label = isOneSided ? 'View the content' : 'Compare the content';
        return (
          <div className="slds-grid slds-grid_align-center slds-grid_vertical-align-center h-100 w-100">
            <Tooltip ariaRole="label" content={label}>
              <button type="button" className="slds-button slds-button_icon" onClick={() => onView(row.component)} tabIndex={-1}>
                <Icon type="utility" icon="preview" className="slds-button__icon" omitContainer title={label} />
              </button>
            </Tooltip>
          </div>
        );
      },
    },
    { ...setColumnFromType('fullName', 'text'), name: 'Component', key: 'fullName', frozen: true, width: 320 },
    { ...setColumnFromType('typeLabel', 'text'), name: 'Type', key: 'typeLabel', width: 190 },
    {
      ...setColumnFromType('statusLabel', 'text'),
      name: 'Status',
      key: 'statusLabel',
      width: 200,
      renderCell: ({ row }) => {
        const { key, status, uncomparableReason, isManaged } = row.component;
        const badge = (
          <Badge
            type={STATUS_BADGE_TYPES[status]}
            title={uncomparableReason ? undefined : getStatusLabel(status, orgLabels.source, orgLabels.target)}
          >
            {row.statusLabel}
          </Badge>
        );
        return (
          <div className="slds-grid slds-grid_vertical-align-center h-100">
            {uncomparableReason ? (
              <Tooltip id={`org-alignment-status-${key}`} content={uncomparableReason}>
                {badge}
              </Tooltip>
            ) : (
              badge
            )}
            {isManaged && (
              <Badge type="light" className="slds-m-left_xx-small">
                Managed
              </Badge>
            )}
          </div>
        );
      },
    },
    {
      ...setColumnFromType('sourceModifiedDate', 'date'),
      renderCell: ({ row }) => dataTableDateFormatter(row.sourceModifiedDate),
      name: 'Source Last Modified',
      key: 'sourceModifiedDate',
      width: 190,
    },
    { ...setColumnFromType('sourceModifiedBy', 'text'), name: 'Source Last Modified By', key: 'sourceModifiedBy', width: 220 },
    {
      ...setColumnFromType('targetModifiedDate', 'date'),
      renderCell: ({ row }) => dataTableDateFormatter(row.targetModifiedDate),
      name: 'Target Last Modified',
      key: 'targetModifiedDate',
      width: 190,
    },
    { ...setColumnFromType('targetModifiedBy', 'text'), name: 'Target Last Modified By', key: 'targetModifiedBy', width: 190 },
  ];
}

export interface OrgAlignmentComponentsTableProps {
  /** Components that match the status, type and modified filters */
  components: OrgAlignmentComponentItem[];
  orgLabels: { source: string; target: string };
  statusFilterItems: ListItem[];
  statusFilter: OrgAlignmentStatusFilter;
  typeFilterItems: ListItem[];
  typeFilter: string;
  /** Number of days, or `ANY_TIME_FILTER` */
  modifiedFilter: string;
  /** Set when a filter is hiding components, describes what is being shown */
  filterDescription: string | null;
  searchTerm: string;
  selectedKeys: Set<string>;
  /** Changes whenever content above the table grows or collapses so the table height is measured again */
  layoutKey: string;
  /** The number of selected components, and what can be done without changing an org */
  selectionActions: ReactNode;
  /** Which org to deploy to, delete and deploy */
  deployActions: ReactNode;
  onStatusFilterChange: (statusFilter: OrgAlignmentStatusFilter) => void;
  onTypeFilterChange: (metadataType: string) => void;
  onModifiedFilterChange: (modifiedFilter: string) => void;
  onSearchTermChange: (searchTerm: string) => void;
  onResetFilters: () => void;
  /** Called with the components on screen, after searching, sorting and filtering by column */
  onVisibleComponentsChange: (components: OrgAlignmentComponentItem[]) => void;
  onSelectedKeysChange: (selectedKeys: Set<string>) => void;
  onView: (component: OrgAlignmentComponentItem) => void;
}

export const OrgAlignmentComponentsTable: FunctionComponent<OrgAlignmentComponentsTableProps> = ({
  components,
  orgLabels,
  statusFilterItems,
  statusFilter,
  typeFilterItems,
  typeFilter,
  modifiedFilter,
  filterDescription,
  searchTerm,
  selectedKeys,
  layoutKey,
  selectionActions,
  deployActions,
  onStatusFilterChange,
  onTypeFilterChange,
  onModifiedFilterChange,
  onSearchTermChange,
  onResetFilters,
  onVisibleComponentsChange,
  onSelectedKeysChange,
  onView,
}) => {
  const columns = useMemo(() => getColumns(orgLabels, onView), [onView, orgLabels]);

  const rows = useMemo(
    () =>
      components.map((component): ComponentRow => ({
        key: component.key,
        fullName: component.fullName,
        typeLabel: component.typeLabel,
        statusLabel: getStatusLabel(component.status),
        sourceModifiedBy: component.sourceItem?.lastModifiedByName ?? null,
        sourceModifiedDate: toDate(component.sourceItem?.lastModifiedDate),
        targetModifiedBy: component.targetItem?.lastModifiedByName ?? null,
        targetModifiedDate: toDate(component.targetItem?.lastModifiedDate),
        component,
      })),
    [components],
  );

  const handleRowsChange = useCallback(
    (visibleRows: readonly ComponentRow[]) => onVisibleComponentsChange(visibleRows.map(({ component }) => component)),
    [onVisibleComponentsChange],
  );

  return (
    <DataTableSelectedContext.Provider value={{ selectedRowIds: selectedKeys, getRowKey }}>
      {/* Always two rows: there are too many controls for one, it would wrap at a different place on every screen */}
      <Grid verticalAlign="center" wrap>
        <div className="slds-m-right_x-small slds-m-bottom_xx-small" style={{ width: '14rem' }}>
          <ComboboxWithItems
            comboboxProps={{ label: 'Status', hideLabel: true, placeholder: 'Filter by status', itemLength: 10 }}
            items={statusFilterItems}
            selectedItemId={statusFilter}
            onSelected={({ id }) => onStatusFilterChange(id as OrgAlignmentStatusFilter)}
          />
        </div>
        <div className="slds-m-right_x-small slds-m-bottom_xx-small" style={{ width: '14rem' }}>
          <ComboboxWithItems
            comboboxProps={{ label: 'Metadata type', hideLabel: true, placeholder: 'Filter by metadata type', itemLength: 10 }}
            items={typeFilterItems}
            selectedItemId={typeFilter}
            onSelected={({ id }) => onTypeFilterChange(id)}
          />
        </div>
        <div className="slds-m-right_x-small slds-m-bottom_xx-small" style={{ width: '13rem' }}>
          <ComboboxWithItems
            comboboxProps={{ label: 'Last modified', hideLabel: true, itemLength: 10 }}
            items={MODIFIED_FILTER_ITEMS}
            selectedItemId={modifiedFilter}
            onSelected={({ id }) => onModifiedFilterChange(id)}
          />
        </div>
        <div className="slds-m-right_x-small slds-m-bottom_xx-small">
          <SearchInput
            id="org-alignment-component-search"
            placeholder="Search components..."
            value={searchTerm}
            onChange={(value) => onSearchTermChange(value || '')}
          />
        </div>
        {filterDescription && (
          <div className="slds-m-bottom_xx-small slds-text-color_weak" role="status">
            {filterDescription}
            <button type="button" className="slds-button slds-m-left_x-small" onClick={onResetFilters}>
              Reset filters
            </button>
          </div>
        )}
      </Grid>
      <Grid align="spread" verticalAlign="center" wrap className="slds-m-bottom_x-small">
        <Grid verticalAlign="center" wrap className="slds-m-bottom_xx-small">
          {selectionActions}
        </Grid>
        <Grid verticalAlign="center" wrap className="slds-m-bottom_xx-small">
          {deployActions}
        </Grid>
      </Grid>
      <AutoFullHeightContainer fillHeight setHeightAttr bottomBuffer={25} minHeight="22rem" recalculateKey={layoutKey}>
        <DataTable
          columns={columns}
          data={rows}
          getRowKey={getRowKey}
          includeQuickFilter
          quickFilterText={searchTerm}
          selectedRows={selectedKeys}
          onSelectedRowsChange={onSelectedKeysChange}
          onSortedAndFilteredRowsChange={handleRowsChange}
        />
      </AutoFullHeightContainer>
    </DataTableSelectedContext.Provider>
  );
};

export default OrgAlignmentComponentsTable;
