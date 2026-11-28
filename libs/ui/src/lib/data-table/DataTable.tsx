/* eslint-disable @typescript-eslint/no-explicit-any */
import { ContextMenuItem, SalesforceOrgUi } from '@jetstream/types';
import { ExpandedState, RowSelectionState } from '@tanstack/react-table';
import { forwardRef, useMemo } from 'react';
import { DataTableV2, DataTableV2Props } from './grid/DataTableV2';
import {
  ColumnWithFilter,
  ContextMenuActionData,
  ContextMenuItems,
  DataTableRef,
  DefaultColumnOptions,
  GridCellRef,
  PasteEvent,
  RowWithKey,
  SortColumn,
} from './grid/grid-types';

/**
 * Public flat data table. Thin wrapper over the new headless-TanStack grid (DataTableV2) that preserves
 * the legacy prop surface (selectedRows Set, rowHeight number|fn, topSummaryRows, etc.) so call sites
 * migrate with no code changes.
 */
export interface DataTableProps<T extends object = RowWithKey, TContext = Record<string, any>> {
  /** Spreadsheet-style cell range selection on data cells (drag / shift-click / Ctrl-click). Default true. */
  enableCellSelection?: boolean;
  data: T[];
  columns: ColumnWithFilter<T>[];
  getRowKey: (row: T) => string;
  org?: SalesforceOrgUi;
  serverUrl?: string;
  skipFrontdoorLogin?: boolean;
  quickFilterText?: string | null;
  includeQuickFilter?: boolean;
  context?: TContext;
  /** Omit to get the standard copy cell/row/column/table actions, which the grid resolves and dispatches
   * itself; supply a list/builder (plus `contextMenuAction`) to replace them, or `[]` to opt out. */
  contextMenuItems?: ContextMenuItems<T>;
  // `any` so call sites may type their handler against a narrower row type without variance errors.
  contextMenuAction?: (item: ContextMenuItem, data: ContextMenuActionData<any>) => void;
  /** Consumer-supplied builder for extra per-column header menu items (must be stable). Items dispatch
   * through `contextMenuAction`; they are omitted from the menu without one. */
  getColumnHeaderMenuItems?: (columnId: string) => ContextMenuItem[];
  initialSortColumns?: SortColumn[];
  rowAlwaysVisible?: (row: T) => boolean;
  ignoreRowInSetFilter?: (row: T) => boolean;
  /**
   * For genuine parent→child hierarchy (tree): return a row's child rows, or undefined for leaves.
   * Use this instead of `DataTree`'s `groupBy` when parent rows are real data rows (not synthetic
   * group labels). Compose the chevron/indentation in a column's `renderCell` with `TreeExpander`.
   */
  getSubRows?: (row: T, index: number) => T[] | undefined;
  /** Controlled expanded state (keyed by row id). Uncontrolled when omitted — see `defaultExpanded`. */
  expanded?: ExpandedState;
  onExpandedChange?: (expanded: ExpandedState) => void;
  /** Initial expanded state when uncontrolled; `true` expands every expandable row. */
  defaultExpanded?: ExpandedState | boolean;
  onReorderColumns?: (columns: string[], columnOrder: number[]) => void;
  onSortedAndFilteredRowsChange?: (rows: readonly T[]) => void;
  onSortColumnsChange?: (sortColumns: SortColumn[]) => void;
  onRowsChange?: (rows: T[], data: { indexes: number[]; column: ColumnWithFilter<T> }) => void;
  /** Called when the user pastes into the selection (Ctrl/Cmd+V or context-menu Paste). */
  onPaste?: (event: PasteEvent) => void;
  /** Undo the last edit/paste (Ctrl/Cmd+Z); the consumer owns the row-snapshot history. */
  onUndo?: () => void;
  /** Redo the last undone edit (Ctrl/Cmd+Shift+Z or Ctrl/Cmd+Y). */
  onRedo?: () => void;
  /** Revert the given modified cells to their original values (context-menu "Revert"). */
  onRevertCells?: (cells: GridCellRef[]) => void;
  /** Whether a cell holds an unsaved modification — gates the context-menu "Revert" item. */
  isCellDirty?: (rowId: string, columnId: string) => boolean;
  /** Fixed numeric row height, or a per-row callback `({ type, row, columnWidths }) => number`. Rows are
   * pinned to the returned height and are not DOM-measured, so the value must reflect the actual rendered
   * height. `columnWidths` (a live `columnId → pixel width` map) lets a width-dependent height track resizes. */
  rowHeight?: number | ((args: { type: 'ROW' | 'GROUP'; row: T; columnWidths: Record<string, number> }) => number);
  rowClass?: (row: T) => string | undefined;
  selectedRows?: ReadonlySet<any>;
  onSelectedRowsChange?: (selectedRows: Set<string>) => void;
  /** Optional per-row predicate controlling whether a row can be selected (also respected by header select-all and shift-range selection). */
  isRowSelectable?: (row: T) => boolean;
  /** Pinned summary rows rendered below the header (legacy `topSummaryRows`). */
  topSummaryRows?: any[];
  summaryRowHeight?: number;
  defaultColumnOptions?: DefaultColumnOptions<T>;
  className?: string;
  'aria-label'?: string;
  /** Opt-in: rows wrap and grow to fit their content (DOM-measured, virtualization preserved). Disables
   * column virtualization, so use only for grids whose columns fit without horizontal scrolling. */
  autoRowHeight?: boolean;
}

