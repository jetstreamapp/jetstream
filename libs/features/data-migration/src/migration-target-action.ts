import type { DescribeMap, MatchKey, ObjectActionStatus, ObjectSettings, OrgLineage, WriteMode } from '@jetstream/data-migration-engine';
import { ALLOW_PRODUCTION_TARGETS, canUpdate } from '@jetstream/data-migration-engine';
import type { SalesforceOrgUi } from '@jetstream/types';
import { getWriteModeLabel } from './migration-ui-utils';

export function describeMatchKey(matchKey: MatchKey): string {
  switch (matchKey.kind) {
    case 'fields':
      return matchKey.fields.join(' + ');
    case 'sameId':
      return 'the same record Id';
    default:
      return 'previously migrated records';
  }
}

/** What happens to a parent that is selected because other records require it */
export function describeParentAction(
  settings: Pick<ObjectSettings, 'writeMode' | 'matchKeys'>,
  status: ObjectActionStatus | undefined,
  targetLabel: string,
): string {
  const { writeMode, matchKeys } = settings;
  if (writeMode === 'create') {
    return `New copies are inserted, also of the ones ${targetLabel} already has. Untick to use those.`;
  }
  if (status === 'noKey' || status === 'maskedKey') {
    return 'Choose what existing records are matched on under “What should happen in the target?”.';
  }
  const matched = `Matched on ${describeMatchKeys(matchKeys)}`;
  switch (writeMode) {
    case 'insertIfAbsent':
      return `${matched}. Existing records are not changed, missing ones are inserted.`;
    case 'upsert':
      return `${matched} and updated, missing ones are inserted.`;
    case 'update':
      return `${matched} and updated, missing ones are not inserted.`;
    default:
      return `${matched}. Nothing is inserted or updated.`;
  }
}

/** What an object does that is added to the migration, whose records were only looked up to so far */
export function describeAddedAction(
  settings: Pick<ObjectSettings, 'writeMode' | 'matchKeys'>,
  status: ObjectActionStatus | undefined,
  /** Records the lookups were matched to in the target */
  found: number,
): { action: string; consequence: string } {
  const { writeMode, matchKeys } = settings;
  const label = getWriteModeLabel(writeMode);
  if (writeMode === 'create') {
    const copies = found
      ? `, also of the ${found.toLocaleString()} that already ${found === 1 ? 'exists' : 'exist'} in the target org`
      : '';
    return { action: `${label}.`, consequence: `New copies are inserted${copies}.` };
  }
  if (status === 'noKey' || status === 'maskedKey') {
    return {
      action: `${label}.`,
      consequence: 'Choose what existing records are matched on once they are added. You cannot continue to the review before that.',
    };
  }
  const consequences: Record<Exclude<WriteMode, 'create'>, string> = {
    insertIfAbsent:
      'Existing records are not changed, missing ones are inserted. To update them as well, change the action to Upsert afterwards.',
    upsert:
      'Existing records, which were only linked to so far, are overwritten with the values of the source org. Missing ones are inserted.',
    update:
      'Existing records, which were only linked to so far, are overwritten with the values of the source org. Missing ones are not inserted.',
    useExisting: 'Nothing is inserted or updated.',
  };
  return { action: `${label}, matched on ${describeMatchKeys(matchKeys)}.`, consequence: consequences[writeMode] };
}

export const describeMatchKeys = (matchKeys: MatchKey[]) => matchKeys.map(describeMatchKey).join(', then ');

/** Finds what another match key cannot, such as records without a value in the field, so a second run does not insert them again */
export function addHistoryKey(matchKeys: MatchKey[]): MatchKey[] {
  return matchKeys.some(({ kind }) => kind === 'previousRun') ? matchKeys : [...matchKeys, { kind: 'previousRun' }];
}

/**
 * The match keys with another first field, and everything else as it was. A further field is left out when it cannot be
 * matched on anymore, for example because it is masked: the records would never be found.
 */
export function replaceMatchField([firstKey, ...fallbackKeys]: MatchKey[], field: string, offeredFields: string[]): MatchKey[] {
  const isFields = firstKey?.kind === 'fields';
  const additional = isFields ? firstKey.fields.slice(1).filter((name) => name !== field && offeredFields.includes(name)) : [];
  const others = isFields || !firstKey ? fallbackKeys : [firstKey, ...fallbackKeys];
  return addHistoryKey([{ kind: 'fields', fields: [field, ...additional] }, ...others]);
}

