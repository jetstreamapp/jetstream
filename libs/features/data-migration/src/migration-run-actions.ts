import type { ErrorGroup, LedgerRun, RecordState } from '@jetstream/data-migration-engine';
import { CHANGED_MEANWHILE_CODE, mustReview } from '@jetstream/data-migration-engine';

export type RunAction = 'review' | 'continue' | 'retry' | 'retryLookups' | 'decide' | 'continueUndo' | 'finishUndo';

export interface RunSituation {
  run: Pick<LedgerRun, 'phase' | 'status' | 'needsReview' | 'approvedReview' | 'approvedUpdates' | 'review'>;
  totals: Partial<Record<RecordState, number>>;
  /** Lookups that were rejected and can be sent again */
  retryableLookups: number;
  /** Blocked records a retry cannot change, because what holds them back needs the user first */
  waiting?: number;
  /** What the engine says is left, which the counts do not show completely. Undefined until that is known. */
  canStillWrite?: boolean;
}

export function countRetryable({ failed = 0, blocked = 0 }: RunSituation['totals'], waiting = 0): number {
  return failed + Math.max(blocked - waiting, 0);
}

/** Blocked records that stay blocked whatever is retried */
export function countWaiting(groups: ErrorGroup[]): number {
  return groups.reduce((total, { waitingCount = 0 }) => total + waitingCount, 0);
}

/** Lookups that were not set, and how many a retry can still set. One someone changed meanwhile is never written over. */
export function countLookupErrors(groups: ErrorGroup[]): { total: number; retryable: number } {
  const lookupGroups = groups.filter(({ isLookupUpdate }) => isLookupUpdate);
  const sum = (items: ErrorGroup[]) => items.reduce((total, { count }) => total + count, 0);
  return { total: sum(lookupGroups), retryable: sum(lookupGroups.filter(({ code }) => code !== CHANGED_MEANWHILE_CODE)) };
}

/** Records are waiting, or the load stopped before its last step (setting lookups), which no record state shows */
export function canContinueLoad({ run, totals }: Pick<RunSituation, 'run' | 'totals'>): boolean {
  return (totals.pending ?? 0) > 0 || run.phase === 'loading';
}

/**
 * The one next step of a migration that is not running. `alsoRetry` offers the failed records next to Continue:
 * a retry writes everything that is waiting as well, so it is never the only choice while records are.
 */
export function getRunActions({ run, totals, retryableLookups, waiting = 0, canStillWrite }: RunSituation): {
  primary: RunAction | null;
  alsoRetry: boolean;
} {
  if (run.phase === 'undone') {
    return { primary: null, alsoRetry: false };
  }
  if (run.phase === 'undoing') {
    const { created = 0, updated = 0, undoFailed = 0, unknown = 0 } = totals;
    const primary = created + updated + undoFailed > 0 ? 'continueUndo' : unknown > 0 ? null : 'finishUndo';
    return { primary, alsoRetry: false };
  }
  const retryable = countRetryable(totals, waiting);
  const canContinue = canContinueLoad({ run, totals });
  const next = canContinue ? 'continue' : retryable > 0 ? 'retry' : retryableLookups > 0 ? 'retryLookups' : null;
  if (run.needsReview && canStillWrite !== false) {
    return { primary: 'review', alsoRetry: false };
  }
  if (next && mustReview(run)) {
    // Compared with the target again since the last approval, or never approved: what is left has to be approved first
    return { primary: 'review', alsoRetry: false };
  }
  if (!next && waiting > 0 && (totals.unknown ?? 0) + (totals.needsDecision ?? 0) > 0) {
    return { primary: 'decide', alsoRetry: false };
  }
  return { primary: next, alsoRetry: canContinue && retryable > 0 };
}

export function getRunHeading({ run, totals }: Pick<RunSituation, 'run' | 'totals'>): string {
  if (run.phase === 'undone') {
    return 'Undone';
  }
  if (run.phase === 'undoing') {
    return 'Undo not finished';
  }
  if (run.phase === 'loaded' && !totals.pending) {
    return 'Results';
  }
  switch (run.status) {
    case 'failed':
      return 'Stopped';
    case 'running':
      return 'Interrupted';
    case 'paused':
      return 'Paused';
    default:
      return 'Not finished';
  }
}
