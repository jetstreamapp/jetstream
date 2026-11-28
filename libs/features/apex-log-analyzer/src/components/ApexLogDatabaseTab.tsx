import { css } from '@emotion/react';
import { Badge, ColumnWithFilter, DataTable, RadioButton, RadioGroup, Tooltip } from '@jetstream/ui';
import { useId, useMemo, useState } from 'react';
import type {
  AnalyzedApexLog,
  DmlExecutionRow,
  DmlGroupedRow,
  SoqlExecutionRow,
  SoqlGroupedRow,
  SoslExecutionRow,
} from '../types/apex-log-analysis.types';
import { formatDuration, formatNumber } from '../utils/apex-log-format';
import { GridContainer, JumpToLine, JumpToLineButton, NumericCell, TabEmptyState, TabLayout } from './apex-log-renderers';

type Section = 'soql' | 'dml' | 'sosl';
type Grouping = 'grouped' | 'all';

export interface ApexLogDatabaseTabProps {
  analysis: AnalyzedApexLog;
  onJumpToLine: JumpToLine;
}

const getRowKey = ({ id }: { id: string }) => id;

function QueryCell({ query }: { query: string }) {
  return (
    <code
      className="slds-truncate"
      title={query}
      css={css`
        display: block;
      `}
    >
      {query}
    </code>
  );
}

function RelativeCostCell({ relativeCost }: { relativeCost: number | null }) {
  if (relativeCost === null) {
    return null;
  }
  const isNonSelective = relativeCost > 1;
  return (
    <NumericCell className={isNonSelective ? 'slds-text-color_error' : undefined}>
      {isNonSelective ? (
        <Tooltip content="A relative cost above 1 means the query is not selective and may scan the whole table.">
          <span>{relativeCost.toFixed(2)}</span>
        </Tooltip>
      ) : (
        relativeCost.toFixed(3)
      )}
    </NumericCell>
  );
}

function jumpColumn<T extends { lineNumber: number | null }>(onJumpToLine: JumpToLine): ColumnWithFilter<T> {
  return {
    key: 'lineNumber',
    name: 'Log',
    width: 50,
    sortable: false,
    renderCell: ({ row }) => <JumpToLineButton lineNumber={row.lineNumber} onJumpToLine={onJumpToLine} />,
  };
}

