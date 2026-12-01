import { AutoFullHeightContainer, ColumnWithFilter, DataTable, setColumnFromType } from '@jetstream/ui';
import { FunctionComponent } from 'react';
import { SetupAuditTrailRow } from './setup-audit-trail.types';

const INITIAL_SORT = [{ columnKey: 'createdDate', direction: 'DESC' } as const];

const COLUMNS: ColumnWithFilter<SetupAuditTrailRow>[] = [
  { ...setColumnFromType('createdDate', 'date'), name: 'Date', key: 'createdDate', width: 202, draggable: true },
  { ...setColumnFromType('user', 'text'), name: 'User', key: 'user', width: 160, draggable: true },
  { ...setColumnFromType('section', 'text'), name: 'Section', key: 'section', width: 180, draggable: true },
  { ...setColumnFromType('action', 'text'), name: 'Action', key: 'action', width: 220, draggable: true },
  { ...setColumnFromType('description', 'text'), name: 'Description', key: 'description', width: 560, draggable: true },
  { ...setColumnFromType('delegateUser', 'text'), name: 'Delegate User', key: 'delegateUser', width: 200, draggable: true },
  { ...setColumnFromType('namespace', 'text'), name: 'Namespace', key: 'namespace', width: 110, draggable: true },
];

function getRowKey({ Id }: SetupAuditTrailRow): string {
  return Id;
}

export interface SetupAuditTrailTableProps {
  rows: SetupAuditTrailRow[];
  /** Height of the page header, used until the container can measure its own position */
  heightBuffer: number;
  /** Changes whenever content above the table appears or disappears, so the table re-measures its height */
  recalculateKey: string;
  onSortedAndFilteredRowsChange: (rows: readonly SetupAuditTrailRow[]) => void;
}

export const SetupAuditTrailTable: FunctionComponent<SetupAuditTrailTableProps> = ({
  rows,
  heightBuffer,
  recalculateKey,
  onSortedAndFilteredRowsChange,
}) => {
  return (
    <AutoFullHeightContainer fillHeight setHeightAttr bottomBuffer={10} bufferIfNotRendered={heightBuffer} recalculateKey={recalculateKey}>
      <DataTable
        columns={COLUMNS}
        data={rows}
        getRowKey={getRowKey}
        initialSortColumns={INITIAL_SORT}
        defaultColumnOptions={{ sortable: true }}
        onSortedAndFilteredRowsChange={onSortedAndFilteredRowsChange}
        autoRowHeight
      />
    </AutoFullHeightContainer>
  );
};

export default SetupAuditTrailTable;
