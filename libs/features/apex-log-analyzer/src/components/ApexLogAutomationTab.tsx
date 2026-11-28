import { Badge, ColumnWithFilter, DataTable, RadioButton, RadioGroup } from '@jetstream/ui';
import { useId, useMemo, useState } from 'react';
import type { AnalyzedApexLog, AutomationEventRow, AutomationType } from '../types/apex-log-analysis.types';
import { formatDuration } from '../utils/apex-log-format';
import { GridContainer, JumpToLine, JumpToLineButton, NumericCell, TabEmptyState, TabLayout } from './apex-log-renderers';

type AutomationFilter = 'all' | 'flows' | 'triggers' | 'validation' | 'workflow';

const FILTER_TYPES: Record<Exclude<AutomationFilter, 'all'>, AutomationType[]> = {
  flows: ['Flow', 'Process Builder'],
  triggers: ['Trigger'],
  validation: ['Validation Rule'],
  workflow: ['Workflow Rule'],
};

const FILTER_LABELS: Record<AutomationFilter, string> = {
  all: 'All',
  flows: 'Flows',
  triggers: 'Triggers',
  validation: 'Validation Rules',
  workflow: 'Workflow',
};

export interface ApexLogAutomationTabProps {
  analysis: AnalyzedApexLog;
  onJumpToLine: JumpToLine;
}

const getRowKey = ({ id }: AutomationEventRow) => id;

function OutcomeCell({ row }: { row: AutomationEventRow }) {
  return (
    <div className="slds-grid slds-grid_vertical-align-center w-100" title={row.details ?? undefined}>
      {row.outcome && (
        <Badge type={row.outcome === 'PASS' ? 'success' : 'error'} className="slds-m-right_x-small">
          {row.outcome}
        </Badge>
      )}
      <span className="slds-truncate">{row.details}</span>
    </div>
  );
}

export function ApexLogAutomationTab({ analysis, onJumpToLine }: ApexLogAutomationTabProps) {
  const id = useId();
  const [filter, setFilter] = useState<AutomationFilter>('all');
  const { automationEvents } = analysis;

  const counts = useMemo(() => {
    return (Object.keys(FILTER_TYPES) as Exclude<AutomationFilter, 'all'>[]).reduce(
      (output: Record<AutomationFilter, number>, key) => {
        output[key] = automationEvents.filter(({ type }) => FILTER_TYPES[key].includes(type)).length;
        return output;
      },
      { all: automationEvents.length, flows: 0, triggers: 0, validation: 0, workflow: 0 },
    );
  }, [automationEvents]);

  const rows = useMemo(
    () => (filter === 'all' ? automationEvents : automationEvents.filter(({ type }) => FILTER_TYPES[filter].includes(type))),
    [automationEvents, filter],
  );

  const columns = useMemo<ColumnWithFilter<AutomationEventRow>[]>(
    () => [
      { key: 'sequence', name: '#', width: 60, renderCell: ({ row }) => <NumericCell>{row.sequence}</NumericCell> },
      { key: 'type', name: 'Type', width: 130 },
      { key: 'name', name: 'Name', width: 300 },
      { key: 'sObjectType', name: 'Object', width: 140 },
      { key: 'outcome', name: 'Outcome / Details', width: 320, renderCell: ({ row }) => <OutcomeCell row={row} /> },
      {
        key: 'durationNs',
        name: 'Duration',
        width: 100,
        renderCell: ({ row }) => <NumericCell>{row.type === 'Validation Rule' ? '' : formatDuration(row.durationNs)}</NumericCell>,
      },
      { key: 'soqlCount', name: 'SOQL', width: 70, renderCell: ({ row }) => <NumericCell>{row.soqlCount || ''}</NumericCell> },
      { key: 'dmlCount', name: 'DML', width: 70, renderCell: ({ row }) => <NumericCell>{row.dmlCount || ''}</NumericCell> },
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

  if (!automationEvents.length) {
    const workflowLevel = analysis.logLevels['WORKFLOW'];
    return (
      <TabEmptyState title="No automation in this log">
        {!workflowLevel || workflowLevel === 'NONE'
          ? 'Workflow logging was set to NONE. Use a debug level with Workflow set to FINE and Validation set to INFO to see flows, triggers and validation rules.'
          : 'No triggers, flows, validation rules or workflow rules ran in this transaction.'}
      </TabEmptyState>
    );
  }

  return (
    <TabLayout
      toolbar={
        <RadioGroup isButtonGroup label="Automation type" hideLabel>
          {(Object.keys(FILTER_LABELS) as AutomationFilter[]).map((key) => (
            <RadioButton
              key={key}
              id={`${id}-${key}`}
              name={`${id}-filter`}
              label={`${FILTER_LABELS[key]} (${counts[key]})`}
              value={key}
              checked={filter === key}
              disabled={key !== 'all' && counts[key] === 0}
              onChange={() => setFilter(key)}
            />
          ))}
        </RadioGroup>
      }
    >
      <GridContainer>
        <DataTable
          aria-label="Automation timeline"
          columns={columns}
          data={rows}
          getRowKey={getRowKey}
          defaultColumnOptions={{ sortable: true, resizable: true }}
        />
      </GridContainer>
    </TabLayout>
  );
}

export default ApexLogAutomationTab;
