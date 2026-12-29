import { isOutcomeSkipped } from './stored-fields';
import type { LedgerRecord, RecordError, RecordState } from './types';

interface DecidedRows {
  count: number;
  /** The first of them */
  rows: LedgerRecord[];
}

export interface OwnDecisions {
  /** Skipped after a lost response, so they may exist in the target */
  lost: DecidedRows & {
    /** How many of them were matched to an existing record, which may have been changed */
    updates: number;
  };
  /** Decided about, and not written since */
  open: DecidedRows;
}

const UNWRITTEN_STATES: RecordState[] = ['pending', 'skipped', 'failed', 'blocked'];

/** Whether the decision was made in this migration and can still be taken back, because nothing was written since */
export function canChooseAgain(row: LedgerRecord, isUndoing: boolean): boolean {
  const { state, action, decision, isSkippedBefore, isConfirmedInsert, batchId, insertedCandidateIds } = row;
  if (isUndoing) {
    // Nothing is written any more, so all that can still be chosen is to confirm it
    return isOutcomeSkipped(row) && action === 'insert' && !!insertedCandidateIds?.length;
  }
  // One that was sent and has no result yet may have been written
  const isSent = state === 'pending' && !!batchId;
  return !!decision && !isSkippedBefore && !isConfirmedInsert && !isSent && UNWRITTEN_STATES.includes(state);
}

/** Back to what the user was asked. A record of which that is not known is compared again, which asks when it has to. */
export function getAskedAgainPatch({ decisionIsOutcome, question, targetId, beforeImages }: LedgerRecord): Partial<LedgerRecord> {
  return {
    ...question,
    ...(question || decisionIsOutcome ? {} : { error: undefined }),
    state: decisionIsOutcome ? 'unknown' : question ? 'needsDecision' : 'pending',
    // With old values the record may have been changed already, and undo has to find it
    targetId: beforeImages?.length ? targetId : null,
    blockedBy: undefined,
    decision: undefined,
    decisionPlan: undefined,
    decisionIsOutcome: undefined,
    skippedOutcome: undefined,
    question: undefined,
  };
}

export const getSkippedOutcomeMessage = ({ action }: Pick<LedgerRecord, 'action'>) =>
  `Response lost: this record may have been ${action === 'insert' ? 'created' : 'updated'}. You skipped it.`;

export const getSkippedOutcomeError = (row: LedgerRecord): RecordError => ({
  code: row.error?.code ?? 'UNKNOWN_OUTCOME',
  message: getSkippedOutcomeMessage(row),
});
