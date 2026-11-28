import { css } from '@emotion/react';
import { Checkbox, ColumnWithFilter, DataTable, RadioButton, RadioGroup, SearchInput, TreeExpander } from '@jetstream/ui';
import { useCallback, useId, useMemo, useState } from 'react';
import type { AggregatedMethodRow, AnalyzedApexLog, CallTreeNode } from '../types/apex-log-analysis.types';
import { formatDuration, formatNumber, formatPercent } from '../utils/apex-log-format';
import {
  CategoryPill,
  DurationWithBar,
  GridContainer,
  JumpToLine,
  JumpToLineButton,
  NumericCell,
  TabEmptyState,
  TabLayout,
} from './apex-log-renderers';

type ViewMode = 'tree' | 'aggregated';
type ExpandedState = true | Record<string, boolean>;

const ONE_MS_NS = 1_000_000;
const DEFAULT_EXPANDED_DEPTH = 3;

export interface ApexLogCallTreeTabProps {
  analysis: AnalyzedApexLog;
  onJumpToLine: JumpToLine;
}

interface TreeFilters {
  search: string;
  hideTrivial: boolean;
  databaseOnly: boolean;
}

/** Keeps a node when it matches, or when any descendant matches (so the path to a match stays visible) */
function filterTree(nodes: CallTreeNode[], filters: TreeFilters): CallTreeNode[] {
  const search = filters.search.trim().toLowerCase();
  const output: CallTreeNode[] = [];
  for (const node of nodes) {
    if (filters.hideTrivial && node.totalNs < ONE_MS_NS && node.exceptionCount === 0) {
      continue;
    }
    if (filters.databaseOnly && node.soqlCount + node.dmlCount === 0) {
      continue;
    }
    const children = node.children ? filterTree(node.children, filters) : undefined;
    const isMatch = !search || node.label.toLowerCase().includes(search) || node.eventType.toLowerCase().includes(search);
    if (isMatch || children?.length) {
      output.push({ ...node, children: children?.length ? children : undefined });
    }
  }
  return output;
}

function getDefaultExpanded(nodes: CallTreeNode[], depth = 0, output: Record<string, boolean> = {}): Record<string, boolean> {
  if (depth >= DEFAULT_EXPANDED_DEPTH) {
    return output;
  }
  for (const node of nodes) {
    if (node.children?.length) {
      output[node.id] = true;
      getDefaultExpanded(node.children, depth + 1, output);
    }
  }
  return output;
}

const getRowKey = ({ id }: { id: string }) => id;
const getSubRows = (row: CallTreeNode) => row.children;

