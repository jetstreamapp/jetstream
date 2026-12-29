import type { LedgerRecord } from '@jetstream/data-migration-engine';
import { canConfirmInsert, looksLikeId } from '@jetstream/data-migration-engine';
import { query } from '@jetstream/shared/data';
import type { SalesforceOrgUi } from '@jetstream/types';
import { Modal, Radio, RadioGroup, ScopedNotification } from '@jetstream/ui';
import { useEffect, useState } from 'react';
import { canUpdateMatch, getSingleMatches } from './migration-decision-utils';
import { MigrationGrid, type MigrationGridColumn } from './MigrationGrid';
import type { MigrationRunHandle } from './useMigrationRun';

const PASTED_ID_FIELD = 'migration-match-id';

const PAIR_COLUMNS: MigrationGridColumn[] = [
  { key: 'name', label: 'Record', width: 280, recordIn: 'source', recordIdKey: 'sourceId' },
  { key: 'targetId', label: 'Possible match', width: 220, recordIn: 'target' },
];

interface CandidateDetails {
  name: string;
  modifiedAt: string;
}

/** An Id alone says little, so each possible match is shown with its name and when it was last changed */
async function fetchCandidates(org: SalesforceOrgUi, sobject: string, nameField: string | null | undefined, ids: string[]) {
  const fields = Array.from(new Set(['Id', ...(nameField ? [nameField] : []), 'LastModifiedDate'])).join(', ');
  const { queryResults } = await query(org, `SELECT ${fields} FROM ${sobject} WHERE Id IN (${ids.map((id) => `'${id}'`).join(',')})`);
  return new Map<string, CandidateDetails>(
    queryResults.records.map((record) => [
      record.Id as string,
      {
        name: nameField ? String(record[nameField] ?? '') : '',
        modifiedAt: record.LastModifiedDate ? new Date(record.LastModifiedDate as string).toLocaleString() : '',
      },
    ]),
  );
}

/** `confirm` says that the matches are the records a lost request created, so there is nothing left to choose */
export type MatchKind = 'target' | 'link' | 'confirm';

interface MigrationMatchModalProps {
  migration: MigrationRunHandle;
  rows: LedgerRecord[];
  onClose: () => void;
  /** Resolves to false when it was not stored, with the reason in the `error` of the migration */
  onMatch: (kind: MatchKind, targetIds: string[]) => Promise<boolean>;
}

