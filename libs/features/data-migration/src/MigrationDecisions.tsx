import type { LedgerRecord, RecordDecision, RecordState } from '@jetstream/data-migration-engine';
import { looksLikeId } from '@jetstream/data-migration-engine';
import { query } from '@jetstream/shared/data';
import type { ListItem } from '@jetstream/types';
import { ComboboxWithItems, Grid } from '@jetstream/ui';
import { useEffect, useMemo, useState } from 'react';
import { ExpandablePanel } from './ExpandablePanel';
import { MigrationGrid, type MigrationGridColumn, type MigrationGridRow } from './MigrationGrid';
import type { MigrationRunHandle } from './useMigrationRun';

const MAX_DECISION_ROWS = 5000;
const MAX_CANDIDATES_LISTED = 200;
/** States only the user can settle: several possible matches, or a record that may or may not have been created */
export const DECISION_STATES: RecordState[] = ['needsDecision', 'unknown'];

const DECISION_COLUMNS: MigrationGridColumn[] = [
  { key: 'sobject', label: 'Object', width: 160 },
  { key: 'name', label: 'Record', width: 260 },
  { key: 'reason', label: 'Why', width: 280 },
  { key: 'matchedBy', label: 'Matched on', width: 180 },
  { key: 'count', label: 'Possible matches', width: 150 },
  { key: 'candidates', label: 'Ids of the possible matches in the target', width: 520 },
  { key: 'sourceId', label: 'Source Id', width: 180, recordIn: 'source' },
];

interface MigrationDecisionsProps {
  migration: MigrationRunHandle;
  canWrite: boolean;
  writeDeniedReason?: string;
  /** Called after a decision is saved, with how many records it covered */
  onDecided?: (decision: RecordDecision, count: number) => void;
}

/**
 * The records the engine will not decide on its own: more than one record in the target could be the match, or the
 * response to a request was lost and it could not be worked out whether the record was created. The user selects
 * rows and says what happens to them. Nothing is written here, the decision is used by the next run.
 */