export function ApexLogDatabaseTab({ analysis, onJumpToLine }: ApexLogDatabaseTabProps) {
  const id = useId();
  const { soqlExecutions, soqlGrouped, dmlExecutions, dmlGrouped, soslExecutions } = analysis;
  const [section, setSection] = useState<Section>(() => (soqlExecutions.length || !dmlExecutions.length ? 'soql' : 'dml'));
  const [grouping, setGrouping] = useState<Grouping>('grouped');

  const soqlGroupedColumns = useMemo<ColumnWithFilter<SoqlGroupedRow>[]>(
    () => [
      { key: 'query', name: 'Query', width: 480, renderCell: ({ row }) => <QueryCell query={row.query} /> },
      {
        key: 'count',
        name: 'Count',
        width: 110,
        renderCell: ({ row }) => (
          <div className="slds-grid slds-grid_align-end slds-grid_vertical-align-center w-100">
            {row.isDuplicate && (
              <Badge
                type={row.count >= 5 ? 'error' : 'warning'}
                className="slds-m-right_x-small"
                title="This query ran more than once, often a query inside a loop (N+1)"
              >
                Duplicate
              </Badge>
            )}
            <span>×{row.count}</span>
          </div>
        ),
      },
      {
        key: 'totalRows',
        name: 'Total Rows',
        width: 100,
        renderCell: ({ row }) => <NumericCell>{formatNumber(row.totalRows)}</NumericCell>,
      },
      {
        key: 'totalDurationNs',
        name: 'Total Time',
        width: 100,
        renderCell: ({ row }) => <NumericCell>{formatDuration(row.totalDurationNs)}</NumericCell>,
      },
      {
        key: 'maxDurationNs',
        name: 'Max Time',
        width: 100,
        renderCell: ({ row }) => <NumericCell>{formatDuration(row.maxDurationNs)}</NumericCell>,
      },
      {
        key: 'maxRelativeCost',
        name: 'Relative Cost',
        width: 110,
        renderCell: ({ row }) => <RelativeCostCell relativeCost={row.maxRelativeCost} />,
      },
      {
        key: 'sourceLines',
        name: 'Apex Lines',
        width: 100,
        sortable: false,
        renderCell: ({ row }) => <span title={row.callers.join('\n')}>{row.sourceLines.join(', ')}</span>,
      },
      jumpColumn(onJumpToLine),
    ],
    [onJumpToLine],
  );

  const soqlColumns = useMemo<ColumnWithFilter<SoqlExecutionRow>[]>(
    () => [
      { key: 'query', name: 'Query', width: 480, renderCell: ({ row }) => <QueryCell query={row.query} /> },
      { key: 'rows', name: 'Rows', width: 80, renderCell: ({ row }) => <NumericCell>{formatNumber(row.rows)}</NumericCell> },
      { key: 'durationNs', name: 'Time', width: 90, renderCell: ({ row }) => <NumericCell>{formatDuration(row.durationNs)}</NumericCell> },
      {
        key: 'relativeCost',
        name: 'Relative Cost',
        width: 110,
        renderCell: ({ row }) => <RelativeCostCell relativeCost={row.relativeCost} />,
      },
      { key: 'leadingOperation', name: 'Plan', width: 100 },
      { key: 'caller', name: 'Called From', width: 220 },
      { key: 'sourceLine', name: 'Apex Line', width: 90 },
      jumpColumn(onJumpToLine),
    ],
    [onJumpToLine],
  );

  const dmlGroupedColumns = useMemo<ColumnWithFilter<DmlGroupedRow>[]>(
    () => [
      { key: 'operation', name: 'Operation', width: 120 },
      { key: 'sObjectType', name: 'Object', width: 220 },
      { key: 'count', name: 'Count', width: 90, renderCell: ({ row }) => <NumericCell>{formatNumber(row.count)}</NumericCell> },
      {
        key: 'totalRows',
        name: 'Total Rows',
        width: 100,
        renderCell: ({ row }) => <NumericCell>{formatNumber(row.totalRows)}</NumericCell>,
      },
      {
        key: 'totalDurationNs',
        name: 'Total Time',
        width: 110,
        renderCell: ({ row }) => <NumericCell>{formatDuration(row.totalDurationNs)}</NumericCell>,
      },
      jumpColumn(onJumpToLine),
    ],
    [onJumpToLine],
  );

  const dmlColumns = useMemo<ColumnWithFilter<DmlExecutionRow>[]>(
    () => [
      { key: 'operation', name: 'Operation', width: 120 },
      { key: 'sObjectType', name: 'Object', width: 200 },
      { key: 'rows', name: 'Rows', width: 80, renderCell: ({ row }) => <NumericCell>{formatNumber(row.rows)}</NumericCell> },
      { key: 'durationNs', name: 'Time', width: 100, renderCell: ({ row }) => <NumericCell>{formatDuration(row.durationNs)}</NumericCell> },
      { key: 'caller', name: 'Called From', width: 240 },
      { key: 'sourceLine', name: 'Apex Line', width: 90 },
      jumpColumn(onJumpToLine),
    ],
    [onJumpToLine],
  );

  const soslColumns = useMemo<ColumnWithFilter<SoslExecutionRow>[]>(
    () => [
      { key: 'query', name: 'Search', width: 480, renderCell: ({ row }) => <QueryCell query={row.query} /> },
      { key: 'rows', name: 'Rows', width: 80, renderCell: ({ row }) => <NumericCell>{formatNumber(row.rows)}</NumericCell> },
      { key: 'durationNs', name: 'Time', width: 100, renderCell: ({ row }) => <NumericCell>{formatDuration(row.durationNs)}</NumericCell> },
      { key: 'caller', name: 'Called From', width: 240 },
      { key: 'sourceLine', name: 'Apex Line', width: 90 },
      jumpColumn(onJumpToLine),
    ],
    [onJumpToLine],
  );

  if (!soqlExecutions.length && !dmlExecutions.length && !soslExecutions.length) {
    const databaseLevel = analysis.logLevels['DB'];
    return (
      <TabEmptyState title="No database operations in this log">
        {databaseLevel === 'NONE' || !databaseLevel
          ? 'Database logging was set to NONE. Use a debug level with Database set to INFO or FINEST to see SOQL and DML.'
          : 'This transaction did not run any SOQL, SOSL or DML.'}
      </TabEmptyState>
    );
  }

  const duplicateCount = soqlGrouped.filter(({ isDuplicate }) => isDuplicate).length;

  return (
    <TabLayout
      toolbar={
        <>
          <RadioGroup isButtonGroup label="Operation type" hideLabel>
            <RadioButton
              id={`${id}-soql`}
              name={`${id}-section`}
              label={`SOQL (${soqlExecutions.length})`}
              value="soql"
              checked={section === 'soql'}
              onChange={() => setSection('soql')}
            />
            <RadioButton
              id={`${id}-dml`}
              name={`${id}-section`}
              label={`DML (${dmlExecutions.length})`}
              value="dml"
              checked={section === 'dml'}
              onChange={() => setSection('dml')}
            />
            <RadioButton
              id={`${id}-sosl`}
              name={`${id}-section`}
              label={`SOSL (${soslExecutions.length})`}
              value="sosl"
              checked={section === 'sosl'}
              onChange={() => setSection('sosl')}
            />
          </RadioGroup>
          {section !== 'sosl' && (
            <RadioGroup isButtonGroup label="Grouping" hideLabel>
              <RadioButton
                id={`${id}-grouped`}
                name={`${id}-grouping`}
                label={section === 'soql' ? 'Grouped by Query' : 'Grouped by Operation'}
                value="grouped"
                checked={grouping === 'grouped'}
                onChange={() => setGrouping('grouped')}
              />
              <RadioButton
                id={`${id}-all`}
                name={`${id}-grouping`}
                label="All Executions"
                value="all"
                checked={grouping === 'all'}
                onChange={() => setGrouping('all')}
              />
            </RadioGroup>
          )}
          {section === 'soql' && duplicateCount > 0 && (
            <Badge type="warning">
              {duplicateCount} {duplicateCount === 1 ? 'query' : 'queries'} ran more than once
            </Badge>
          )}
        </>
      }
    >
      <GridContainer>
        {section === 'soql' && grouping === 'grouped' && (
          <DataTable
            aria-label="SOQL queries grouped by query"
            columns={soqlGroupedColumns}
            data={soqlGrouped}
            getRowKey={getRowKey}
            defaultColumnOptions={{ sortable: true, resizable: true }}
          />
        )}
        {section === 'soql' && grouping === 'all' && (
          <DataTable
            aria-label="SOQL executions"
            columns={soqlColumns}
            data={soqlExecutions}
            getRowKey={getRowKey}
            defaultColumnOptions={{ sortable: true, resizable: true }}
          />
        )}
        {section === 'dml' && grouping === 'grouped' && (
          <DataTable
            aria-label="DML grouped by operation and object"
            columns={dmlGroupedColumns}
            data={dmlGrouped}
            getRowKey={getRowKey}
            defaultColumnOptions={{ sortable: true, resizable: true }}
          />
        )}
        {section === 'dml' && grouping === 'all' && (
          <DataTable
            aria-label="DML executions"
            columns={dmlColumns}
            data={dmlExecutions}
            getRowKey={getRowKey}
            defaultColumnOptions={{ sortable: true, resizable: true }}
          />
        )}
        {section === 'sosl' && (
          <DataTable
            aria-label="SOSL searches"
            columns={soslColumns}
            data={soslExecutions}
            getRowKey={getRowKey}
            defaultColumnOptions={{ sortable: true, resizable: true }}
          />
        )}
      </GridContainer>
    </TabLayout>
  );
}

export default ApexLogDatabaseTab;
