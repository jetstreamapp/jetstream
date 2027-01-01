import type { OwnDecisions } from '@jetstream/data-migration-engine';
import { useEffect, useState } from 'react';
import type { MigrationRunHandle } from './useMigrationRun';

/** What the user decided in this migration. Null until it is known. Not looked for while a stage runs, which reads every open record. */
export function useOwnDecisions({ controller, busy, revision }: MigrationRunHandle): OwnDecisions | null {
  const [decisions, setDecisions] = useState<OwnDecisions | null>(null);

  useEffect(() => {
    if (!controller || busy) {
      return;
    }
    let cancelled = false;
    controller
      .getOwnDecisions()
      .then((found) => !cancelled && setDecisions(found))
      .catch(() => !cancelled && setDecisions(null));
    return () => {
      cancelled = true;
    };
  }, [controller, busy, revision]);

  return decisions;
}
