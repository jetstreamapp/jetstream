import type { CandidateComparison, MigrationController } from '@jetstream/data-migration-engine';
import { getErrorMessage } from '@jetstream/shared/utils';
import { useEffect, useState } from 'react';

interface ComparisonState {
  controller: MigrationController;
  /** What was compared */
  key: string;
  attempt: number;
  comparison: CandidateComparison | null;
  error: string | null;
}

/**
 * Reads the values of the possible matches from the target org, for as long as the dialog is open. Both results are
 * null while they are read. A result for another record or other candidates is never given.
 */
export function useCandidateComparison(
  controller: MigrationController | null,
  sourceId: string | undefined,
  candidateIds: string[],
  /** Also finds the names behind the lookups that are not shown at first. What is known already stays until then. */
  namesAllLookups: boolean,
) {
  const [state, setState] = useState<ComparisonState | null>(null);
  const [attempt, setAttempt] = useState(0);
  const candidateKey = candidateIds.join(',');
  const key = `${sourceId}/${candidateKey}`;

  useEffect(() => {
    if (!controller || !sourceId) {
      return;
    }
    const abortController = new AbortController();
    const { signal } = abortController;
    const shared = { controller, key, attempt };
    controller
      // Without candidates it still says whether the name of the record may be shown
      .compareCandidates(sourceId, candidateKey ? candidateKey.split(',') : [], { signal, namesAllLookups })
      .then((comparison) => !signal.aborted && setState({ ...shared, comparison, error: null }))
      .catch((ex) => {
        if (!signal.aborted) {
          setState((current) => {
            const isKnown = current?.controller === controller && current.key === key && !!current.comparison;
            return isKnown ? current : { ...shared, comparison: null, error: getErrorMessage(ex) };
          });
        }
      });
    return () => abortController.abort();
  }, [controller, sourceId, candidateKey, key, attempt, namesAllLookups]);

  const isCurrent = state?.controller === controller && state?.key === key && state?.attempt === attempt;
  return {
    comparison: isCurrent ? state.comparison : null,
    error: isCurrent ? state.error : null,
    compareAgain: () => setAttempt((current) => current + 1),
  };
}
