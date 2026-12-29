import type { SalesforceOrgUi } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  type ColumnWithFilter,
  DataTable,
  RecordLookupPopover,
  SELECT_COLUMN_KEY,
  SelectColumn,
  SelectFormatter,
  setColumnFromType,
} from '@jetstream/ui';
import { applicationCookieState, selectSkipFrontdoorAuth } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useMemo } from 'react';

export type MigrationGridRow = Record<string, string> & { _key: string };

export interface MigrationGridColumn {
  key: string;
  label: string;
  width?: number;
  /** The cell is a record in this org: clicking it shows the record and links to it in Salesforce */
  recordIn?: 'source' | 'target';
  /** The row key that holds the record's Id, when the cell shows something other than the bare Id */
  recordIdKey?: string;
}

interface MigrationGridProps {
  columns: MigrationGridColumn[];
  rows: MigrationGridRow[];
  height?: string;
  /** Shows long texts on several lines instead of cutting them off */
  wrapText?: boolean;
  /**
   * Grow to the bottom of the page instead of using `height`, which then becomes the least it will be. Change
   * `fillPageKey` whenever something above the grid appears or goes, so the space is measured again.
   */
  fillPage?: boolean;
  fillPageKey?: string | number | boolean;
  quickFilterText?: string | null;
  /** Providing a selection adds the checkbox column */
  selectedKeys?: Set<string>;
  onSelectedKeysChange?: (keys: Set<string>) => void;
  /** Needed for columns with `recordIn`. Without the org (a migration loaded from a package has no source) the cell stays plain text. */
  sourceOrg?: SalesforceOrgUi | null;
  targetOrg?: SalesforceOrgUi | null;
}

interface RecordCellProps {
  org: SalesforceOrgUi;
  recordId: string;
  text: string;
}

const RecordCell = ({ org, recordId, text }: RecordCellProps) => {
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);
  return (
    <RecordLookupPopover
      org={org}
      serverUrl={serverUrl}
      recordId={recordId}
      skipFrontDoorAuth={skipFrontDoorAuth}
      returnUrl={`/${recordId}`}
      removeFromTabOrder
      displayValue={text === recordId ? undefined : <span className="slds-truncate">{text}</span>}
    />
  );
};

/** The padding and card border between the bottom of a grid and the bottom of the page */
const PAGE_BOTTOM_BUFFER_PX = 40;

function getRowKey({ _key }: MigrationGridRow) {
  return _key;
}

/** Values are shown exactly as they will be sent, so everything is flattened to text up front */
export function toGridValue(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** A read-only grid of plain text columns, with optional row selection. Shared by every step of the migration. */
export const MigrationGrid = ({
  columns,
  rows,
  height = '22rem',
  wrapText,
  fillPage,
  fillPageKey,
  quickFilterText,
  selectedKeys,
  onSelectedKeysChange,
  sourceOrg,
  targetOrg,
}: MigrationGridProps) => {
  const isSelectable = !!onSelectedKeysChange;
  const gridColumns = useMemo((): ColumnWithFilter<MigrationGridRow>[] => {
    const dataColumns = columns.map(({ key, label, width, recordIn, recordIdKey }): ColumnWithFilter<MigrationGridRow> => {
      const recordOrg = recordIn === 'source' ? sourceOrg : recordIn === 'target' ? targetOrg : null;
      return {
        ...setColumnFromType<MigrationGridRow>(key, 'text'),
        name: label,
        key,
        width: width ?? 200,
        resizable: true,
        sortable: true,
        ...(recordOrg
          ? {
              renderCell: ({ row }) => {
                const recordId = row[recordIdKey ?? key];
                return recordId ? <RecordCell org={recordOrg} recordId={recordId} text={row[key]} /> : row[key];
              },
            }
          : {}),
      };
    });
    if (!isSelectable) {
      return dataColumns;
    }
    return [
      {
        ...SelectColumn,
        key: SELECT_COLUMN_KEY,
        resizable: false,
        width: 35,
        minWidth: 35,
        maxWidth: 35,
        renderCell: (args) => SelectColumn.renderCell?.(args) || <SelectFormatter {...args} />,
      } as ColumnWithFilter<MigrationGridRow>,
      ...dataColumns,
    ];
  }, [columns, isSelectable, sourceOrg, targetOrg]);

  const table = (
    <DataTable
      columns={gridColumns}
      data={rows}
      getRowKey={getRowKey}
      includeQuickFilter
      quickFilterText={quickFilterText}
      rowHeight={wrapText ? undefined : 28}
      autoRowHeight={wrapText}
      {...(isSelectable ? { selectedRows: selectedKeys, onSelectedRowsChange: onSelectedKeysChange } : {})}
    />
  );

  if (fillPage) {
    return (
      <AutoFullHeightContainer
        fillHeight
        setHeightAttr
        bottomBuffer={PAGE_BOTTOM_BUFFER_PX}
        minHeight={height}
        recalculateKey={fillPageKey}
      >
        {table}
      </AutoFullHeightContainer>
    );
  }
  return <div style={{ height }}>{table}</div>;
};