export const MigrationDecisions = ({ migration, canWrite, writeDeniedReason, onDecided }: MigrationDecisionsProps) => {
  const { db, revision, busy, runStage, targetOrg, controller } = migration;
  const [rows, setRows] = useState<LedgerRecord[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [chosenTargetId, setChosenTargetId] = useState<string | null>(null);
  const [candidateItems, setCandidateItems] = useState<ListItem[]>([]);

  useEffect(() => {
    let cancelled = false;
    db?.getRecordPage({ states: DECISION_STATES }, 0, MAX_DECISION_ROWS).then((loaded) => !cancelled && setRows(loaded));
    return () => {
      cancelled = true;
    };
  }, [db, revision]);

  const gridRows = useMemo(
    (): MigrationGridRow[] =>
      rows.map((row) => ({
        _key: row.sourceId,
        sobject: row.sobject,
        name: row.name,
        reason:
          row.state === 'unknown'
            ? row.candidateTargetIds?.length
              ? 'The response was lost. It may have been created as the possible match.'
              : 'The response was lost. It may or may not have been created. Check the target org.'
            : 'More than one record could be the match',
        matchedBy: row.matchedBy ?? '',
        count: String(row.candidateTargetIds?.length ?? 0),
        candidates: (row.candidateTargetIds ?? []).join(', '),
        sourceId: row.sourceId,
      })),
    [rows],
  );

  // Each selected record can be pointed at its one possible match, as long as no two of them would share it
  const suggestedTargets = rows
    .filter(({ sourceId }) => selectedKeys.has(sourceId))
    .map(({ candidateTargetIds = [] }) => candidateTargetIds);
  const canAcceptSuggested =
    suggestedTargets.length > 0 &&
    suggestedTargets.every((candidates) => candidates.length === 1) &&
    new Set(suggestedTargets.flat()).size === suggestedTargets.length;

  // Updating a specific record only makes sense for one record at a time: two source records cannot both become it
  const singleRow = selectedKeys.size === 1 ? rows.find(({ sourceId }) => selectedKeys.has(sourceId)) : undefined;

  useEffect(() => {
    setChosenTargetId(null);
    const candidateIds = (singleRow?.candidateTargetIds ?? []).slice(0, MAX_CANDIDATES_LISTED);
    setCandidateItems(candidateIds.map((id) => ({ id, value: id, label: id })));
    if (!singleRow || !candidateIds.length || !targetOrg) {
      return;
    }
    // The Ids alone say little, so each possible match is shown with its name and when it was last changed
    let cancelled = false;
    const nameField = controller?.plan.objects[singleRow.sobject]?.nameField;
    const fields = ['Id', ...(nameField ? [nameField] : []), 'LastModifiedDate'].join(', ');
    query(targetOrg, `SELECT ${fields} FROM ${singleRow.sobject} WHERE Id IN (${candidateIds.map((id) => `'${id}'`).join(',')})`)
      .then(({ queryResults }) => {
        if (cancelled) {
          return;
        }
        const byId = new Map(queryResults.records.map((record) => [record.Id as string, record]));
        setCandidateItems(
          candidateIds.map((id) => {
            const record = byId.get(id);
            const name = record && nameField ? String(record[nameField] ?? '') : '';
            const modified = record?.LastModifiedDate ? new Date(record.LastModifiedDate as string).toLocaleString() : '';
            return {
              id,
              value: id,
              label: name ? `${name} (${id})` : id,
              secondaryLabel: modified ? `Last changed ${modified}` : undefined,
            };
          }),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [singleRow, targetOrg, controller]);

  if (!rows.length) {
    return null;
  }

  async function decide(decision: RecordDecision) {
    const sourceIds = Array.from(selectedKeys);
    const saved = await runStage('Saving your decision', (activeController) => activeController.decide(sourceIds, decision));
    if (saved) {
      setSelectedKeys(new Set());
      onDecided?.(decision, sourceIds.length);
    }
  }

  async function acceptSuggested() {
    const sourceIds = Array.from(selectedKeys);
    const [{ candidateTargetIds: [targetId] = [] }] = rows.filter(({ sourceId }) => selectedKeys.has(sourceId));
    const saved = await runStage('Saving your decision', (activeController) => activeController.acceptSuggestedTargets(sourceIds));
    if (saved) {
      setSelectedKeys(new Set());
      onDecided?.({ kind: 'target', targetId }, sourceIds.length);
    }
  }

  const disabled = !!busy || !canWrite || !selectedKeys.size;
  const deniedTitle = canWrite ? undefined : writeDeniedReason;
  return (
    <ExpandablePanel
      testId="migration-decisions"
      title={`Records that need your decision (${rows.length.toLocaleString()})`}
      description="Each of these matches more than one record in the target org, or was sent without an answer coming back, so it may already exist there. Select rows and choose what happens to them."
    >
      {(expanded) => (
        <>
          <Grid gutters wrap verticalAlign="end" className="slds-m-bottom_x-small">
            <div className="slds-col slds-grow-none">
              <span className="slds-form-element__label">
                {selectedKeys.size ? `${selectedKeys.size.toLocaleString()} selected` : 'Select rows below'}
              </span>
              <div>
                <button
                  className="slds-button slds-button_neutral"
                  disabled={disabled}
                  title={deniedTitle}
                  onClick={() => decide({ kind: 'create' })}
                >
                  Create as new records
                </button>
                <button
                  className="slds-button slds-button_neutral"
                  disabled={disabled}
                  title={deniedTitle}
                  onClick={() => decide({ kind: 'skip' })}
                >
                  Do not migrate
                </button>
                <button
                  className="slds-button slds-button_neutral"
                  disabled={disabled || !canAcceptSuggested}
                  title={
                    deniedTitle ??
                    'For records with exactly one possible match: treat that record as the one this record became. It is updated where values differ and is not deleted by undo.'
                  }
                  onClick={acceptSuggested}
                >
                  Use the possible match
                </button>
              </div>
            </div>
            <div className="slds-col slds-grow" style={{ maxWidth: '32rem' }}>
              <ComboboxWithItems
                comboboxProps={{
                  label: 'Update an existing record',
                  placeholder: singleRow ? 'Select the record to update, or paste its Id' : 'Select a single row first',
                  itemLength: 7,
                  usePortal: true,
                  disabled: disabled || !singleRow,
                }}
                items={
                  chosenTargetId && !candidateItems.some(({ id }) => id === chosenTargetId)
                    ? [...candidateItems, { id: chosenTargetId, value: chosenTargetId, label: chosenTargetId }]
                    : candidateItems
                }
                selectedItemId={chosenTargetId}
                createItem={{
                  getLabel: (text) => `Use the record with Id ${text}`,
                  onCreate: setChosenTargetId,
                  canCreate: looksLikeId,
                }}
                onSelected={(item) => setChosenTargetId(item?.id ?? null)}
              />
            </div>
            <div className="slds-col slds-grow-none">
              <button
                className="slds-button slds-button_neutral"
                disabled={disabled || !singleRow || !chosenTargetId}
                title={deniedTitle}
                onClick={() => chosenTargetId && decide({ kind: 'target', targetId: chosenTargetId })}
              >
                Update that record
              </button>
            </div>
          </Grid>
          <MigrationGrid
            columns={DECISION_COLUMNS}
            sourceOrg={migration.sourceOrg}
            targetOrg={targetOrg}
            rows={gridRows}
            height={expanded ? '65vh' : 'max(22rem, 45vh)'}
            selectedKeys={selectedKeys}
            onSelectedKeysChange={setSelectedKeys}
          />
        </>
      )}
    </ExpandablePanel>
  );
};
