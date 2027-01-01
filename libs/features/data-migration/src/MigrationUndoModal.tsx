import { getUndoCounts, type UndoPlan } from '@jetstream/data-migration-engine';
import { Checkbox, Modal, ScopedNotification } from '@jetstream/ui';
import { useState } from 'react';
import { describeSkippedOutcomes } from './migration-decision-utils';

const MAX_NAMES = 10;
const API_REQUESTS_WORTH_MENTIONING = 100;

interface MigrationUndoModalProps {
  plan: UndoPlan;
  targetLabel: string;
  /** An undo that was started, which can still have to be closed when nothing is left to change */
  isUndoing: boolean;
  canWrite: boolean;
  writeDeniedReason?: string;
  canDelete: boolean;
  deleteDeniedReason?: string;
  onCancel: () => void;
  onConfirm: (overwriteChanges: boolean) => void;
}

/** Says exactly what undo is about to do, and needs the permission for each part of it */
export const MigrationUndoModal = ({
  plan,
  targetLabel,
  isUndoing,
  canWrite,
  writeDeniedReason,
  canDelete,
  deleteDeniedReason,
  onCancel,
  onConfirm,
}: MigrationUndoModalProps) => {
  const [overwriteChanges, setOverwriteChanges] = useState(false);
  const {
    unknown,
    skippedOutcomes,
    hiddenUpdates,
    hiddenLater,
    mayHideOthers,
    neededByLater,
    alreadyUndone,
    notFound,
    others,
    writtenLater,
    apiRequests,
    apiRequestsLeft,
  } = plan;
  const apiShort = apiRequestsLeft !== undefined && apiRequests > apiRequestsLeft;
  const { deletes, restores, heldBack, confirmedInserts } = getUndoCounts(plan, { overwriteChanges });
  const will = overwriteChanges ? 'will' : 'would';
  const hasOthers = others.deleted + others.unlinked > 0;
  const changedSince = plan.editedSince + plan.restoresEditedSince;
  // With nothing left to change an undo can still be needed, to mark what is already back as undone or to close it
  const isEmpty = !plan.deletes && !plan.restores;
  // An undo that was started also says which of the records that are left it keeps, so they can be left as they are
  const canContinue = isUndoing && (!isEmpty || !unknown);
  const isPointless = !deletes && !restores && !alreadyUndone && !notFound && !canContinue;
  const pointlessReason = isEmpty
    ? `There is nothing to delete or restore.${unknown ? ' Decide what to do with the records whose outcome is unknown.' : ''}`
    : 'Nothing would be deleted or restored with these options.';
  const deniedReason =
    deletes + notFound > 0 && !canDelete
      ? (deleteDeniedReason ?? 'You do not have permission to delete records.')
      : restores > 0 && !canWrite
        ? (writeDeniedReason ?? 'You do not have permission to edit records.')
        : null;
  const disabledReason = deniedReason ?? (isPointless ? pointlessReason : null);
  return (
    <Modal
      testId="migration-undo-modal"
      header="Undo this migration"
      size="sm"
      closeOnBackdropClick={false}
      onClose={onCancel}
      footer={
        <>
          <button className="slds-button slds-button_neutral" onClick={onCancel}>
            Cancel
          </button>
          <button
            className="slds-button slds-button_destructive"
            disabled={!!disabledReason}
            title={disabledReason ?? undefined}
            onClick={() => onConfirm(overwriteChanges)}
          >
            Undo the migration
          </button>
        </>
      }
    >
      <p>In {targetLabel}:</p>
      <ul className="slds-list_dotted">
        <li>
          <strong>{deletes.toLocaleString()}</strong> inserted {deletes === 1 ? 'record' : 'records'} will be deleted
          {confirmedInserts > 0 &&
            `. ${confirmedInserts.toLocaleString()} of them ${confirmedInserts === 1 ? 'was' : 'were'} matched by you after a lost response.`}
        </li>
        <li>
          <strong>{restores.toLocaleString()}</strong> updated{' '}
          {restores === 1 ? 'record will be restored to its previous values' : 'records will be restored to their previous values'}
        </li>
        {(apiShort || apiRequests > API_REQUESTS_WORTH_MENTIONING) && (
          <li>
            About {apiRequests.toLocaleString()} API requests{' '}
            {apiRequestsLeft !== undefined && `(${apiRequestsLeft.toLocaleString()} left today)`}
          </li>
        )}
      </ul>
      {apiShort && (
        <ScopedNotification theme="warning" className="slds-m-top_x-small">
          The target org does not have enough API requests left today. Undo would stop partway, and you could continue it later.
        </ScopedNotification>
      )}
      {notFound > 0 && (
        <p className="slds-m-top_x-small">
          {notFound.toLocaleString()} inserted {notFound === 1 ? 'record was' : 'records were'} not found. You may not have access to all
          records, so Undo tries to delete {notFound === 1 ? 'it' : 'them'} and lists what is left. What{' '}
          {notFound === 1 ? 'it points' : 'they point'} at is kept, unless {notFound === 1 ? 'it turns' : 'they turn'} out to be deleted.
        </p>
      )}
      {changedSince > 0 && (
        <p className="slds-m-top_x-small">
          {changedSince.toLocaleString()} {changedSince === 1 ? 'record was' : 'records were'} changed after the migration.{' '}
          {changedSince === 1 ? 'It is' : 'They are'} kept unless you select the option below.
        </p>
      )}
      {writtenLater.count > 0 && (
        <p className="slds-m-top_x-small" data-testid="migration-undo-written-later">
          {writtenLater.count.toLocaleString()} of them {writtenLater.count === 1 ? 'was' : 'were'} also written by a later migration (
          {writtenLater.migrations.slice(0, MAX_NAMES).join(', ')}). Undo that one first if you want to take back both.
        </p>
      )}
      {heldBack > 0 && (
        <p className="slds-m-top_x-small">
          {heldBack.toLocaleString()} inserted {heldBack === 1 ? 'record is' : 'records are'} kept because records that stay point at{' '}
          {heldBack === 1 ? 'it' : 'them'}.
        </p>
      )}
      {neededByLater.length > 0 && (
        <p className="slds-m-top_x-small" data-testid="migration-undo-needed-by-later">
          Undoing a later migration points records back at some of them ({neededByLater.slice(0, MAX_NAMES).join(', ')}). Undo that one
          first to have them deleted.
        </p>
      )}
      {hiddenUpdates > 0 && (
        <p className="slds-m-top_x-small" data-testid="migration-undo-hidden-updates">
          You cannot see {hiddenUpdates.toLocaleString()} updated {hiddenUpdates === 1 ? 'record' : 'records'} any more, or not all of{' '}
          {hiddenUpdates === 1 ? 'its' : 'their'} migrated fields, so {hiddenUpdates === 1 ? 'it is' : 'they are'} not restored. Inserted
          records {hiddenUpdates === 1 ? 'it' : 'they'} may point at are kept, because deleting them could delete{' '}
          {hiddenUpdates === 1 ? 'it' : 'them'} too. Get access to {hiddenUpdates === 1 ? 'it' : 'them'} and undo again, or choose Leave as
          is for them after the undo.
        </p>
      )}
      {hiddenLater.count > 0 && (
        <p className="slds-m-top_x-small" data-testid="migration-undo-hidden-later">
          You cannot see {hiddenLater.count.toLocaleString()} {hiddenLater.count === 1 ? 'record' : 'records'} that a later migration wrote
          {hiddenLater.migrations.length > 0 && ` (${hiddenLater.migrations.slice(0, MAX_NAMES).join(', ')})`}. All inserted records{' '}
          {hiddenLater.count === 1 ? 'it' : 'they'} could point at are kept. Get access to {hiddenLater.count === 1 ? 'it' : 'them'}, or
          undo that migration first. You can also choose Leave as is for the inserted records after the undo.
        </p>
      )}
      {mayHideOthers && deletes > 0 && (
        <div data-testid="migration-undo-may-hide-others">
          <ScopedNotification theme="warning" className="slds-m-top_x-small">
            You do not have access to all records in {targetLabel}. Records you cannot see that depend on a deleted record are deleted too,
            or lose their lookup. To be sure, have someone who can see all records check first.
          </ScopedNotification>
        </div>
      )}
      {hasOthers && (
        <div data-testid="migration-undo-others">
          <ScopedNotification theme="warning" className="slds-m-top_x-small">
            <p>
              Records this migration did not create depend on inserted records. {others.deleted.toLocaleString()} {will} be deleted, with
              everything below them, and {others.unlinked.toLocaleString()} {will} lose a lookup.
              {overwriteChanges
                ? ' Undo cannot bring them back.'
                : ' The inserted records they depend on are kept unless you select the option below.'}
            </p>
            <p>For example: {others.examples.map(({ sobject, id }) => `${sobject} ${id}`).join(', ')}</p>
          </ScopedNotification>
        </div>
      )}
      {others.unchecked.length > 0 && (
        <ScopedNotification theme="warning" className="slds-m-top_x-small">
          Some objects could not be checked: {others.unchecked.slice(0, MAX_NAMES).join(', ')}
          {others.unchecked.length > MAX_NAMES ? ` and ${(others.unchecked.length - MAX_NAMES).toLocaleString()} more` : ''}. If they have
          records that depend on a deleted record, those are deleted or lose their lookup.
        </ScopedNotification>
      )}
      {unknown > 0 && (
        <ScopedNotification theme="warning" className="slds-m-top_x-small">
          It is not known whether {unknown.toLocaleString()} {unknown === 1 ? 'record was' : 'records were'} written. Undo does not change{' '}
          {unknown === 1 ? 'it. It is' : 'them. They are'} listed under Not undone. If a record has a possible match that the lost request
          created, cancel and match it first to have Undo delete it. If it has none, delete it in the target org yourself.
        </ScopedNotification>
      )}
      {skippedOutcomes.count > 0 && (
        <div data-testid="migration-undo-skipped-outcomes">
          <ScopedNotification theme="warning" className="slds-m-top_x-small">
            <p>
              {describeSkippedOutcomes(skippedOutcomes.count, skippedOutcomes.updates, targetLabel)} Undo does not change them.
              {skippedOutcomes.count > skippedOutcomes.secondRecords &&
                ' If a record has a possible match that the lost request created, cancel, select it under May exist and select Choose again. Then match it to have Undo delete it.'}
              {skippedOutcomes.secondRecords > 0 &&
                ` For ${skippedOutcomes.secondRecords.toLocaleString()} ${skippedOutcomes.secondRecords === 1 ? 'record' : 'records'} the first request may have created a second record. It cannot be matched any more, so delete it in ${targetLabel} yourself.`}
            </p>
            <ul className="slds-list_dotted">
              {skippedOutcomes.examples.map(({ sourceId, name, candidateTargetIds = [], isSecondRecord }) => (
                <li key={sourceId}>
                  {name}:{' '}
                  {candidateTargetIds.length
                    ? `possible ${isSecondRecord ? 'second record' : 'match'} ${candidateTargetIds.join(', ')}`
                    : `no possible ${isSecondRecord ? 'second record' : 'match'} found`}
                </li>
              ))}
            </ul>
            {skippedOutcomes.count > skippedOutcomes.examples.length && (
              <p>And {(skippedOutcomes.count - skippedOutcomes.examples.length).toLocaleString()} more.</p>
            )}
          </ScopedNotification>
        </div>
      )}
      <p className="slds-m-top_x-small">
        Updated records are only restored if the migrated values were not changed since. Lookups of less common standard objects are not
        checked and can be emptied. Feed posts, sharing and history of a deleted record are deleted too. Emails and other automation cannot
        be undone.
      </p>
      <p className="slds-m-top_x-small">
        Your own edits within about 5 minutes after a record was written count as part of the migration, and an edit by someone else can go
        unnoticed if automation saved the record as you afterwards. Undo does not keep those.
      </p>
      <Checkbox
        id="migration-undo-overwrite-changes"
        className="slds-m-top_x-small"
        checked={overwriteChanges}
        label={
          hasOthers
            ? 'Also undo records that were changed after the migration or that records of others depend on (those changes and records will be lost)'
            : 'Also undo records changed after the migration (those changes will be lost)'
        }
        onChange={setOverwriteChanges}
      />
      {writtenLater.count > 0 && (
        <p className="slds-m-left_large slds-m-top_xx-small" data-testid="migration-undo-overwrite-later">
          This includes records that a later migration wrote ({writtenLater.migrations.slice(0, MAX_NAMES).join(', ')}). If you undo this
          migration first, undoing the later one can no longer bring back the right values.
        </p>
      )}
      {disabledReason && (
        <ScopedNotification theme={deniedReason ? 'error' : 'info'} className="slds-m-top_x-small">
          {disabledReason}
        </ScopedNotification>
      )}
    </Modal>
  );
};
