import { type ColumnWithFilter, DataTable, SELECT_COLUMN_KEY, SelectColumn, SelectFormatter, setColumnFromType } from '@jetstream/ui';
import { useMemo } from 'react';

export type MigrationGridRow = Record<string, string> & { _key: string };

export interface MigrationGridColumn {
  key: string;
  label: string;
  width?: number;
}

interface MigrationGridProps {
  columns: MigrationGridColumn[];
  rows: MigrationGridRow[];
  height?: string;
  quickFilterText?: string | null;
  /** Providing a selection adds the checkbox column */
  selectedKeys?: Set<string>;
  onSelectedKeysChange?: (keys: Set<string>) => void;
}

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
  quickFilterText,
  selectedKeys,
  onSelectedKeysChange,
}: MigrationGridProps) => {
  const isSelectable = !!onSelectedKeysChange;
  const gridColumns = useMemo((): ColumnWithFilter<MigrationGridRow>[] => {
    const dataColumns = columns.map(({ key, label, width }): ColumnWithFilter<MigrationGridRow> => ({
      ...setColumnFromType<MigrationGridRow>(key, 'text'),
      name: label,
      key,
      width: width ?? 200,
      resizable: true,
      sortable: true,
    }));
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
  }, [columns, isSelectable]);

  return (
    <div style={{ height }}>
      <DataTable
        columns={gridColumns}
        data={rows}
        getRowKey={getRowKey}
        includeQuickFilter
        quickFilterText={quickFilterText}
        rowHeight={28}
        {...(isSelectable ? { selectedRows: selectedKeys, onSelectedRowsChange: onSelectedKeysChange } : {})}
      />
    </div>
  );
};