/** Points records at an existing record: any record for one, and its only possible match for each of several */
export const MigrationMatchModal = ({ migration, rows, onClose, onMatch }: MigrationMatchModalProps) => {
  const { controller, targetOrg, sourceOrg, busy, error } = migration;
  const [candidates, setCandidates] = useState<Map<string, CandidateDetails>>(new Map());
  const [chosenId, setChosenId] = useState<string | null>(
    rows.length === 1 && rows[0].candidateTargetIds?.length === 1 ? rows[0].candidateTargetIds[0] : null,
  );
  const [pastedId, setPastedId] = useState('');
  const [hasFailed, setHasFailed] = useState(false);

  const singleRow = rows.length === 1 ? rows[0] : null;
  const sobject = singleRow?.sobject;
  const nameField = sobject ? controller?.plan.objects[sobject]?.nameField : null;
  const candidateIds = (singleRow?.candidateTargetIds ?? []).join(',');

  useEffect(() => {
    if (!targetOrg || !sobject || !candidateIds) {
      return;
    }
    let cancelled = false;
    fetchCandidates(targetOrg, sobject, nameField, candidateIds.split(','))
      .then((details) => !cancelled && setCandidates(details))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [targetOrg, sobject, nameField, candidateIds]);

  if (!controller || !targetOrg) {
    return null;
  }

  const typedId = pastedId.trim();
  const targetIds = singleRow ? [typedId || chosenId].filter((id): id is string => !!id) : (getSingleMatches(rows) ?? []);
  const isTypedIdInvalid = !!typedId && !looksLikeId(typedId);
  const isReady = targetIds.length === rows.length && !isTypedIdInvalid && !busy;
  const isShared = new Set(targetIds.map((id) => id.slice(0, 15))).size < targetIds.length;
  const canUpdateAll = rows.every((row) => canUpdateMatch(controller.recipe, row));

  const confirmCount = targetIds.length === rows.length ? rows.filter((row, i) => canConfirmInsert(row, targetIds[i])).length : 0;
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
      tagline={singleRow ? singleRow.name : `${rows.length.toLocaleString()} records`}
      size="sm"
      closeOnBackdropClick={false}
      onClose={onClose}
      footer={
        <>
          <button className="slds-button slds-button_neutral" onClick={onClose}>
            Cancel
          </button>
          {isConfirmOnly ? (
            <button
              className="slds-button slds-button_brand"
              disabled={!isReady || isShared}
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
      {singleRow ? (
        <>
          {!!singleRow.candidateTargetIds?.length && (
            <RadioGroup label="Possible matches">
              {singleRow.candidateTargetIds.map((id) => {
                const { name, modifiedAt } = candidates.get(id) ?? {};
                return (
                  <Radio
                    key={id}
                    id={`migration-match-${id}`}
                    name="migration-match"
                    value={id}
                    checked={!typedId && chosenId === id}
                    label={
                      <>
                        {name || id}{' '}
                        <span className="slds-text-color_weak">
                          {[name ? id : null, modifiedAt ? `modified ${modifiedAt}` : null].filter(Boolean).join(', ')}
                        </span>
                      </>
                    }
                    onChange={(value) => {
                      setChosenId(value);
                      setPastedId('');
                    }}
                  />
                );
              })}
            </RadioGroup>
          )}
          <div className={`slds-form-element slds-m-top_small ${isTypedIdInvalid ? 'slds-has-error' : ''}`}>
            <label className="slds-form-element__label" htmlFor={PASTED_ID_FIELD}>
              {singleRow.candidateTargetIds?.length ? 'Or enter a record Id from the target org' : 'Record Id from the target org'}
            </label>
            <input
              id={PASTED_ID_FIELD}
              className="slds-input"
              autoComplete="off"
              value={pastedId}
              aria-invalid={isTypedIdInvalid || undefined}
              aria-describedby={isTypedIdInvalid ? `${PASTED_ID_FIELD}-error` : undefined}
              onChange={(event) => setPastedId(event.target.value)}
            />
            {isTypedIdInvalid && (
              <div id={`${PASTED_ID_FIELD}-error`} className="slds-form-element__help">
                Enter a 15 or 18 character record Id.
              </div>
            )}
          </div>
        </>
      ) : targetIds.length ? (
        <MigrationGrid
          columns={PAIR_COLUMNS}
          rows={rows.map(({ sourceId, name }, i) => ({ _key: sourceId, sourceId, name, targetId: targetIds[i] }))}
          height="22rem"
          sourceOrg={sourceOrg}
          targetOrg={targetOrg}
        />
      ) : (
        <p>Some of these records have no match or several. Select one record at a time to choose its match.</p>
      )}
      {confirmCount < targetIds.length &&
        !isTypedIdInvalid &&
        rows.some(({ state, action }) => state === 'unknown' && action === 'insert') && (
          <p className="slds-m-top_small">
            {confirmCount > 0 ? 'For the others it' : 'It'} is not certain that the migration created the matching record, so Undo will not
            delete it.
          </p>
        )}
      {confirmCount > 0 && (
        <ScopedNotification theme="warning" className="slds-m-top_small">
          {rows.length === 1
            ? 'This match was created while the lost request ran. If you confirm that the migration created it, Undo will delete it.'
            : `${confirmCount.toLocaleString()} of these matches were created while a lost request ran. If you confirm that the migration created them, Undo will delete them.`}{' '}
          Skip a record if you are not sure.
        </ScopedNotification>
      )}
      {canUpdateAll && !isConfirmOnly && (
        <p className="slds-text-color_weak slds-m-top_small">Undo restores an updated record to its previous values. It is not deleted.</p>
      )}
    </Modal>
  );
};
