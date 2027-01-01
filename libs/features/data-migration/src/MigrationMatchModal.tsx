import type { LedgerRecord } from '@jetstream/data-migration-engine';
import { canConfirmInsert, looksLikeId } from '@jetstream/data-migration-engine';
import { Modal, ScopedNotification } from '@jetstream/ui';
import { useState } from 'react';
import { canUpdateMatch, getCandidateOrigins, getDecisionReason, getSingleMatches } from './migration-decision-utils';
import { MigrationCandidateTable } from './MigrationCandidateTable';
import { MigrationGrid, type MigrationGridColumn } from './MigrationGrid';
import { useCandidateComparison } from './useCandidateComparison';
import type { MigrationRunHandle } from './useMigrationRun';

const PASTED_ID_FIELD = 'migration-match-id';

const PAIR_COLUMNS: MigrationGridColumn[] = [
  { key: 'name', label: 'Record', width: 280, recordIn: 'source', recordIdKey: 'sourceId' },
  { key: 'targetId', label: 'Possible match', width: 220, recordIn: 'target' },
  { key: 'reason', label: 'Reason', width: 480 },
];

const ORIGIN_COLUMN: MigrationGridColumn = { key: 'origin', label: 'Origin', width: 200 };

/** `confirm` says that the matches are the records a lost request created, so there is nothing left to choose */
export type MatchKind = 'target' | 'link' | 'confirm';

interface MigrationMatchModalProps {
  migration: MigrationRunHandle;
  rows: LedgerRecord[];
  /** Only the record a lost request created can be confirmed then, so that undo deletes it */
  isUndo?: boolean;
  onClose: () => void;
  /** Resolves to false when it was not stored, with the reason in the `error` of the migration */
  onMatch: (kind: MatchKind, targetIds: string[]) => Promise<boolean>;
}

/** The records with their possible matches, whatever the order of those */
const getShownKey = (rows: LedgerRecord[]) =>
  rows.map(({ sourceId, candidateTargetIds = [] }) => `${sourceId}:${[...candidateTargetIds].sort().join()}`).join('/');