/** An action that never updates can still take the wrong record for the one that exists */
export function describeNotUnique(fields: string[], writeMode: WriteMode) {
  const risk = canUpdate(writeMode)
    ? 'another record with the same value could be updated'
    : 'lookups could point to another record with the same value';
  return `${fields.join(' + ')} ${fields.length === 1 ? 'is' : 'are'} not unique in the target org, so ${risk}. Check the matches in the Review step.`;
}

/** The fields an object is matched on that the target does not have */
export function getMissingMatchFields(
  { writeMode, matchKeys, fieldMap = {} }: Pick<ObjectSettings, 'writeMode' | 'matchKeys'> & Partial<Pick<ObjectSettings, 'fieldMap'>>,
  targetDescribe: DescribeMap[string] | undefined,
): string[] {
  const [firstKey] = matchKeys;
  if (writeMode === 'create' || firstKey?.kind !== 'fields' || !targetDescribe) {
    return [];
  }
  return firstKey.fields.filter((field) => !targetDescribe.fields.some(({ name }) => name === (fieldMap[field] ?? field)));
}

/** What to say about the field an object is matched on, when the target can have several records with the same value. */
export function getNotUniqueMessage(
  settings: Pick<ObjectSettings, 'writeMode' | 'matchKeys'> & Partial<Pick<ObjectSettings, 'fieldMap'>>,
  targetDescribe: DescribeMap[string] | undefined,
): string | null {
  const { writeMode, matchKeys } = settings;
  const [firstKey] = matchKeys;
  if (writeMode === 'create' || firstKey?.kind !== 'fields' || !firstKey.fields.length || !targetDescribe) {
    return null;
  }
  // That the field does not exist is an error of its own, and says nothing about unique values
  if (getMissingMatchFields(settings, targetDescribe).length) {
    return null;
  }
  const isUnique = targetDescribe.fields.some(({ name, unique }) => unique && firstKey.fields.includes(name));
  return isUnique ? null : describeNotUnique(firstKey.fields, writeMode);
}

/**
 * Masked unless the user decides otherwise: automation in a sandbox must not reach real customers. An org that does not
 * say what it is counts as production. Any target that can be written to is a sandbox while production is not allowed.
 */
export function isMaskedByDefault(sourceOrg: SalesforceOrgUi | null, targetOrg: SalesforceOrgUi | null, lineage: OrgLineage | null) {
  if (!sourceOrg || !targetOrg) {
    return false;
  }
  const isProductionSource = (lineage?.sourceIsSandbox ?? sourceOrg.orgIsSandbox) !== true;
  const isSandboxTarget = !ALLOW_PRODUCTION_TARGETS || (lineage?.targetIsSandbox ?? targetOrg.orgIsSandbox) !== false;
  return isProductionSource && isSandboxTarget;
}

/** The first object whose records cannot be recognized yet, as a reason not to go on */
export function getActionProblem({
  sobjects,
  statuses,
  objects,
  hasAction,
  failedObjects,
  isLoading,
  getObjectLabel,
}: {
  sobjects: string[];
  statuses: Record<string, ObjectActionStatus>;
  objects: Record<string, Partial<ObjectSettings>>;
  hasAction: boolean;
  failedObjects: string[];
  isLoading: (sobject: string) => boolean;
  getObjectLabel: (sobject: string) => string;
}): string | null {
  if (!hasAction && sobjects.some((sobject) => !objects[sobject]?.writeMode)) {
    return 'Choose what should happen in the target';
  }
  for (const sobject of sobjects) {
    const status = statuses[sobject];
    if (isLoading(sobject) && objects[sobject]?.writeMode && objects[sobject].writeMode !== 'create') {
      return 'Loading fields…';
    }
    if (status === 'noKey' && failedObjects.includes(sobject)) {
      return `The fields of ${getObjectLabel(sobject)} could not be read`;
    }
    if (status === 'noKey') {
      return `Choose how ${getObjectLabel(sobject)} records are matched`;
    }
    if (status === 'maskedKey') {
      return `${getObjectLabel(sobject)} is matched on a masked field. Choose another field, or turn off masking for it.`;
    }
  }
  return null;
}

/** The fields of both orgs are needed before it can be said whether one of them is unique */
export function isDescribePending(sobject: string, orgs: { describes: DescribeMap; failed: string[] }[]) {
  return orgs.some(({ describes, failed }) => !describes[sobject] && !failed.includes(sobject));
}
