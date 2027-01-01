import type { AmbiguousRule, WriteMode } from './types';

/** Whether records without a match are created */
export function canCreate(writeMode: WriteMode): boolean {
  return writeMode === 'create' || writeMode === 'upsert' || writeMode === 'insertIfAbsent';
}

/** Whether matched records are changed. The other modes only link to them. */
export function canUpdate(writeMode: WriteMode): boolean {
  return writeMode === 'upsert' || writeMode === 'update';
}

/** What may happen to a record with several matches. A mode that never creates cannot do so to settle one. */
export function getAllowedAmbiguousRules(writeMode: WriteMode): AmbiguousRule[] {
  if (writeMode === 'create') {
    return ['ask'];
  }
  return ['ask', 'mostRecentlyModified', 'oldest', ...(canCreate(writeMode) ? (['createNew'] as const) : []), 'skip'];
}

/** The rule to apply: one the mode does not allow, from an older or edited recipe, counts as `ask` */
export function getAmbiguousRule({ writeMode, onAmbiguous }: { writeMode: WriteMode; onAmbiguous: AmbiguousRule }): AmbiguousRule {
  return getAllowedAmbiguousRules(writeMode).includes(onAmbiguous) ? onAmbiguous : 'ask';
}