export function ApexLogCallTreeTab({ analysis, onJumpToLine }: ApexLogCallTreeTabProps) {
  const id = useId();
  const [viewMode, setViewMode] = useState<ViewMode>('tree');
  const [search, setSearch] = useState('');
  const [hideTrivial, setHideTrivial] = useState(false);
  const [databaseOnly, setDatabaseOnly] = useState(false);
  const [expanded, setExpanded] = useState<ExpandedState>(() => getDefaultExpanded(analysis.callTree));

  const totalNs = analysis.summary.totalDurationNs;
  const isFiltered = !!search.trim() || hideTrivial || databaseOnly;

  const treeRows = useMemo(
    () => (isFiltered ? filterTree(analysis.callTree, { search, hideTrivial, databaseOnly }) : analysis.callTree),
    [analysis.callTree, isFiltered, search, hideTrivial, databaseOnly],
  );

  const methodRows = useMemo(() => {
    const searchValue = search.trim().toLowerCase();
    return searchValue ? analysis.topMethods.filter(({ label }) => label.toLowerCase().includes(searchValue)) : analysis.topMethods;
  }, [analysis.topMethods, search]);

  // Searching should reveal every match, so everything is expanded while a filter is active
  const effectiveExpanded = isFiltered ? true : expanded;

  const handleExpandedChange = useCallback((value: ExpandedState) => setExpanded(value), []);

  const treeColumns = useMemo<ColumnWithFilter<CallTreeNode>[]>(
    () => [
      {
        key: 'label',
        name: 'Execution Unit / Event',
        width: 520,
        renderCell: ({ row, depth, canExpand, isExpanded, toggleExpanded }) => (
          <TreeExpander depth={depth} canExpand={canExpand} isExpanded={isExpanded} onToggle={toggleExpanded}>
            <div
              className="slds-grid slds-grid_vertical-align-center"
              css={css`
                min-width: 0;
              `}
            >
              <CategoryPill category={row.category} />
              <span className="slds-truncate" title={row.label}>
                {row.label}
              </span>
            </div>
          </TreeExpander>
        ),
      },
      {
        key: 'totalNs',
        name: 'Total Time',
        width: 180,
        renderCell: ({ row }) => <DurationWithBar ns={row.totalNs} totalNs={totalNs} />,
      },
      { key: 'selfNs', name: 'Self Time', width: 100, renderCell: ({ row }) => <NumericCell>{formatDuration(row.selfNs)}</NumericCell> },
      { key: 'soqlCount', name: 'SOQL', width: 70, renderCell: ({ row }) => <NumericCell>{row.soqlCount || ''}</NumericCell> },
      { key: 'dmlCount', name: 'DML', width: 70, renderCell: ({ row }) => <NumericCell>{row.dmlCount || ''}</NumericCell> },
      {
        key: 'rowCount',
        name: 'Rows',
        width: 80,
        renderCell: ({ row }) => <NumericCell>{row.rowCount ? formatNumber(row.rowCount) : ''}</NumericCell>,
      },
      { key: 'namespace', name: 'Namespace', width: 110 },
      {
        key: 'lineNumber',
        name: 'Log',
        width: 50,
        sortable: false,
        renderCell: ({ row }) => <JumpToLineButton lineNumber={row.lineNumber} onJumpToLine={onJumpToLine} />,
      },
    ],
    [totalNs, onJumpToLine],
  );

  const methodColumns = useMemo<ColumnWithFilter<AggregatedMethodRow>[]>(
    () => [
      {
        key: 'label',
        name: 'Method / Frame',
        width: 460,
        renderCell: ({ row }) => (
          <div
            className="slds-grid slds-grid_vertical-align-center"
            css={css`
              min-width: 0;
            `}
          >
            <CategoryPill category={row.category} />
            <span className="slds-truncate" title={row.label}>
              {row.label}
            </span>
          </div>
        ),
      },
      { key: 'calls', name: 'Calls', width: 80, renderCell: ({ row }) => <NumericCell>{formatNumber(row.calls)}</NumericCell> },
      {
        key: 'selfNs',
        name: 'Total Self Time',
        width: 180,
        renderCell: ({ row }) => <DurationWithBar ns={row.selfNs} totalNs={totalNs} />,
      },
      {
        key: 'percentOfTotal',
        name: '% of Execution',
        width: 110,
        renderCell: ({ row }) => <NumericCell>{formatPercent(row.percentOfTotal)}</NumericCell>,
      },
      { key: 'totalNs', name: 'Total Time', width: 110, renderCell: ({ row }) => <NumericCell>{formatDuration(row.totalNs)}</NumericCell> },
      {
        key: 'avgSelfNs',
        name: 'Avg Self Time',
        width: 110,
        renderCell: ({ row }) => <NumericCell>{formatDuration(row.avgSelfNs)}</NumericCell>,
      },
      { key: 'namespace', name: 'Namespace', width: 110 },
      {
        key: 'lineNumber',
        name: 'Log',
        width: 50,
        sortable: false,
        renderCell: ({ row }) => <JumpToLineButton lineNumber={row.lineNumber} onJumpToLine={onJumpToLine} />,
      },
    ],
    [totalNs, onJumpToLine],
  );

  if (!analysis.callTree.length) {
    return (
      <TabEmptyState title="No execution frames in this log">
        Set Apex Code to FINE or higher when capturing logs to see the call tree.
      </TabEmptyState>
    );
  }

  return (
    <TabLayout
      toolbar={
        <>
          <RadioGroup isButtonGroup label="View" hideLabel>
            <RadioButton
              id={`${id}-tree`}
              name={`${id}-view`}
              label="Execution Tree"
              value="tree"
              checked={viewMode === 'tree'}
              onChange={() => setViewMode('tree')}
            />
            <RadioButton
              id={`${id}-aggregated`}
              name={`${id}-view`}
              label="Top Methods"
              value="aggregated"
              checked={viewMode === 'aggregated'}
              onChange={() => setViewMode('aggregated')}
            />
          </RadioGroup>
          <div
            css={css`
              flex: 1 1 14rem;
              max-width: 24rem;
            `}
          >
            <SearchInput id={`${id}-search`} placeholder="Filter by method, class or event" value={search} onChange={setSearch} />
          </div>
          {viewMode === 'tree' && (
            <>
              <Checkbox id={`${id}-trivial`} label="Hide < 1ms" checked={hideTrivial} onChange={setHideTrivial} />
              <Checkbox id={`${id}-database`} label="SOQL/DML only" checked={databaseOnly} onChange={setDatabaseOnly} />
              <div className="slds-button-group" role="group">
                <button type="button" className="slds-button slds-button_neutral" disabled={isFiltered} onClick={() => setExpanded(true)}>
                  Expand All
                </button>
                <button type="button" className="slds-button slds-button_neutral" disabled={isFiltered} onClick={() => setExpanded({})}>
                  Collapse All
                </button>
              </div>
            </>
          )}
        </>
      }
    >
      <GridContainer>
        {viewMode === 'tree' ? (
          <DataTable
            aria-label="Execution call tree"
            columns={treeColumns}
            data={treeRows}
            getRowKey={getRowKey}
            getSubRows={getSubRows}
            expanded={effectiveExpanded}
            onExpandedChange={handleExpandedChange}
            defaultColumnOptions={{ sortable: false, resizable: true }}
          />
        ) : (
          <DataTable
            aria-label="Top methods"
            columns={methodColumns}
            data={methodRows}
            getRowKey={getRowKey}
            defaultColumnOptions={{ sortable: true, resizable: true }}
          />
        )}
      </GridContainer>
    </TabLayout>
  );
}

export default ApexLogCallTreeTab;
