import type { LedgerRecord, MigrationController, RecordDecision, RecordState } from '@jetstream/data-migration-engine';
import { useEffect, useMemo, useState } from 'react';
import { ExpandablePanel } from './ExpandablePanel';
import { canCreateRecord, getDecisionReason, hasOwnInsert } from './migration-decision-utils';
import { sumCounts } from './migration-ui-utils';
import { MigrationGrid, type MigrationGridColumn, type MigrationGridRow } from './MigrationGrid';
import { MigrationInsertHidden } from './MigrationInsertHidden';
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
      .then((loaded) => controller?.getShownRecords(loaded) ?? [])
      .then((shown) => !cancelled && setRows(shown))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [db, controller, revision, rowLimit, states]);

  const objectPlans = controller?.plan.objects;
  const gridRows = useMemo(
    (): MigrationGridRow[] =>
      rows.map((row) => ({
        _key: row.sourceId,
        object: objectPlans?.[row.sobject]?.label ?? row.sobject,
        name: row.name,
        reason: getDecisionReason(row, isUndo),
        matchedBy: row.matchedBy ?? '',
        candidates: (row.candidateTargetIds ?? []).join(', '),
        sourceId: row.sourceId,
      })),
    [rows, objectPlans, isUndo],
  );

  if (!rows.length || !controller) {
    return null;
  }

  const { recipe } = controller;
  const totalRows = Object.values(records).reduce((total, counts) => total + sumCounts(counts, states), 0);
  // A selected record can be settled by a new comparison in the meantime
  const selectedRows = rows.filter(({ sourceId }) => selectedKeys.has(sourceId));
  const canCreateAny = !isUndo && rows.some((row) => canCreateRecord(recipe, row));
  const canConfirmAny = isUndo && rows.some(hasOwnInsert);
  const canConfirmSelected = selectedRows.every(hasOwnInsert);
  const canCreateSelected = selectedRows.every((row) => canCreateRecord(recipe, row));

  // What the user sees and chooses from
  const expectedCandidates = Object.fromEntries(
    selectedRows.map(({ sourceId, candidateTargetIds = [] }) => [sourceId, candidateTargetIds]),
  );

  /** `stage` resolves to how many records it settled */
  async function save(kind: RecordDecision['kind'] | 'confirm', stage: (activeController: MigrationController) => Promise<number>) {
    let count = 0;
    const saved = await runStage('Saving your decision', async (activeController) => {
      count = await stage(activeController);
    });
    if (saved) {
      setSelectedKeys(new Set());
      setMatching(false);
      onDecided?.(kind, count);
    }
    return saved;
  }

  const decide = (kind: 'create' | 'skip') =>
    save(kind, async (activeController) => {
      const sourceIds = selectedRows.map(({ sourceId }) => sourceId);
      await activeController.decide(sourceIds, { kind }, { expectedCandidates });
      return sourceIds.length;
    });

  const match = (kind: MatchKind, targetIds: string[]) =>
    save(kind, async (activeController) => {
      if (selectedRows.length === 1) {
        const [{ sourceId }] = selectedRows;
        const [targetId] = targetIds;
        await activeController.decide([sourceId], { kind: kind === 'confirm' ? 'link' : kind, targetId }, { expectedCandidates });
        return 1;
      }
      if (kind !== 'link') {
        // Stored as a unit, so either every record gets its match or none does
        return activeController.acceptSuggestedTargets(
          selectedRows.map(({ sourceId }) => sourceId),
          { expectedCandidates },
        );
      }
      await activeController.linkRecords(
        selectedRows.map(({ sourceId }, i) => ({ sourceId, targetId: targetIds[i] })),
        { expectedCandidates },
      );
      return selectedRows.length;
    });

  const disabled = !!busy || !canWrite || !selectedRows.length;
  const deniedTitle = canWrite ? undefined : writeDeniedReason;
  return (
    <ExpandablePanel
      testId="migration-decisions"
      title={`${isUndo ? 'Not undone' : 'Needs decision'} (${totalRows.toLocaleString()})`}
      description={
        isUndo
          ? `Fix the cause and continue the undo, or leave the records as they are in the target org.${
              canConfirmAny ? ' If you match a record to the one a lost request created, Undo will delete that record.' : ''
            }`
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
              <>
                <button className="slds-button slds-button_neutral" disabled={disabled} title={deniedTitle} onClick={() => decide('skip')}>
                  Leave as is
                </button>
                {canConfirmAny && (
                  <button
                    className="slds-button slds-button_neutral"
                    disabled={disabled || !canConfirmSelected}
                    title={
                      deniedTitle ?? (canConfirmSelected ? undefined : 'Only for records with a possible match that a lost request created')
                    }
                    onClick={() => setMatching(true)}
                  >
                    Match to existing
                  </button>
                )}
              </>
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
                <MigrationInsertHidden
                  migration={migration}
                  canWrite={canWrite}
                  writeDeniedReason={writeDeniedReason}
                  onDecided={(count) => {
                    setSelectedKeys(new Set());
                    onDecided?.('create', count);
                  }}
                />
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
            wrapText
            selectedKeys={selectedKeys}
            onSelectedKeysChange={setSelectedKeys}
          />
          {matching && selectedRows.length > 0 && (
            <MigrationMatchModal
              migration={migration}
              rows={selectedRows}
              isUndo={isUndo}
              onClose={() => setMatching(false)}
              onMatch={match}
            />
          )}
        </>
      )}
    </ExpandablePanel>
  );
};
