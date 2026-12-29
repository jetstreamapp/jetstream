import type { LedgerRecord, MigrationRecipe } from '@jetstream/data-migration-engine';
import { canCreate, canUpdate, getObjectSettings } from '@jetstream/data-migration-engine';

/**
 * Whether the record may be created. Not in a write mode that never creates, and not when a lost request was an
 * update: that record was matched to an existing one, so creating it could only make a duplicate.
 */
export function canCreateRecord(recipe: MigrationRecipe, { sobject, state, action }: LedgerRecord): boolean {
  return canCreate(getObjectSettings(recipe, sobject).writeMode) && !(state === 'unknown' && action === 'update');
}

/** The other write modes leave a match unchanged. With Insert, a match is the record a lost request created. */
export function canUpdateMatch(recipe: MigrationRecipe, { sobject }: LedgerRecord): boolean {
  return canUpdate(getObjectSettings(recipe, sobject).writeMode);
}

/** The one possible match of each record, or null when a record has none or several */
export function getSingleMatches(rows: LedgerRecord[]): string[] | null {
  const targetIds = rows.flatMap(({ candidateTargetIds = [] }) => (candidateTargetIds.length === 1 ? candidateTargetIds : []));
  return rows.length > 0 && targetIds.length === rows.length ? targetIds : null;
}

/** Where each possible match comes from, when a match field and an earlier migration disagree */
export function getCandidateOrigins({ error, candidateOrigins = {} }: LedgerRecord): Record<string, string> {
  if (error?.code !== 'HISTORY_CONFLICT') {
    return {};
  }
  return Object.fromEntries(
    Object.entries(candidateOrigins).map(([targetId, { isFromHistory, isWrittenForOther, matchedBy }]) => [
      targetId,
      isFromHistory
        ? 'Written by an earlier migration'
        : `Found by ${matchedBy}${isWrittenForOther ? ', written by an earlier migration for another record' : ''}`,
    ]),
  );
}

/** Whether one of the possible matches can be confirmed as the record a lost request created */
export function hasOwnInsert({ state, action, insertedCandidateIds }: LedgerRecord): boolean {
  return state === 'unknown' && action === 'insert' && !!insertedCandidateIds?.length;
}

/** Once undo has started a record cannot be inserted or updated any more, which the stored message still suggests */
export function getDecisionReason(row: LedgerRecord, isUndo = false): string {
  const { error, state, action, candidateTargetIds } = row;
  if (isUndo && state === 'unknown') {
    if (action === 'update') {
      return 'Response lost: this record may have been updated. Check it in the target org, then leave it as is.';
    }
    return hasOwnInsert(row)
      ? 'Response lost: the migration may have created the possible match. Match it to have Undo delete it, or leave it as is.'
      : 'Response lost: this record may have been created. If you find it in the target org, delete it there, then leave it as is.';
  }
  if (error) {
    return error.message;
  }
  if (state === 'unknown') {
    return candidateTargetIds?.length
      ? 'No response from Salesforce. The record may have been written as the possible match.'
      : 'No response from Salesforce. Check whether the record exists in the target org.';
  }
  return state === 'undoFailed' ? 'Could not be undone' : 'Multiple matching records';
}

/** What is left to say about records that were skipped after a lost response. `updates` of them were matched to an existing record. */
export function describeSkippedOutcomes(count: number, updates: number, targetLabel: string): string {
  const inserts = count - updates;
  const describe = (total: number, outcome: string) =>
    total
      ? `${total.toLocaleString()} ${total === 1 ? 'record' : 'records'} may ${outcome} ${targetLabel}: ${total === 1 ? 'its response was lost and it was' : 'their response was lost and they were'} skipped.`
      : '';
  return [describe(inserts, 'exist in'), describe(updates, 'have been updated in')].filter(Boolean).join(' ');
}
