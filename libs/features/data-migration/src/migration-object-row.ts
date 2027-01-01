import type {
  HistoryGap,
  LedgerReference,
  MigrationRecipe,
  ObjectPlan,
  ObjectSettings,
  PlanProblem,
  RecordState,
  ReferenceState,
} from '@jetstream/data-migration-engine';
import { getAmbiguousRule, getReferencePolicy, isFieldExcluded } from '@jetstream/data-migration-engine';
import type { ListItem } from '@jetstream/types';
import { describeMatchKeys } from './migration-target-action';
import { sumCounts, WRITE_MODE_ITEMS } from './migration-ui-utils';

export const AMBIGUOUS_ITEMS: ListItem[] = [
  { id: 'ask', value: 'ask', label: 'Ask me to choose' },
  { id: 'mostRecentlyModified', value: 'mostRecentlyModified', label: 'Use most recently modified' },
  { id: 'oldest', value: 'oldest', label: 'Use oldest' },
  { id: 'createNew', value: 'createNew', label: 'Insert new record' },
  { id: 'skip', value: 'skip', label: 'Skip record' },
];

/** Something that sets an object apart from one that is simply copied with its defaults */
export interface ObjectException {
  key: string;
  label: string;
  severity: 'error' | 'warning' | 'info';
}

/** Records of one object with a lookup to records of another one that were not found in the target */
export interface OpenLookup {
  referencedObject: string;
  count: number;
}

/** How many records use a referenced record that has no usable target record, per lookup field */
export interface LookupUse {
  sobject: string;
  field: string;
  referencedObject: string;
  state: ReferenceState;
  count: number;
}

/** Adds what a page of referenced records is used by to the totals, which stay small however many records there are */
export function addLookupUses(totals: Map<string, LookupUse>, references: Pick<LedgerReference, 'sobject' | 'state' | 'usedBy'>[]) {
  references.forEach(({ sobject: referencedObject, state, usedBy }) =>
    Object.entries(usedBy).forEach(([fieldKey, count]) => {
      const [sobject, field] = fieldKey.split('.');
      const key = `${fieldKey}/${referencedObject}/${state}`;
      totals.set(key, { sobject, field, referencedObject, state, count: (totals.get(key)?.count ?? 0) + count });
    }),
  );
}

/** Whether a lookup of these records has to be settled some other way than by the record it points at */
const isOpenUse = (recipe: MigrationRecipe, { referencedObject, state }: LookupUse) =>
  !(state === 'inactive' && referencedObject === 'User' && recipe.users.onInactive === 'keep');

const isCopied = ({ fields }: Pick<ObjectPlan, 'fields'>, fieldName: string) => fields.some(({ source }) => source === fieldName);

/** Objects that a copied lookup needs a record of, because the one it points at has no usable target record */
export function getNeededReferences(recipe: MigrationRecipe, objects: Record<string, ObjectPlan>, uses: LookupUse[]): Set<string> {
  return new Set(
    uses
      .filter((use) => objects[use.sobject] && isCopied(objects[use.sobject], use.field) && isOpenUse(recipe, use))
      .map(({ referencedObject }) => referencedObject),
  );
}

/** Lookups that are copied and for which the user did not choose a record to use instead */
export function getOpenLookups(recipe: MigrationRecipe, objectPlan: ObjectPlan, uses: LookupUse[]): OpenLookup[] {
  const counts = new Map<string, number>();
  uses
    .filter((use) => use.sobject === objectPlan.sobject && isCopied(objectPlan, use.field) && isOpenUse(recipe, use))
    .filter(({ referencedObject }) => {
      const { onUnresolved, fixedTargetId } = referencedObject === 'User' ? recipe.users : getReferencePolicy(recipe, referencedObject);
      return !(onUnresolved === 'fixed' && fixedTargetId);
    })
    .forEach(({ referencedObject, count }) => counts.set(referencedObject, (counts.get(referencedObject) ?? 0) + count));
  return Array.from(counts, ([referencedObject, count]) => ({ referencedObject, count }));
}

/** `isExact` is false when some of the records may turn out not to be written, or have several of these lookups */
export interface BlockedLookups {
  count: number;
  isExact: boolean;
}

/** Records that are not written because a record of this object was not found: by choice, or as the lookup is required */
export function countBlockedLookups(
  recipe: MigrationRecipe,
  objects: Record<string, ObjectPlan>,
  uses: LookupUse[],
  referencedObject: string,
): BlockedLookups {
  const { onUnresolved } = referencedObject === 'User' ? recipe.users : getReferencePolicy(recipe, referencedObject);
  const blocking = uses.filter((use) => {
    const objectPlan = objects[use.sobject];
    const field = objectPlan?.fields.find(({ source }) => source === use.field);
    const isWritten = !!field && objectPlan.settings.writeMode !== 'useExisting';
    // Without a record type the target uses its default one
    const isBlocked = onUnresolved === 'block' || (onUnresolved === 'empty' && !!field?.required && referencedObject !== 'RecordType');
    return use.referencedObject === referencedObject && isWritten && isBlocked && isOpenUse(recipe, use);
  });
  return {
    count: blocking.reduce((total, { count }) => total + count, 0),
    isExact:
      blocking.every(({ sobject }) => objects[sobject].settings.writeMode === 'create') &&
      blocking.every(({ sobject, field }) => !blocking.some((other) => other.sobject === sobject && other.field !== field)),
  };
}

export function describeAction({ writeMode }: Pick<ObjectSettings, 'writeMode'>): string {
  const { label } = WRITE_MODE_ITEMS.find(({ id }) => id === writeMode) ?? { label: writeMode };
  return label.split(':')[0];
}

