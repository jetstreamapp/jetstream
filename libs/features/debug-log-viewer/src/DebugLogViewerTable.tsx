import { css } from '@emotion/react';
import { ApexLogWithViewed, ContextMenuItem } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  ColumnWithFilter,
  ContextAction,
  ContextMenuActionData,
  DataTable,
  Icon,
  RenderCellProps,
  RowWithKey,
  TABLE_CONTEXT_MENU_ITEMS,
  copyGenericTableDataToClipboard,
  setColumnFromType,
} from '@jetstream/ui';
import { FunctionComponent, ReactNode, useCallback, useEffect, useMemo, useRef } from 'react';

export type OrgDebugLogRow = ApexLogWithViewed & { isLocal?: false };

/** A log file the user opened locally (dropped, uploaded or pasted). Only carries the fields the table shows */
export interface LocalDebugLogRow {
  isLocal: true;
  Id: string;
  'LogUser.Name': string;
  Application: string;
  Operation: string;
  LogLength: string | null;
  LastModifiedDate: string;
}

/** A log row from the org, or a log file the user opened locally */
export type DebugLogRow = OrgDebugLogRow | LocalDebugLogRow;

function LogStatusRenderer({ row, onRemoveLocalLog }: { row: DebugLogRow; onRemoveLocalLog: (row: LocalDebugLogRow) => void }): ReactNode {
  if (row.isLocal) {
    return (
      <span className="slds-grid slds-grid_vertical-align-center">
        <span className="slds-badge slds-badge_lightest slds-m-around_none" title="Opened from your device and analyzed locally">
          Local
        </span>
        <button
          type="button"
          className="slds-button slds-button_icon slds-button_icon-x-small slds-m-left_xx-small"
          // The grid owns roving tabindex/keyboard navigation inside cells
          tabIndex={-1}
          aria-label={`Remove ${row.Operation}`}
          title="Remove from list"
          onClick={(event) => {
            event.stopPropagation();
            onRemoveLocalLog(row);
          }}
        >
          <Icon type="utility" icon="close" className="slds-button__icon" omitContainer />
        </button>
      </span>
    );
  }
  if (row.viewed) {
    return (
      <Icon
        css={css`
          margin-left: 8px;
        `}
        type="utility"
        icon="preview"
        className="slds-icon slds-icon-text-default slds-icon_xx-small"
        title="You have previously viewed this log"
      />
    );
  }
  return null;
}

const INITIAL_SORT = [{ columnKey: 'LastModifiedDate', direction: 'DESC' } as const];

const COLUMNS: ColumnWithFilter<DebugLogRow>[] = [
  {
    name: '',
    key: 'viewed',
    width: 92,
    resizable: false,
    sortable: false,
  },
  {
    ...setColumnFromType('LogUser.Name', 'text'),
    name: 'User',
    key: 'LogUser.Name',
    width: 125,
    draggable: true,
  },
  {
    ...setColumnFromType('Application', 'text'),
    name: 'Application',
    key: 'Application',
    width: 125,
    draggable: true,
  },
  {
    ...setColumnFromType('Operation', 'text'),
    name: 'Operation',
    key: 'Operation',
    width: 125,
    draggable: true,
  },
  {
    ...setColumnFromType('Status', 'text'),
    name: 'Status',
    key: 'Status',
    width: 125,
    draggable: true,
  },
  {
    ...setColumnFromType('LogLength', 'text'),
    name: 'Size',
    key: 'LogLength',
    width: 100,
    draggable: true,
  },
  {
    ...setColumnFromType('LastModifiedDate', 'date'),
    name: 'Time',
    key: 'LastModifiedDate',
    width: 202,
    draggable: true,
  },
];

const FIELDS = COLUMNS.filter((col) => col.key !== 'viewed').map((col) => col.key);

function getRowId({ Id }: DebugLogRow): string {
  return Id;
}

export interface DebugLogViewerTableProps {
  logs: DebugLogRow[];
  /** Id of the log currently shown in the results pane — its row is highlighted. */
  activeLogId?: string | null;
  onRowSelection: (log: DebugLogRow) => void;
  onRemoveLocalLog: (log: LocalDebugLogRow) => void;
}

export const DebugLogViewerTable: FunctionComponent<DebugLogViewerTableProps> = ({
  logs,
  activeLogId,
  onRowSelection,
  onRemoveLocalLog,
}) => {
  // Columns are built once, so handlers are read through refs to always call the latest props
  const onRowSelectionRef = useRef(onRowSelection);
  const onRemoveLocalLogRef = useRef(onRemoveLocalLog);
  useEffect(() => {
    onRowSelectionRef.current = onRowSelection;
    onRemoveLocalLogRef.current = onRemoveLocalLog;
  }, [onRowSelection, onRemoveLocalLog]);

  const handleContextMenuAction = useCallback((item: ContextMenuItem<ContextAction>, data: ContextMenuActionData<RowWithKey>) => {
    copyGenericTableDataToClipboard(item.value, FIELDS, data);
  }, []);

  // Highlight the row whose log is currently displayed in the results pane.
  const rowClass = useCallback(
    (row: DebugLogRow) => (activeLogId && row.Id === activeLogId ? 'jgrid-row-selected' : undefined),
    [activeLogId],
  );

  // The new DataTable has no `onCellClick`. Preserve the legacy "click a row to view its log"
  // behavior by wrapping each column's rendered cell content in a click handler. `role="button"` (with
  // tabIndex=-1 so it stays out of the page tab order) lets the grid's keyboard activation — Enter/Space
  // on the cell — trigger the same handler as a click.
  const columns = useMemo<ColumnWithFilter<DebugLogRow>[]>(
    () =>
      COLUMNS.map((column) => {
        const isStatusColumn = column.key === 'viewed';
        const renderCell = isStatusColumn
          ? ({ row }: RenderCellProps<DebugLogRow>) => (
              <LogStatusRenderer row={row} onRemoveLocalLog={(log) => onRemoveLocalLogRef.current(log)} />
            )
          : column.renderCell;
        return {
          ...column,
          renderCell: (props: RenderCellProps<DebugLogRow>) => {
            const content = renderCell ? renderCell(props) : props.value === null || props.value === undefined ? '' : String(props.value);
            // Cells with no rendered content would otherwise be nameless buttons; cells with content
            // (including falsy values like 0 that still render) are named by it. The status column
            // is icon-only for org logs, so it is named explicitly rather than by the icon's tooltip text.
            const isEmptyContent = content === null || content === undefined || content === '';
            return (
              <div
                role="button"
                tabIndex={-1}
                aria-label={
                  isStatusColumn
                    ? `View log${!props.row.isLocal && props.row.viewed ? ' (previously viewed)' : ''}`
                    : isEmptyContent
                      ? 'View log'
                      : undefined
                }
                css={css`
                  width: 100%;
                  height: 100%;
                `}
                onClick={() => onRowSelectionRef.current(props.row)}
              >
                {content}
              </div>
            );
          },
        };
      }),
    [],
  );

  return (
    <AutoFullHeightContainer fillHeight setHeightAttr bottomBuffer={75}>
      <DataTable
        columns={columns}
        data={logs}
        getRowKey={getRowId}
        rowClass={rowClass}
        initialSortColumns={INITIAL_SORT}
        defaultColumnOptions={{ sortable: true }}
        contextMenuItems={TABLE_CONTEXT_MENU_ITEMS}
        contextMenuAction={handleContextMenuAction}
      />
    </AutoFullHeightContainer>
  );
};

export default DebugLogViewerTable;
