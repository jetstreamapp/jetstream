import { isBoundByUpdate } from './prepare';
import { hasLostInsert, isSent, STATES_WITHOUT_WRITE } from './stored-fields';
import type { LedgerRecord, RecordError, RecordState } from './types';

interface DecidedRows {
  count: number;
  /** The first of them */
  rows: LedgerRecord[];
}

export interface OwnDecisions {
  /** They may exist in the target because a response was lost, whatever was decided about them since (`isOutcomeLost`) */
  lost: DecidedRows & {
    /** How many of them were matched to an existing record, which may have been changed */
    updates: number;
  };
  /** The others that were decided about, and not written since */
  open: DecidedRows;
}

const UNWRITTEN_STATES: RecordState[] = ['pending', 'skipped', 'failed', 'blocked'];

/**
 * Whether a request without an answer may have written this record. Its state alone does not say so: a record that was
 * decided about since, or compared again, can fail or need another decision. One that undo could not take back was written.
 */
export const mayHaveBeenWritten = (row: LedgerRecord): boolean =>
  row.state === 'unknown' || (row.state !== 'undoFailed' && (!!row.decisionIsOutcome || hasLostInsert(row) || isBoundByUpdate(row)));

/** Whether the decision was made in this migration and can still be taken back, because nothing was written since */
export function canChooseAgain(row: LedgerRecord, isUndoing: boolean): boolean {
  const { state, decision, isSkippedBefore, isConfirmedInsert, insertedCandidateIds } = row;
  // One that was sent and has no result yet may have been written
  if (isSent(row)) {
    return false;
  }
  if (isUndoing) {
    // Nothing is written any more, so all that can still be chosen is to confirm it
    return hasLostInsert(row) && !!insertedCandidateIds?.length && !isBoundByUpdate(row) && STATES_WITHOUT_WRITE.includes(state);
  }
  return !!decision && !isSkippedBefore && !isConfirmedInsert && UNWRITTEN_STATES.includes(state);
}

const LOST_UPDATE_ERROR: RecordError = {
  code: 'UNKNOWN_OUTCOME',
  message: 'Response lost: this record may have been updated. Check the target org, then match it to that record again or skip it.',
};

/** Whether the migration knows of one target record while the first request may have created another, which nobody can match any more */
export const mayHaveSecondRecord = (row: LedgerRecord, isUndoing: boolean): boolean =>
  hasLostInsert(row) && !!row.targetId && !canChooseAgain(row, isUndoing);

/** Back to what the user was asked. A record of which that is not known is compared again, which asks when it has to. */
export function getAskedAgainPatch(row: LedgerRecord): Partial<LedgerRecord> {
  const { decisionIsOutcome, question, targetId } = row;
  const isBound = isBoundByUpdate(row);
  const isUncertain = mayHaveBeenWritten(row);
  return {
    ...question,
    ...(question || isUncertain ? {} : { error: undefined }),
    // What was asked before the update was sent no longer applies
    ...(isBound && targetId && (!decisionIsOutcome || hasLostInsert(row))
      ? { error: LOST_UPDATE_ERROR, candidateTargetIds: [targetId] }
      : {}),
    // It can have been matched to another record since, and that update refused
    ...(isUncertain ? { action: isBound ? ('update' as const) : ('insert' as const) } : {}),
    state: isUncertain ? 'unknown' : question ? 'needsDecision' : 'pending',
    // With old values the record may have been changed already, and undo has to find it
    targetId: isBound ? targetId : null,
    blockedBy: undefined,
    decision: undefined,
    decisionPlan: undefined,
    decisionIsOutcome: undefined,
    skippedOutcome: undefined,
    question: undefined,
  };
}

const LOST_OUTCOME_NOTES: Partial<Record<RecordState, string>> = {
  created: ' It was inserted again after that.',
  skipped: ' You skipped it.',
};

export const getLostOutcomeMessage = (row: LedgerRecord) =>
  `Response lost: this record may have been ${hasLostInsert(row) || row.action === 'insert' ? 'created' : 'updated'}.${LOST_OUTCOME_NOTES[row.state] ?? ''}`;

export const getSkippedOutcomeError = (row: LedgerRecord): RecordError => ({
  code: 'UNKNOWN_OUTCOME',
  message: getLostOutcomeMessage({ ...row, state: 'skipped' }),
});

/** What the lost request may have created or updated. The record can have been matched to something else since. */
export function getPossibleMatches(row: LedgerRecord): string[] {
  const candidates = row.question?.candidateTargetIds ?? row.candidateTargetIds ?? [];
  // The target of a record that was written after its insert was lost is the one that is known
  return hasLostInsert(row) ? candidates.filter((targetId) => targetId !== row.targetId) : candidates;
}

/** What an insert that got no answer leaves behind. An earlier one can have been lost too, and what is known of that stays. */
export function getLostInsertPatch(
  row: LedgerRecord,
  { candidateTargetIds = [], insertedCandidateIds = [] }: Pick<LedgerRecord, 'candidateTargetIds' | 'insertedCandidateIds'> = {},
) {
  const { lostInserts = 0 } = row;
  const known = lostInserts ? getPossibleMatches(row) : [];
  const provenBefore = (row.insertedCandidateIds ?? []).filter((targetId) => known.includes(targetId));
  return {
    state: 'unknown' as const,
    lostInserts: lostInserts + 1,
    candidateTargetIds: Array.from(new Set([...known, ...candidateTargetIds])),
    insertedCandidateIds: Array.from(new Set([...provenBefore, ...insertedCandidateIds])),
    question: undefined,
  };
}
