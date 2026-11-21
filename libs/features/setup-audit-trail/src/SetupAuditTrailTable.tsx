import { ContextMenuItem } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  ColumnWithFilter,
  ContextAction,
  ContextMenuActionData,
  DataTable,
  RowWithKey,
  TABLE_CONTEXT_MENU_ITEMS,
  copyGenericTableDataToClipboard,
  setColumnFromType,
} from '@jetstream/ui';
import { FunctionComponent, useCallback } from 'react';
import { SetupAuditTrailRow } from './setup-audit-trail.types';

const INITIAL_SORT = [{ columnKey: 'createdDate', direction: 'DESC' } as const];

const COLUMNS: ColumnWithFilter<SetupAuditTrailRow>[] = [
  { ...setColumnFromType('createdDate', 'date'), name: 'Date', key: 'createdDate', width: 202, draggable: true },
  { ...setColumnFromType('user', 'text'), name: 'User', key: 'user', width: 160, draggable: true },
  { ...setColumnFromType('section', 'text'), name: 'Section', key: 'section', width: 180, draggable: true },
  { ...setColumnFromType('action', 'text'), name: 'Action', key: 'action', width: 220, draggable: true },
  { ...setColumnFromType('description', 'text'), name: 'Description', key: 'description', width: 560, draggable: true },
  { ...setColumnFromType('delegateUser', 'text'), name: 'Delegate User', key: 'delegateUser', width: 130, draggable: true },
  { ...setColumnFromType('namespace', 'text'), name: 'Namespace', key: 'namespace', width: 110, draggable: true },
];

const FIELDS = COLUMNS.map(({ key }) => key);

function getRowKey({ Id }: SetupAuditTrailRow): string {
  return Id;
}

export interface SetupAuditTrailTableProps {
  rows: SetupAuditTrailRow[];
  bottomBuffer: number;
}

export const SetupAuditTrailTable: FunctionComponent<SetupAuditTrailTableProps> = ({ rows, bottomBuffer }) => {
  const handleContextMenuAction = useCallback((item: ContextMenuItem<ContextAction>, data: ContextMenuActionData<RowWithKey>) => {
    copyGenericTableDataToClipboard(item.value, FIELDS, data);
  }, []);

  return (
    <AutoFullHeightContainer fillHeight setHeightAttr bottomBuffer={bottomBuffer}>
      <DataTable
        columns={COLUMNS}
        data={rows}
        getRowKey={getRowKey}
        initialSortColumns={INITIAL_SORT}
        defaultColumnOptions={{ sortable: true }}
        contextMenuItems={TABLE_CONTEXT_MENU_ITEMS}
        contextMenuAction={handleContextMenuAction}
      />
    </AutoFullHeightContainer>
  );
};

export default SetupAuditTrailTable;
