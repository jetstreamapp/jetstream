import type { LedgerRecord, MigrationController, RecordDecision, RecordState } from '@jetstream/data-migration-engine';
import { useEffect, useMemo, useState } from 'react';
import { ExpandablePanel } from './ExpandablePanel';
import { canCreateRecord, getDecisionReason } from './migration-decision-utils';
import { sumCounts } from './migration-ui-utils';
import { MigrationGrid, type MigrationGridColumn, type MigrationGridRow } from './MigrationGrid';
import { MigrationMatchModal, type MatchKind } from './MigrationMatchModal';
import { ROWS_PER_LOAD, ShowMoreRows } from './ShowMoreRows';
import type { MigrationRunHandle } from './useMigrationRun';

/** States only the user can settle: several possible matches, or a record that may or may not have been created */
export const DECISION_STATES: RecordState[] = ['needsDecision', 'unknown'];
/** What keeps an undo from finishing. The other records waiting for a decision were never written. */
export const UNDO_DECISION_STATES: RecordState[] = ['undoFailed', 'unknown'];

const DECISION_COLUMNS: MigrationGridColumn[] = [
  { key: 'object', label: 'Object', width: 160 },
  { key: 'name', label: 'Record', width: 260 },
  { key: 'reason', label: 'Reason', width: 480 },
  { key: 'matchedBy', label: 'Matched on', width: 180 },
  { key: 'candidates', label: 'Possible match Ids', width: 420 },
  { key: 'sourceId', label: 'Source Id', width: 180, recordIn: 'source' },
];

interface MigrationDecisionsProps {
  migration: MigrationRunHandle;
  /** Whether the user may settle these records */
  canWrite: boolean;
  writeDeniedReason?: string;
  /** Called after a decision is saved, with how many records it covered */
  onDecided?: (kind: RecordDecision['kind'] | 'confirm', count: number) => void;
}

/**
 * The records the engine will not decide on its own: several records in the target could be the match, two records
 * would become the same one, or a request got no response. Nothing is written here, the next run uses the decision.
 */
