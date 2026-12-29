import type { RecordState } from '@jetstream/data-migration-engine';
import type { MigrationRunSummary } from './data/migration-registry';
import { RUN_LOCK_PREFIX } from './data/run-lock';
import { sumCounts } from './migration-ui-utils';

const PHASE_LABELS: Record<MigrationRunSummary['phase'], string> = {
  new: 'Not started',
  extracting: 'Reading records',
  extracted: 'Ready to configure',
  resolving: 'Reading records',
  resolved: 'Ready to configure',
  loading: 'Migrating',
  loaded: 'Finished',
  undoing: 'Undoing',
  undone: 'Undone',
};

type RunStatusInfo = Pick<MigrationRunSummary, 'phase' | 'status' | 'counts' | 'lookupFailures' | 'skippedOutcomes' | 'inFlight'>;

export function isRunFinished({ phase }: Pick<MigrationRunSummary, 'phase'>) {
  return phase === 'loaded' || phase === 'undone';
}

/** Migrations with a stage running right now in any tab or window, from the locks they hold */
export async function listActiveRunIds(): Promise<Set<string>> {
  try {
    const { held = [] } = (await navigator.locks?.query()) ?? {};
    return new Set(held.flatMap(({ name }) => (name?.startsWith(RUN_LOCK_PREFIX) ? [name.slice(RUN_LOCK_PREFIX.length)] : [])));
  } catch {
    return new Set();
  }
}

function getStatusSuffix({ phase, status }: RunStatusInfo, isActive: boolean) {
  if (isActive) {
    return ' (running)';
  }
  if (status === 'failed') {
    return ' (failed)';
  }
  if (status === 'running') {
    return ' (interrupted)';
  }
  return status === 'paused' && !isRunFinished({ phase }) ? ' (paused)' : '';
}

/** How far a migration got and what is left to deal with */
export function describeRun(run: RunStatusInfo, isActive = false) {
  const { phase, counts, lookupFailures = 0, skippedOutcomes = 0 } = run;
  const label = `${PHASE_LABELS[phase]}${getStatusSuffix(run, isActive)}`;
  const lost = skippedOutcomes ? [`${skippedOutcomes.toLocaleString()} skipped with outcome unknown`] : [];
  if (phase === 'undone') {
    return [label, ...lost].join(', ');
  }
  const count = (states: RecordState[], singular: string, plural: string) => {
    const total = sumCounts(counts, states);
    return total ? [`${total.toLocaleString()} ${total === 1 ? singular : plural}`] : [];
  };
  return [
    label,
    ...count(['needsDecision'], 'needs decision', 'need decision'),
    ...count(['failed', 'undoFailed'], 'failed', 'failed'),
    ...count(['blocked'], 'blocked', 'blocked'),
    ...count(['unknown'], 'outcome unknown', 'outcomes unknown'),
    ...(lookupFailures ? [`${lookupFailures.toLocaleString()} lookup ${lookupFailures === 1 ? 'error' : 'errors'}`] : []),
    ...lost,
  ].join(', ');
}

/** What is lost by deleting a migration, or null when it left nothing in the target org */
export function getDeleteWarning(run: RunStatusInfo & Pick<MigrationRunSummary, 'targetOrgLabel'>): string | null {
  const { phase, status, counts, targetOrgLabel, inFlight = 0, skippedOutcomes = 0 } = run;
  if (!inFlight && !skippedOutcomes && phase !== 'loading' && phase !== 'loaded' && phase !== 'undoing') {
    return null;
  }
  const written = sumCounts(counts, ['created', 'updated', 'undoFailed']);
  const unknown = sumCounts(counts, ['unknown']);
  // A run that stopped mid-request can have written records that are not in its counts
  const isUncertain = unknown > 0 || inFlight > 0 || (phase !== 'loaded' && phase !== 'undone' && status !== 'paused');
  if (!written && !isUncertain && !skippedOutcomes) {
    return null;
  }
  return [
    written ? `${written.toLocaleString()} migrated ${written === 1 ? 'record stays' : 'records stay'} in ${targetOrgLabel}.` : '',
    unknown
      ? `The outcome of ${unknown.toLocaleString()} ${unknown === 1 ? 'record' : 'records'} is unknown. Check ${targetOrgLabel} before you delete.`
      : isUncertain && !inFlight
        ? `Writing was interrupted, so ${targetOrgLabel} can contain records that are not counted here.`
        : '',
    skippedOutcomes
      ? `${skippedOutcomes.toLocaleString()} skipped ${skippedOutcomes === 1 ? 'record' : 'records'} may be in ${targetOrgLabel}, because the response was lost. The list of them is deleted too.`
      : '',
    inFlight
      ? `${inFlight.toLocaleString()} ${inFlight === 1 ? 'record was' : 'records were'} sent to ${targetOrgLabel} and the result is not known yet. They may be in ${targetOrgLabel}, cannot be undone after you delete this migration, and may be created again by the next migration. Continue or undo this migration first to avoid that.`
      : '',
    'Undo, retry and verify will no longer be available.',
  ]
    .filter(Boolean)
    .join(' ');
}