/** `rule` is null when records have to be matched and nothing was chosen to match them on */
export function describeMatchRule(settings: Pick<ObjectSettings, 'writeMode' | 'matchKeys' | 'onAmbiguous'>): {
  rule: string | null;
  ambiguous?: string;
} {
  const { writeMode, matchKeys } = settings;
  if (writeMode === 'create') {
    return { rule: 'Existing records are not checked' };
  }
  if (!matchKeys.length) {
    return { rule: null };
  }
  const keys = describeMatchKeys(matchKeys);
  const rule = matchKeys[0].kind === 'fields' ? keys : `${keys[0].toUpperCase()}${keys.slice(1)}`;
  const ambiguous = AMBIGUOUS_ITEMS.find(({ id }) => id === getAmbiguousRule(settings))?.label;
  return { rule, ambiguous: ambiguous && `Multiple matches: ${ambiguous[0].toLowerCase()}${ambiguous.slice(1)}` };
}

const pluralize = (count: number, singular: string, plural: string) => `${count.toLocaleString()} ${count === 1 ? singular : plural}`;

/** The settings without the ones for source fields that are excluded, which do nothing until the field is included again */
export function omitExcludedFields(settings: ObjectSettings): ObjectSettings {
  const isUsed = (field: string) => !isFieldExcluded(settings, field);
  const omitFields = <T>(values: Record<string, T>) => Object.fromEntries(Object.entries(values).filter(([field]) => isUsed(field)));
  return {
    ...settings,
    valueMap: omitFields(settings.valueMap),
    fieldMap: omitFields(settings.fieldMap),
    masks: settings.masks.filter(({ field }) => isUsed(field)),
    remapIdsInFields: settings.remapIdsInFields.filter(isUsed),
  };
}

/** Fields that stay behind although the user did not exclude them or give them a fixed value */
function countNotCopied({ settings, dropped }: Pick<ObjectPlan, 'settings' | 'dropped'>): number {
  const fixedFields = new Set(Object.keys(settings.constants).map((name) => name.toLowerCase()));
  return dropped.filter(
    ({ field }) => !isFieldExcluded(settings, field) && !fixedFields.has((settings.fieldMap[field] ?? field).toLowerCase()),
  ).length;
}

/** What is worth knowing about an object without opening it, what stops the migration first */
export function getObjectExceptions({
  objectPlan,
  problems,
  counts,
  historyGap,
  openLookups,
  outdatedMasks,
  isMatchNotUnique,
}: {
  objectPlan: ObjectPlan;
  /** The problems of this object */
  problems: PlanProblem[];
  counts: Partial<Record<RecordState, number>> | undefined;
  historyGap: HistoryGap | undefined;
  openLookups: OpenLookup[];
  outdatedMasks: string[];
  /** Another record of the target can have the same value in the match fields */
  isMatchNotUnique: boolean;
}): ObjectException[] {
  const { candidateFields, masks } = objectPlan;
  const settings = omitExcludedFields(objectPlan.settings);
  const countProblems = (isCounted: (problem: PlanProblem) => boolean) => problems.filter(isCounted).length;
  const rows: [key: string, severity: ObjectException['severity'], count: number, singular: string, plural: string][] = [
    ['errors', 'error', countProblems(({ severity }) => severity === 'error'), 'error', 'errors'],
    ['history', 'error', historyGap?.missing ?? 0, 'not migrated before', 'not migrated before'],
    ['decisions', 'warning', sumCounts(counts, ['needsDecision', 'unknown']), 'needs a decision', 'need a decision'],
    ['failed', 'warning', sumCounts(counts, ['failed']), 'failed', 'failed'],
    ['blocked', 'warning', sumCounts(counts, ['blocked']), 'blocked', 'blocked'],
    ['lookups', 'warning', openLookups.reduce((total, { count }) => total + count, 0), 'lookup not found', 'lookups not found'],
    ['warnings', 'warning', countProblems(({ severity, field }) => severity === 'warning' && !!field), 'warning', 'warnings'],
    ['notUnique', 'warning', Number(isMatchNotUnique), '', ''],
    ['notCopied', 'warning', countNotCopied(objectPlan), 'field not copied', 'fields not copied'],
    ['outdatedMasks', 'warning', outdatedMasks.length, 'field masked another way', 'fields masked another way'],
    [
      'excluded',
      'info',
      candidateFields.filter(({ source }) => isFieldExcluded(settings, source)).length,
      'field excluded',
      'fields excluded',
    ],
    ['masked', 'info', masks.filter(({ field }) => isCopied(objectPlan, field)).length, 'field masked', 'fields masked'],
    ['fixed', 'info', Object.keys(settings.constants).length, 'fixed value', 'fixed values'],
    ['replaced', 'info', Object.keys(settings.valueMap).length, 'field with replaced values', 'fields with replaced values'],
    ['renamed', 'info', Object.keys(settings.fieldMap).length, 'field copied to another', 'fields copied to others'],
    ['remapped', 'info', settings.remapIdsInFields.length, 'field with Ids replaced', 'fields with Ids replaced'],
    ['notes', 'info', countProblems(({ severity, field }) => severity === 'warning' && !field), 'note', 'notes'],
  ];
  return [
    ...rows
      .filter(([, , count]) => count > 0)
      .map(([key, severity, count, singular, plural]) => ({
        key,
        severity,
        label: key === 'notUnique' ? 'Match field not unique' : pluralize(count, singular, plural),
      })),
    ...(settings.blanks === 'clear' ? [{ key: 'blanks', severity: 'info' as const, label: 'Blanks clear values' }] : []),
  ];
}