/** Map the legacy DataTable/DataTree prop surface onto DataTableV2 props (selection Set↔Record, etc.). */
export function useMappedV2Props<T extends object = RowWithKey>(props: DataTableProps<T>): DataTableV2Props<T> {
  const { selectedRows, onSelectedRowsChange, topSummaryRows, summaryRowHeight, defaultColumnOptions, ...rest } = props as any;

  const rowSelection = useMemo<RowSelectionState | undefined>(() => {
    if (!selectedRows) {
      return undefined;
    }
    const record: RowSelectionState = {};
    selectedRows.forEach((key: string) => (record[key] = true));
    return record;
  }, [selectedRows]);

  const handleRowSelectionChange = useMemo(() => {
    if (!onSelectedRowsChange) {
      return undefined;
    }
    return (record: RowSelectionState) => onSelectedRowsChange(new Set(Object.keys(record).filter((key) => record[key])));
  }, [onSelectedRowsChange]);

  // The legacy wrappers always injected these defaults before handing columns to react-data-grid;
  // most call sites rely on them rather than flagging each column.
  const mergedDefaultColumnOptions = useMemo<DefaultColumnOptions<T>>(
    () => ({ resizable: true, sortable: true, ...defaultColumnOptions }),
    [defaultColumnOptions],
  );

  return {
    ...rest,
    ariaLabel: props['aria-label'],
    enableRowSelection: !!(selectedRows || onSelectedRowsChange),
    rowSelection,
    onRowSelectionChange: handleRowSelectionChange,
    defaultColumnOptions: mergedDefaultColumnOptions,
    // Legacy react-data-grid allowed adding secondary sorts with a modifier-click.
    enableMultiSort: true,
    summaryRows: topSummaryRows,
    summaryRowHeight,
  } as DataTableV2Props<T>;
}

function DataTableInner<T extends object = RowWithKey>(props: DataTableProps<T>, ref: React.Ref<DataTableRef<T>>) {
  const mapped = useMappedV2Props(props);
  return <DataTableV2<T> {...mapped} ref={ref} role={props.getSubRows ? 'treegrid' : 'grid'} />;
}

export const DataTable = forwardRef(DataTableInner) as unknown as <T extends object = RowWithKey>(
  props: DataTableProps<T> & { ref?: React.Ref<DataTableRef<T>> },
) => React.ReactElement;
