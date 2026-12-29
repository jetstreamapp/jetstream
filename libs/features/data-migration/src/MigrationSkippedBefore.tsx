import { useEffect, useState } from 'react';
import type { MigrationRunHandle } from './useMigrationRun';

interface MigrationSkippedBeforeProps {
  migration: MigrationRunHandle;
  canWrite: boolean;
  writeDeniedReason?: string;
  /** Called once the records are listed under Needs decision */
  onAsked?: () => void;
}

/** Records that were skipped without a question, because the user skipped them in an earlier migration, and the way to change that */
export const MigrationSkippedBefore = ({ migration, canWrite, writeDeniedReason, onAsked }: MigrationSkippedBeforeProps) => {
  const { controller, revision, busy, run, runStage } = migration;
  const [count, setCount] = useState(0);
  const isUndo = run?.phase === 'undoing' || run?.phase === 'undone';

  useEffect(() => {
    let cancelled = false;
    controller
      ?.countSkippedBefore()
      .then((counted) => !cancelled && setCount(counted))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [controller, revision]);

  if (!count || isUndo) {
    return null;
  }

  async function askAgain() {
    if (await runStage('Saving your decision', (activeController) => activeController.askSkippedAgain())) {
      onAsked?.();
    }
  }

  return (
    <p className="slds-m-vertical_x-small" data-testid="migration-skipped-before">
      {count.toLocaleString()} {count === 1 ? 'record is' : 'records are'} skipped because you skipped {count === 1 ? 'it' : 'them'} in an
      earlier migration.{' '}
      <button
        className="slds-button"
        disabled={!!busy || !canWrite}
        title={canWrite ? undefined : writeDeniedReason}
        onClick={() => askAgain()}
      >
        Choose again
      </button>
    </p>
  );
};
