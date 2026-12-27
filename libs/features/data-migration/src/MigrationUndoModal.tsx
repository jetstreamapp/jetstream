import { getUndoCounts, type UndoPlan } from '@jetstream/data-migration-engine';
import { Checkbox, Modal, ScopedNotification } from '@jetstream/ui';
import { useState } from 'react';

interface MigrationUndoModalProps {
  plan: UndoPlan;
  targetLabel: string;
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
  canWrite,
  writeDeniedReason,
  canDelete,
  deleteDeniedReason,
  onCancel,
  onConfirm,
}: MigrationUndoModalProps) => {
  const [overwriteChanges, setOverwriteChanges] = useState(false);
  const { unknown, alreadyUndone } = plan;
  const { deletes, restores, heldBack } = getUndoCounts(plan, { overwriteChanges });
  const changedSince = plan.editedSince + plan.restoresEditedSince;
  // With nothing left to change an undo can still be needed, to mark what is already back as undone
  const isPointless = !deletes && !restores && !alreadyUndone && plan.deletes + plan.restores > 0;
  const deniedReason =
    deletes > 0 && !canDelete
      ? (deleteDeniedReason ?? 'You do not have permission to delete records.')
      : restores > 0 && !canWrite
        ? (writeDeniedReason ?? 'You do not have permission to edit records.')
        : null;
  const disabledReason = deniedReason ?? (isPointless ? 'Nothing would be deleted or restored with these options.' : null);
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
          <strong>{deletes.toLocaleString()}</strong> inserted records will be deleted
        </li>
        <li>
          <strong>{restores.toLocaleString()}</strong> updated records will be restored to their previous values
        </li>
      </ul>
      {changedSince > 0 && (
        <p className="slds-m-top_x-small">
          {changedSince.toLocaleString()} records were changed after the migration. They are kept unless you select the option below.
        </p>
      )}
      {heldBack > 0 && (
        <p className="slds-m-top_x-small">{heldBack.toLocaleString()} inserted records are kept because records that stay point at them.</p>
      )}
      {unknown > 0 && (
        <ScopedNotification theme="warning" className="slds-m-top_x-small">
          It is not known whether {unknown.toLocaleString()} records were written. Undo does not change them. They are listed under Not
          undone.
        </ScopedNotification>
      )}
      <p className="slds-m-top_x-small">
        Updated records are only restored if the migrated values were not changed since. Deleting a record can also delete its child
        records, including any added since. Emails and other automation cannot be undone.
      </p>
      <Checkbox
        id="migration-undo-overwrite-changes"
        className="slds-m-top_x-small"
        checked={overwriteChanges}
        label="Also undo records changed after the migration (those changes will be lost)"
        onChange={setOverwriteChanges}
      />
      {disabledReason && (
        <ScopedNotification theme={deniedReason ? 'error' : 'info'} className="slds-m-top_x-small">
          {disabledReason}
        </ScopedNotification>
      )}
    </Modal>
  );
};
