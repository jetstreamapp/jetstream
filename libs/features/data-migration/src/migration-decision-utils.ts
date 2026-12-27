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

export function getDecisionReason({ error, state, candidateTargetIds }: LedgerRecord): string {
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