export const MigrationDecisions = ({ migration, canWrite, writeDeniedReason, onDecided }: MigrationDecisionsProps) => {
  const { db, revision, records, run, busy, runStage, targetOrg, sourceOrg, controller } = migration;
  const [rows, setRows] = useState<LedgerRecord[]>([]);
  const [rowLimit, setRowLimit] = useState(ROWS_PER_LOAD);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [matching, setMatching] = useState(false);

  const isUndo = run?.phase === 'undoing' || run?.phase === 'undone';
  const states = isUndo ? UNDO_DECISION_STATES : DECISION_STATES;

  useEffect(() => {
    let cancelled = false;
    db?.getRecordPage({ states }, 0, rowLimit)
      .then((loaded) => !cancelled && setRows(loaded))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [db, revision, rowLimit, states]);

  const objectPlans = controller?.plan.objects;
  const gridRows = useMemo(
    (): MigrationGridRow[] =>
      rows.map((row) => ({
        _key: row.sourceId,
        object: objectPlans?.[row.sobject]?.label ?? row.sobject,
        name: row.name,
        reason: getDecisionReason(row),
        matchedBy: row.matchedBy ?? '',
        candidates: (row.candidateTargetIds ?? []).join(', '),
        sourceId: row.sourceId,
      })),
    [rows, objectPlans],
  );

  if (!rows.length || !controller) {
    return null;
  }

  const { recipe } = controller;
  const totalRows = Object.values(records).reduce((total, counts) => total + sumCounts(counts, states), 0);
  // A selected record can be settled by a new comparison in the meantime
  const selectedRows = rows.filter(({ sourceId }) => selectedKeys.has(sourceId));
  const canCreateAny = !isUndo && rows.some((row) => canCreateRecord(recipe, row));
  const canCreateSelected = selectedRows.every((row) => canCreateRecord(recipe, row));

  async function save(kind: RecordDecision['kind'] | 'confirm', stage: (activeController: MigrationController) => Promise<unknown>) {
    const saved = await runStage('Saving your decision', stage);
    if (saved) {
      setSelectedKeys(new Set());
      setMatching(false);
      onDecided?.(kind, selectedRows.length);
    }
    return saved;
  }

  const decide = (kind: 'create' | 'skip') =>
    save(kind, (activeController) =>
      activeController.decide(
        selectedRows.map(({ sourceId }) => sourceId),
        { kind },
      ),
    );

  const match = (kind: MatchKind, targetIds: string[]) =>
    save(kind, async (activeController) => {
      if (kind !== 'link' && selectedRows.length > 1) {
        // Stored as a unit, so either every record gets its match or none does
        await activeController.acceptSuggestedTargets(selectedRows.map(({ sourceId }) => sourceId));
        return;
      }
      const sourceIdsByTarget = new Map<string, string[]>();
      selectedRows.forEach(({ sourceId }, i) =>
        sourceIdsByTarget.set(targetIds[i], [...(sourceIdsByTarget.get(targetIds[i]) ?? []), sourceId]),
      );
      for (const [targetId, sourceIds] of sourceIdsByTarget) {
        await activeController.decide(sourceIds, { kind: kind === 'confirm' ? 'link' : kind, targetId });
      }
    });

  const disabled = !!busy || !canWrite || !selectedRows.length;
  const deniedTitle = canWrite ? undefined : writeDeniedReason;
  return (
    <ExpandablePanel
      testId="migration-decisions"
      title={`${isUndo ? 'Not undone' : 'Needs decision'} (${totalRows.toLocaleString()})`}
      description={
        isUndo
          ? 'Fix the cause and continue the undo, or leave the records as they are in the target org.'
          : `Select records, then choose an action.${
              rows.some(({ insertedCandidateIds }) => insertedCandidateIds?.length)
                ? ' If you match a record to the one a lost request created, Undo will delete that record.'
                : ''
            }`
      }
    >
      {(expanded) => (
        <>
          <div className="slds-m-bottom_x-small">
            {isUndo ? (
              <button className="slds-button slds-button_neutral" disabled={disabled} title={deniedTitle} onClick={() => decide('skip')}>
                Leave as is
              </button>
            ) : (
              <>
                {canCreateAny && (
                  <button
                    className="slds-button slds-button_neutral"
                    disabled={disabled || !canCreateSelected}
                    title={
                      deniedTitle ??
                      (canCreateSelected ? undefined : 'Not available: the action does not insert records, or a match was already found')
                    }
                    onClick={() => decide('create')}
                  >
                    Insert
                  </button>
                )}
                <button className="slds-button slds-button_neutral" disabled={disabled} title={deniedTitle} onClick={() => decide('skip')}>
                  Skip
                </button>
                <button
                  className="slds-button slds-button_neutral"
                  disabled={disabled}
                  title={deniedTitle}
                  onClick={() => setMatching(true)}
                >
                  Match to existing
                </button>
              </>
            )}
            <span className="slds-m-left_small slds-text-color_weak" aria-live="polite">
              {selectedRows.length.toLocaleString()} selected
            </span>
          </div>
          <ShowMoreRows shown={rows.length} total={totalRows} onShowMore={() => setRowLimit((limit) => limit + ROWS_PER_LOAD)} />
          <MigrationGrid
            columns={DECISION_COLUMNS}
            sourceOrg={sourceOrg}
            targetOrg={targetOrg}
            rows={gridRows}
            height={expanded ? '65vh' : '22rem'}
            selectedKeys={selectedKeys}
            onSelectedKeysChange={setSelectedKeys}
          />
          {matching && selectedRows.length > 0 && (
            <MigrationMatchModal migration={migration} rows={selectedRows} onClose={() => setMatching(false)} onMatch={match} />
          )}
        </>
      )}
    </ExpandablePanel>
  );
};
