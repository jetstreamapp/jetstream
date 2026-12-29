import type { LedgerRecord, OwnDecisions, RecordDecision } from '@jetstream/data-migration-engine';
import { canChooseAgain, getLostOutcomeMessage, getPossibleMatches, mayHaveSecondRecord } from '@jetstream/data-migration-engine';
import { useState, type ReactNode } from 'react';
import { ExpandablePanel } from './ExpandablePanel';
import { getOrgLabel, RECORD_STATE_LABELS } from './migration-ui-utils';
import { MigrationGrid, type MigrationGridColumn } from './MigrationGrid';
import type { MigrationRunHandle } from './useMigrationRun';

export const SKIPPED_OUTCOMES_SECTION_ID = 'migration-skipped-outcomes';

const DECISION_LABELS: Record<RecordDecision['kind'], string> = {
  target: 'Update',
  link: 'Link only',
  create: 'Insert',
  skip: 'Skip',
};

const RECORD_COLUMNS: MigrationGridColumn[] = [
  { key: 'object', label: 'Object', width: 160 },
  { key: 'name', label: 'Record', width: 260 },
];
const SOURCE_COLUMN: MigrationGridColumn = { key: 'sourceId', label: 'Source Id', width: 180, recordIn: 'source' };
const DECIDED_COLUMNS: MigrationGridColumn[] = [
  ...RECORD_COLUMNS,
  { key: 'choice', label: 'Your choice', width: 140 },
  { key: 'targetId', label: 'Target Id', width: 180, recordIn: 'target' },
  { key: 'status', label: 'Status', width: 140 },
  SOURCE_COLUMN,
];
const SKIPPED_OUTCOME_COLUMNS: MigrationGridColumn[] = [
  ...RECORD_COLUMNS,
  { key: 'reason', label: 'Reason', width: 480 },
  { key: 'choice', label: 'Your choice', width: 140 },
  { key: 'status', label: 'Status', width: 140 },
  { key: 'candidates', label: 'Possible match Ids', width: 420 },
  SOURCE_COLUMN,
];

interface SectionProps {
  migration: MigrationRunHandle;
  canWrite: boolean;
  writeDeniedReason?: string;
  /** Called once the records are back at their question, with how many there are */
  onChooseAgain: (count: number) => void;
}

interface DecidedPanelProps extends SectionProps {
  testId: string;
  title: string;
  description: ReactNode;
  columns: MigrationGridColumn[];
  decided: OwnDecisions['open'];
}

const DecidedPanel = ({
  migration,
  canWrite,
  writeDeniedReason,
  onChooseAgain,
  testId,
  title,
  description,
  columns,
  decided: { count, rows },
}: DecidedPanelProps) => {
  const { controller, busy, run, runStage, sourceOrg, targetOrg } = migration;
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const isUndo = run?.phase === 'undoing' || run?.phase === 'undone';
  const selectedRows = rows.filter(({ sourceId }) => selectedKeys.has(sourceId));
  const canChooseSelected = selectedRows.every((row) => canChooseAgain(row, isUndo));
  const toGridRow = (row: LedgerRecord) => ({
    _key: row.sourceId,
    object: controller?.plan.objects[row.sobject]?.label ?? row.sobject,
    name: row.name,
    choice: row.decision ? DECISION_LABELS[row.decision.kind] : '',
    targetId: row.decision && 'targetId' in row.decision ? row.decision.targetId : '',
    status: RECORD_STATE_LABELS[row.state],
    reason: getLostOutcomeMessage(row),
    candidates: getPossibleMatches(row).join(', '),
    sourceId: row.sourceId,
  });

  async function chooseAgain() {
    let chosen = 0;
    const saved = await runStage('Saving your decision', async (activeController) => {
      chosen = await activeController.chooseAgain(selectedRows.map(({ sourceId }) => sourceId));
    });
    if (saved) {
      setSelectedKeys(new Set());
      onChooseAgain(chosen);
    }
  }

  return (
    <ExpandablePanel testId={testId} title={`${title} (${count.toLocaleString()})`} description={description}>
      {(expanded) => (
        <>
          <div className="slds-m-bottom_x-small">
            <button
              className="slds-button slds-button_neutral"
              disabled={!!busy || !canWrite || !selectedRows.length || !canChooseSelected}
              title={
                !canWrite
                  ? writeDeniedReason
                  : canChooseSelected
                    ? undefined
                    : selectedRows.some((row) => mayHaveSecondRecord(row, isUndo))
                      ? 'It was written, so it cannot be matched again. The first request may have created a second record: delete that in the target org yourself.'
                      : isUndo
                        ? 'Only for records with a possible match that a lost request created'
                        : 'Only for records you decided about that were not written since'
              }
              onClick={() => chooseAgain()}
            >
              Choose again
            </button>
            <span className="slds-m-left_small slds-text-color_weak" aria-live="polite">
              {selectedRows.length.toLocaleString()} selected
            </span>
          </div>
          {rows.length < count && (
            <p className="slds-m-vertical_xx-small">
              Showing the first {rows.length.toLocaleString()} of {count.toLocaleString()}. Download results has all of them.
            </p>
          )}
          <MigrationGrid
            columns={columns}
            sourceOrg={sourceOrg}
            targetOrg={targetOrg}
            rows={rows.map(toGridRow)}
            height={expanded ? '65vh' : '15rem'}
            wrapText
            selectedKeys={selectedKeys}
            onSelectedKeysChange={setSelectedKeys}
          />
        </>
      )}
    </ExpandablePanel>
  );
};

/** What the user decided in this migration and can still take back, and the records that may exist because a response was lost */
export const MigrationOwnDecisions = ({ decisions, ...props }: SectionProps & { decisions: OwnDecisions | null }) => {
  const { controller, targetOrg, run } = props.migration;
  if (!decisions || !controller || !targetOrg) {
    return null;
  }
  const { lost, open } = decisions;
  const isUndo = run?.phase === 'undoing' || run?.phase === 'undone';
  const targetLabel = getOrgLabel(targetOrg);
  const lostDescription = [
    isUndo ? '' : 'Undo does not delete a record you did not match.',
    `Check the records in ${targetLabel}.`,
    lost.rows.some((row) => canChooseAgain(row, isUndo)) ? 'To match one to the record it became, choose again.' : '',
    lost.rows.some((row) => mayHaveSecondRecord(row, isUndo))
      ? `For a record that was written since, the first request may have created a second one. Delete that in ${targetLabel} yourself. Possible match Ids lists it when it is known.`
      : '',
  ];
  return (
    <>
      <div id={SKIPPED_OUTCOMES_SECTION_ID} tabIndex={-1}>
        {lost.count > 0 && (
          <DecidedPanel
            {...props}
            testId="migration-skipped-outcomes"
            title="May exist"
            description={lostDescription.filter(Boolean).join(' ')}
            columns={SKIPPED_OUTCOME_COLUMNS}
            decided={lost}
          />
        )}
      </div>
      {open.count > 0 && (
        <DecidedPanel
          {...props}
          testId="migration-decided"
          title="Your decisions"
          description={`${open.count.toLocaleString()} ${open.count === 1 ? 'record' : 'records'} you decided about. Nothing was written for ${open.count === 1 ? 'it' : 'them'} yet, so you can still choose again.`}
          columns={DECIDED_COLUMNS}
          decided={open}
        />
      )}
    </>
  );
};