/** Points records at an existing record: any record for one, and its only possible match for each of several */
export const MigrationMatchModal = ({ migration, rows, isUndo = false, onClose, onMatch }: MigrationMatchModalProps) => {
  const { controller, targetOrg, sourceOrg, busy, error } = migration;
  // The records can be read again while the dialog is open. A choice only counts for exactly what it was made from.
  const shownKey = getShownKey(rows);
  const [openedKey] = useState(shownKey);
  const [selected, setSelected] = useState<{ shownKey: string; targetId: string } | null>(() =>
    rows.length === 1 && rows[0].candidateTargetIds?.length === 1 ? { shownKey, targetId: rows[0].candidateTargetIds[0] } : null,
  );
  const [pasted, setPasted] = useState<{ sourceId: string; targetId: string } | null>(null);
  const [showAllFields, setShowAllFields] = useState(false);
  // Stays set when fewer fields are shown again, so nothing is read a third time
  const [namesAllLookups, setNamesAllLookups] = useState(false);
  const [hasFailed, setHasFailed] = useState(false);

  const singleRow = rows.length === 1 ? rows[0] : null;
  const candidateIds = singleRow?.candidateTargetIds ?? [];
  const {
    comparison,
    error: comparisonError,
    compareAgain,
  } = useCandidateComparison(controller, singleRow?.sourceId, candidateIds, namesAllLookups);
  const sourceName = singleRow && (comparison?.sourceName ?? singleRow.sourceId);
  const selectedId = selected?.shownKey === shownKey ? selected.targetId : null;
  const pastedId = pasted?.sourceId === singleRow?.sourceId ? (pasted?.targetId ?? '') : '';
  const hasChanged = shownKey !== openedKey && !selectedId;
  // One that is gone cannot be used, also when it was the only one and so selected from the start
  const chosenId = selectedId && !comparison?.missingIds.includes(selectedId) ? selectedId : null;

  if (!controller || !targetOrg) {
    return null;
  }

  const typedId = pastedId.trim();
  const targetIds = singleRow ? [typedId || chosenId].filter((id): id is string => !!id) : (getSingleMatches(rows) ?? []);
  const isTypedIdInvalid = !!typedId && !looksLikeId(typedId);
  const isReady = targetIds.length === rows.length && !isTypedIdInvalid && !busy;
  const isShared = new Set(targetIds.map((id) => id.slice(0, 15))).size < targetIds.length;
  const canUpdateAll = !isUndo && rows.every((row) => canUpdateMatch(controller.recipe, row));

  const confirmCount = targetIds.length === rows.length ? rows.filter((row, i) => canConfirmInsert(row, targetIds[i])).length : 0;
  const pairs = rows.map((row, i) => ({
    _key: row.sourceId,
    sourceId: row.sourceId,
    name: row.name,
    targetId: targetIds[i],
    origin: getCandidateOrigins(row)[targetIds[i]] ?? '',
    reason: getDecisionReason(row, isUndo),
  }));
  const [recordColumn, matchColumn, reasonColumn] = PAIR_COLUMNS;
  const pairColumns = pairs.some(({ origin }) => origin) ? [recordColumn, matchColumn, ORIGIN_COLUMN, reasonColumn] : PAIR_COLUMNS;

  const isConfirmOnly = confirmCount > 0 && confirmCount === rows.length;

  async function save(kind: MatchKind) {
    setHasFailed(false);
    if (!(await onMatch(kind, targetIds))) {
      setHasFailed(true);
    }
  }

  return (
    <Modal
      testId="migration-match-modal"
      header="Match to existing"
      tagline={sourceName ?? `${rows.length.toLocaleString()} records`}
      size={candidateIds.length || (!singleRow && targetIds.length) ? 'lg' : 'sm'}
      closeOnBackdropClick={false}
      onClose={onClose}
      footer={
        <>
          <button className="slds-button slds-button_neutral" onClick={onClose}>
            Cancel
          </button>
          {isConfirmOnly || isUndo ? (
            <button
              className="slds-button slds-button_brand"
              disabled={!isReady || isShared || !isConfirmOnly}
              title={isShared ? 'Several records have the same match, and only one can have created it' : undefined}
              onClick={() => save('confirm')}
            >
              Confirm
            </button>
          ) : (
            <button
              className={`slds-button ${canUpdateAll ? 'slds-button_neutral' : 'slds-button_brand'}`}
              disabled={!isReady}
              title="Leaves the existing record unchanged and uses it for lookups"
              onClick={() => save('link')}
            >
              Link only
            </button>
          )}
          {canUpdateAll && !isConfirmOnly && (
            <button
              className="slds-button slds-button_brand"
              disabled={!isReady || isShared}
              title={
                isShared
                  ? 'Several records have the same match, and only one can update it'
                  : 'Writes the source values to the existing record'
              }
              onClick={() => save('target')}
            >
              Update
            </button>
          )}
        </>
      }
    >
      {hasFailed && error && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {error}
        </ScopedNotification>
      )}
      {hasChanged && (
        <ScopedNotification theme="warning" className="slds-m-bottom_small">
          The records or their possible matches changed while this was open. Check them, then choose again.
        </ScopedNotification>
      )}
      {/* Above the comparison, which can be longer than the screen: what Undo does later has to be seen before confirming */}
      {confirmCount < targetIds.length &&
        !isTypedIdInvalid &&
        rows.some(({ state, action }) => state === 'unknown' && action === 'insert') && (
          <p className="slds-m-bottom_small">
            {confirmCount > 0 ? 'For the others it' : 'It'} is not certain that the migration created the matching record, so Undo will not
            delete it.
          </p>
        )}
      {confirmCount > 0 && (
        <ScopedNotification theme="warning" className="slds-m-bottom_small">
          {rows.length === 1
            ? 'This match was created while the lost request ran. If you confirm that the migration created it, Undo will delete it.'
            : `${confirmCount.toLocaleString()} of these matches were created while a lost request ran. If you confirm that the migration created them, Undo will delete them.`}{' '}
          Skip a record if you are not sure.
        </ScopedNotification>
      )}
      {singleRow ? (
        <>
          <p className="slds-m-bottom_small">{getDecisionReason(singleRow, isUndo)}</p>
          {candidateIds.length > 0 && (
            <MigrationCandidateTable
              sourceName={sourceName ?? singleRow.sourceId}
              sourceId={singleRow.sourceId}
              candidateIds={candidateIds}
              origins={getCandidateOrigins(singleRow)}
              comparison={comparison}
              error={comparisonError}
              chosenId={typedId ? null : chosenId}
              onChoose={(candidateId) => {
                setSelected({ shownKey, targetId: candidateId });
                setPasted(null);
              }}
              showAllFields={showAllFields}
              onShowAllFields={(showAll) => {
                setShowAllFields(showAll);
                setNamesAllLookups(namesAllLookups || showAll);
              }}
              onCompareAgain={compareAgain}
            />
          )}
          {!isUndo && (
            <div className={`slds-form-element slds-m-top_small ${isTypedIdInvalid ? 'slds-has-error' : ''}`}>
              <label className="slds-form-element__label" htmlFor={PASTED_ID_FIELD}>
                {candidateIds.length ? 'Or enter a record Id from the target org' : 'Record Id from the target org'}
              </label>
              <input
                id={PASTED_ID_FIELD}
                className="slds-input"
                autoComplete="off"
                value={pastedId}
                aria-invalid={isTypedIdInvalid || undefined}
                aria-describedby={isTypedIdInvalid ? `${PASTED_ID_FIELD}-error` : undefined}
                onChange={(event) => setPasted({ sourceId: singleRow.sourceId, targetId: event.target.value })}
              />
              {isTypedIdInvalid && (
                <div id={`${PASTED_ID_FIELD}-error`} className="slds-form-element__help">
                  Enter a 15 or 18 character record Id.
                </div>
              )}
            </div>
          )}
        </>
      ) : targetIds.length ? (
        <MigrationGrid columns={pairColumns} rows={pairs} height="22rem" wrapText sourceOrg={sourceOrg} targetOrg={targetOrg} />
      ) : (
        <p>Some of these records have no match or several. Select one record at a time to choose its match.</p>
      )}
      {canUpdateAll && !isConfirmOnly && (
        <p className="slds-text-color_weak slds-m-top_small">Undo restores an updated record to its previous values. It is not deleted.</p>
      )}
    </Modal>
  );
};
