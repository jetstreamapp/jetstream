import { Modal } from '@jetstream/ui';
import { useEffect, useState } from 'react';
import type { MigrationRunHandle } from './useMigrationRun';

interface MigrationInsertHiddenProps {
  migration: MigrationRunHandle;
  canWrite: boolean;
  writeDeniedReason?: string;
  onDecided: (count: number) => void;
}

/**
 * Without access to all records in the target, every record matched on its Id waits for a decision. This settles all of
 * them for an object, also the ones that are not listed yet.
 */
export const MigrationInsertHidden = ({ migration, canWrite, writeDeniedReason, onDecided }: MigrationInsertHiddenProps) => {
  const { controller, revision, busy, runStage } = migration;
  const [counts, setCounts] = useState<Record<string, number>>({});
  /** The object whose records are about to be inserted */
  const [confirming, setConfirming] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    controller
      ?.countHiddenSameId()
      .then((counted) => !cancelled && setCounts(counted))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [controller, revision]);

  async function insertAll(sobject: string) {
    setConfirming(null);
    let count = 0;
    const saved = await runStage('Saving your decision', async (activeController) => {
      count = await activeController.insertAllHiddenSameId(sobject);
    });
    if (saved) {
      onDecided(count);
    }
  }

  const getName = (sobject: string) => `${(counts[sobject] ?? 0).toLocaleString()} ${controller?.plan.objects[sobject]?.label ?? sobject}`;
  return (
    <>
      {Object.keys(counts).map((sobject) => (
        <button
          key={sobject}
          className="slds-button slds-button_neutral"
          disabled={!!busy || !canWrite}
          title={canWrite ? 'Inserts the records for which you cannot see a record with the same Id' : writeDeniedReason}
          onClick={() => setConfirming(sobject)}
        >
          Insert all {getName(sobject)}
        </button>
      ))}
      {confirming && (
        <Modal
          testId="migration-insert-hidden-modal"
          header={`Insert all ${getName(confirming)} records`}
          size="sm"
          closeOnBackdropClick={false}
          onClose={() => setConfirming(null)}
          footer={
            <>
              <button className="slds-button slds-button_neutral" onClick={() => setConfirming(null)}>
                Cancel
              </button>
              <button className="slds-button slds-button_brand" disabled={!!busy || !canWrite} onClick={() => insertAll(confirming)}>
                Insert all
              </button>
            </>
          }
        >
          <p>
            You cannot see records with the same Id in the target org. If they exist but are not shared with you, this creates duplicates.
          </p>
          <p className="slds-m-top_x-small">
            If you are not sure, ask someone who can see all records. Nothing is written until you start the load.
          </p>
        </Modal>
      )}
    </>
  );
};
