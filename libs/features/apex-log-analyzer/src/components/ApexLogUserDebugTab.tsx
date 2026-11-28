import { css } from '@emotion/react';
import { ListItem } from '@jetstream/types';
import { Badge, ColumnWithFilter, DataTable, Picklist, SearchInput } from '@jetstream/ui';
import { useId, useMemo, useState } from 'react';
import type { AnalyzedApexLog, UserDebugRow } from '../types/apex-log-analysis.types';
import { GridContainer, JumpToLine, JumpToLineButton, TabEmptyState, TabLayout } from './apex-log-renderers';

export interface ApexLogUserDebugTabProps {
  analysis: AnalyzedApexLog;
  onJumpToLine: JumpToLine;
}

const ALL_LEVELS = '__ALL__';
const getRowKey = ({ id }: UserDebugRow) => id;

function levelBadgeType(level: string) {
  if (level === 'ERROR') {
    return 'error';
  }
  if (level === 'WARN') {
    return 'warning';
  }
  return 'default';
}

export function ApexLogUserDebugTab({ analysis, onJumpToLine }: ApexLogUserDebugTabProps) {
  const id = useId();
  const { userDebugEntries } = analysis;
  const [search, setSearch] = useState('');
  const [level, setLevel] = useState(ALL_LEVELS);

  const levelItems = useMemo<ListItem[]>(() => {
    const levels = Array.from(new Set(userDebugEntries.map(({ level }) => level)));
    return [{ id: ALL_LEVELS, value: ALL_LEVELS, label: 'All levels' }, ...levels.map((value) => ({ id: value, value, label: value }))];
  }, [userDebugEntries]);

  const rows = useMemo(() => {
    const searchValue = search.trim().toLowerCase();
    return userDebugEntries.filter(
      (entry) => (level === ALL_LEVELS || entry.level === level) && (!searchValue || entry.message.toLowerCase().includes(searchValue)),
    );
  }, [userDebugEntries, search, level]);

  const columns = useMemo<ColumnWithFilter<UserDebugRow>[]>(
    () => [
      { key: 'timestamp', name: 'Time', width: 110 },
      { key: 'sourceLine', name: 'Apex Line', width: 90 },
      {
        key: 'level',
        name: 'Level',
        width: 90,
        renderCell: ({ row }) => <Badge type={levelBadgeType(row.level)}>{row.level}</Badge>,
      },
      {
        key: 'message',
        name: 'Message',
        width: 700,
        renderCell: ({ row }) => (
          <span
            className="slds-truncate"
            title={row.message}
            css={css`
              display: block;
              font-family: var(--slds-g-font-family-monospace, monospace);
            `}
          >
            {row.message}
          </span>
        ),
      },
      {
        key: 'lineNumber',
        name: 'Log',
        width: 50,
        sortable: false,
        renderCell: ({ row }) => <JumpToLineButton lineNumber={row.lineNumber} onJumpToLine={onJumpToLine} />,
      },
    ],
    [onJumpToLine],
  );

  if (!userDebugEntries.length) {
    return (
      <TabEmptyState title="No System.debug() statements in this log">USER_DEBUG lines require Apex Code DEBUG or higher.</TabEmptyState>
    );
  }

  return (
    <TabLayout
      toolbar={
        <>
          <div
            css={css`
              flex: 1 1 14rem;
              max-width: 28rem;
            `}
          >
            <SearchInput id={`${id}-search`} placeholder="Search debug messages" value={search} onChange={setSearch} />
          </div>
          {levelItems.length > 2 && (
            <Picklist
              label="Level"
              hideLabel
              items={levelItems}
              selectedItemIds={[level]}
              allowDeselection={false}
              onChange={([item]) => setLevel(item?.id ?? ALL_LEVELS)}
            />
          )}
          <span className="slds-text-color_weak">
            {rows.length.toLocaleString()} of {userDebugEntries.length.toLocaleString()}
          </span>
        </>
      }
    >
      <GridContainer>
        <DataTable
          aria-label="User debug statements"
          columns={columns}
          data={rows}
          getRowKey={getRowKey}
          defaultColumnOptions={{ sortable: true, resizable: true }}
        />
      </GridContainer>
    </TabLayout>
  );
}

export default ApexLogUserDebugTab;
