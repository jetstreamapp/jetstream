import { useEffect, useState } from 'react';
import { OPEN_REFERENCE_STATES } from './migration-attention';
import { addLookupUses, type LookupUse } from './migration-object-row';
import type { MigrationRunHandle } from './useMigrationRun';

const NO_USES: LookupUse[] = [];

interface LookupUses {
  uses: LookupUse[];
  /** False while the lookups are read again and when that failed, so nothing can be concluded from a use that is missing */
  isCurrent: boolean;
}

/** Which objects use the referenced records that need attention. Stays as it was while it is read again. */
export function useLookupUses({ db, revision, busy }: Pick<MigrationRunHandle, 'db' | 'revision' | 'busy'>): LookupUses {
  const [loaded, setLoaded] = useState<{ uses: LookupUse[]; db: unknown; revision: number } | null>(null);

  useEffect(() => {
    // The counts change all the time during a stage, and once more when it is done
    if (!db || busy) {
      return;
    }
    let cancelled = false;
    const totals = new Map<string, LookupUse>();
    db.iterateReferences({ states: OPEN_REFERENCE_STATES }, async (references) => addLookupUses(totals, references))
      .then(() => !cancelled && setLoaded({ uses: Array.from(totals.values()), db, revision }))
      // The lookup tabs show the same records
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [db, revision, busy]);

  return { uses: loaded?.uses ?? NO_USES, isCurrent: !busy && loaded?.db === db && loaded?.revision === revision };
}
