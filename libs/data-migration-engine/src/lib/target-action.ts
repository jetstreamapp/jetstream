import type { DescribeSObjectResult } from '@jetstream/types';
import { getEffectiveMasks, getMaskedFields } from './mask';
import { canCreate } from './modes';
import type { DescribeMap } from './plan';
import { isFieldExcluded } from './plan';
import { flattenScope, getObjectSettings, getScopeObjects, getWriteKey } from './recipe';
import { getMatchFieldOptions } from './scope';
import type { MatchKey, MigrationRecipe, ObjectSettings, TargetAction } from './types';

type WriteSettings = Pick<ObjectSettings, 'writeMode' | 'matchKeys'>;

const HISTORY_KEY: MatchKey = { kind: 'previousRun' };

/** What an earlier version filled in for objects without an action, before a recipe said what was filled in */
const LEGACY_FILLED_IN = getWriteKey({ writeMode: 'upsert', matchKeys: [HISTORY_KEY] });

/** What is known about the two orgs that decides how existing records are recognized */
export interface TargetFacts {
  /** Records can have the same Id in both orgs, and the user or a proof (`checkLineage`) says to go by that */
  useSameId: boolean;
  /** Object -> records of it that were migrated between the two orgs before */
  historyCounts: Record<string, number>;
  sourceDescribes: DescribeMap;
  targetDescribes: DescribeMap;
  /** The history is left out, for a package: that adds it itself, only for the records it wrote (`findPackageHistory`) */
  isPackage?: boolean;
}

/**
 * `own`: the user or the recipe chose the action of this object. `filledIn`: it follows the answer for the whole
 * migration. `noKey`: nothing reliably identifies its records, so the user has to choose. `maskedKey`: it is matched on
 * a field that is masked, which finds nothing. `ownKeys`: the user chose what it is matched on, and nothing else, so the
 * action follows the answer.
 */
export type ObjectActionStatus = 'own' | 'ownKeys' | 'filledIn' | 'noKey' | 'maskedKey';

/** Whether the action of an object was filled in for the user, and not changed since */
export function isActionFilledIn({ objects, setup }: Pick<MigrationRecipe, 'objects' | 'setup'>, sobject: string): boolean {
  const writeKey = getWriteKey(objects[sobject]);
  return setup ? setup.filledIn?.[sobject] === writeKey : writeKey === LEGACY_FILLED_IN;
}

/** Whether the user chose the action of an object, but not what its records are matched on */
function areKeysFilledIn({ objects, setup }: Pick<MigrationRecipe, 'objects' | 'setup'>, sobject: string): boolean {
  return !!setup?.filledInKeys && setup.filledInKeys[sobject] === getWriteKey(objects[sobject]);
}

/** Whether the user chose what the records of an object are matched on, but not its action */
function isWriteModeFilledIn({ objects, setup }: Pick<MigrationRecipe, 'objects' | 'setup'>, sobject: string): boolean {
  return !!setup?.filledInActions && setup.filledInActions[sobject] === getWriteKey(objects[sobject]);
}

/** The object settings the user or the recipe chose. What was filled in depends on the orgs and is worked out again. */
export function getOwnObjectSettings(recipe: Pick<MigrationRecipe, 'objects' | 'setup'>): MigrationRecipe['objects'] {
  return Object.fromEntries(
    Object.entries(recipe.objects).map(([sobject, settings]) => {
      const { writeMode, matchKeys, ...others } = settings;
      if (isActionFilledIn(recipe, sobject)) {
        return [sobject, others];
      }
      if (isWriteModeFilledIn(recipe, sobject)) {
        return [sobject, { ...others, matchKeys }];
      }
      return [sobject, areKeysFilledIn(recipe, sobject) ? { ...others, writeMode } : settings];
    }),
  );
}

/**
 * The settings for other orgs than they were made for. That two orgs share record Ids is a fact about those two, so what
 * was matched on the Id is matched on the other fields the user chose, or on what is filled in for the new orgs.
 */
export function withoutSameIdKeys(objects: MigrationRecipe['objects']): MigrationRecipe['objects'] {
  return Object.fromEntries(
    Object.entries(objects).map(([sobject, settings]) => {
      const { matchKeys, ...others } = settings;
      if (!matchKeys?.some(({ kind }) => kind === 'sameId')) {
        return [sobject, settings];
      }
      const otherKeys = matchKeys.filter(({ kind }) => kind !== 'sameId');
      return [sobject, otherKeys.some(({ kind }) => kind === 'fields') ? { ...others, matchKeys: otherKeys } : others];
    }),
  );
}

/**
 * A field whose value occurs once in the target, is the same in both orgs and is written to new records, an external Id
 * first. Null when there is none: names and other fields that can repeat are never chosen for the user.
 */
export function getUniqueMatchField(
  source: DescribeSObjectResult,
  target: DescribeSObjectResult,
  settings: ObjectSettings,
  maskContactDetails = false,
): { name: string; label: string } | null {
  const targetFields = new Map(target.fields.map((field) => [field.name, field]));
  const sourceFields = new Map(source.fields.map((field) => [field.name, field]));
  const field = getMatchFieldOptions(source, target, { maskContactDetails, masks: settings.masks }).find(({ name, type, unique }) => {
    const targetField = targetFields.get(name);
    return (
      unique &&
      type !== 'reference' &&
      targetField?.type === type &&
      targetField.createable &&
      // Each org numbers its own records
      !targetField.autoNumber &&
      !sourceFields.get(name)?.autoNumber &&
      !isFieldExcluded(settings, name) &&
      !settings.fieldMap[name] &&
      !settings.valueMap[name] &&
      !(name in settings.constants)
    );
  });
  return field ? { name: field.name, label: field.label } : null;
}

/** Updates what exists and inserts the rest. Records nobody can edit in the target are left as they are. */
export function getRefreshWriteMode(target: DescribeSObjectResult | undefined): 'upsert' | 'insertIfAbsent' {
  return target?.updateable === false ? 'insertIfAbsent' : 'upsert';
}

/**
 * The action an object gets when existing records are refreshed. Records nobody asked to refresh keep the values the
 * target has, and only the missing ones are inserted: required parents, and objects that were only looked up to until
 * they were added to the migration.
 */
export function getFilledInWriteMode(
  { roots, references, setup }: Pick<MigrationRecipe, 'roots' | 'references' | 'setup'>,
  sobject: string,
  target: DescribeSObjectResult | undefined,
): 'upsert' | 'insertIfAbsent' {
  const isOnlyReferenced = references[sobject]?.mode === 'bringAlong' && !flattenScope(roots).some(({ node }) => node.sobject === sobject);
  return isOnlyReferenced || setup?.requiredParents?.includes(sobject) ? 'insertIfAbsent' : getRefreshWriteMode(target);
}

/**
 * How the existing records of an object are recognized without asking. The history comes last: it finds the records the
 * other key cannot, such as those created in the source after the sandbox was copied, so that running again does not
 * insert them twice. Where both find a record, the Id or unique value is a fact about the target as it is now, and what
 * this device remembers is not. Without anything to go by there is no key, and the plan has an error until there is one.
 */
function getFilledInSettings(recipe: MigrationRecipe, sobject: string, facts: TargetFacts): WriteSettings {
  const settings = getObjectSettings(recipe, sobject);
  const source = facts.sourceDescribes[sobject];
  const target = facts.targetDescribes[sobject];
  const writeMode = getFilledInWriteMode(recipe, sobject, target);
  const history = facts.isPackage ? [] : [HISTORY_KEY];
  if (facts.useSameId) {
    return { writeMode, matchKeys: [{ kind: 'sameId' }, ...history] };
  }
  const uniqueField = source && target ? getUniqueMatchField(source, target, settings, !!recipe.options.maskContactDetails) : null;
  if (uniqueField) {
    return { writeMode, matchKeys: [{ kind: 'fields', fields: [uniqueField.name] }, ...history] };
  }
  // Only an answer when it covers every record, which is not known before they are read (`findHistoryGaps`)
  return { writeMode, matchKeys: facts.historyCounts[sobject] ? history : [] };
}

/**
 * An action the user chose for one object. Match keys are only part of it when the user chose those as well: the others
 * depend on the orgs, and are filled in by `applyTargetAction`.
 */
export function getActionSettings(
  recipe: MigrationRecipe,
  sobject: string,
  writeMode: ObjectSettings['writeMode'],
): Pick<ObjectSettings, 'writeMode'> & Partial<WriteSettings> {
  if (writeMode === 'create') {
    return { writeMode, matchKeys: [] };
  }
  const matchKeys = getOwnObjectSettings(recipe)[sobject]?.matchKeys;
  return matchKeys?.length ? { writeMode, matchKeys } : { writeMode };
}

/** Every match field is masked, so nothing is found by it. A recipe that goes by Id or history first does not depend on it. */
function isMatchedOnMaskedFields(source: DescribeSObjectResult | undefined, settings: ObjectSettings, maskContactDetails: boolean) {
  const { matchKeys, masks } = settings;
  if (!source || !matchKeys.length || matchKeys[0].kind !== 'fields' || matchKeys.some(({ kind }) => kind === 'sameId')) {
    return false;
  }
  const masked = getMaskedFields(source, getEffectiveMasks(source.fields, masks, maskContactDetails));
  return matchKeys.every((matchKey) => matchKey.kind !== 'fields' || matchKey.fields.some((name) => masked.has(name)));
}

/**
 * Applies what the user wants to happen in the target to every object without an action of its own, and says what each
 * object follows. `action` is null until the user has answered. `onlyObjects` leaves the others as they are, and has no
 * other moment to ask: without an answer those objects get no match key, so that the user chooses before the review.
 */
export function applyTargetAction(
  recipe: MigrationRecipe,
  action: TargetAction | null,
  facts: TargetFacts,
  onlyObjects?: string[],
): { recipe: MigrationRecipe; statuses: Record<string, ObjectActionStatus> } {
  const maskContactDetails = !!recipe.options.maskContactDetails;
  const own = getOwnObjectSettings(recipe);
  const objects = onlyObjects ? { ...recipe.objects } : { ...own };
  const filledIn: Record<string, string> = {};
  const filledInKeys: Record<string, string> = {};
  const filledInActions: Record<string, string> = {};
  if (onlyObjects) {
    // Also those of a recipe made before it said so itself, which would count as chosen by the user from now on
    Object.keys(recipe.objects).forEach((sobject) => {
      if (isActionFilledIn(recipe, sobject)) {
        filledIn[sobject] = getWriteKey(recipe.objects[sobject]);
      } else if (areKeysFilledIn(recipe, sobject)) {
        filledInKeys[sobject] = getWriteKey(recipe.objects[sobject]);
      } else if (isWriteModeFilledIn(recipe, sobject)) {
        filledInActions[sobject] = getWriteKey(recipe.objects[sobject]);
      }
    });
  }
  const statuses: Record<string, ObjectActionStatus> = {};
  for (const sobject of onlyObjects ?? getScopeObjects(recipe)) {
    const hasOwnAction = !!own[sobject]?.writeMode;
    const ownKeys = !hasOwnAction && own[sobject]?.matchKeys?.length ? own[sobject].matchKeys : null;
    const usesOwnKeys = !!ownKeys && action !== 'create';
    if (!hasOwnAction && (action === 'refresh' || (onlyObjects && !action))) {
      const settings = action
        ? getFilledInSettings({ ...recipe, objects: own }, sobject, facts)
        : { writeMode: getFilledInWriteMode(recipe, sobject, facts.targetDescribes[sobject]), matchKeys: [] };
      objects[sobject] = { ...own[sobject], ...settings, ...(ownKeys ? { matchKeys: ownKeys } : {}) };
      (ownKeys ? filledInActions : filledIn)[sobject] = getWriteKey(objects[sobject]);
    } else if (ownKeys && action === 'create') {
      // Nothing is matched, and with the keys the object would look like one that is
      const { matchKeys: _matchKeys, ...others } = own[sobject];
      objects[sobject] = others;
    } else if (hasOwnAction && own[sobject].writeMode !== 'create' && !own[sobject].matchKeys) {
      const matchKeys = action || !onlyObjects ? getFilledInSettings({ ...recipe, objects: own }, sobject, facts).matchKeys : [];
      objects[sobject] = { ...own[sobject], matchKeys };
      filledInKeys[sobject] = getWriteKey(objects[sobject]);
    }
    const settings = getObjectSettings({ ...recipe, objects }, sobject);
    if (settings.writeMode !== 'create' && !settings.matchKeys.length) {
      statuses[sobject] = 'noKey';
    } else if (settings.writeMode !== 'create' && isMatchedOnMaskedFields(facts.sourceDescribes[sobject], settings, maskContactDetails)) {
      statuses[sobject] = 'maskedKey';
    } else {
      statuses[sobject] = hasOwnAction ? 'own' : usesOwnKeys ? 'ownKeys' : 'filledIn';
    }
  }
  const {
    filledIn: _filledIn,
    filledInKeys: _filledInKeys,
    filledInActions: _filledInActions,
    action: _action,
    useSameId: _useSameId,
    offersSameId,
    ...setup
  } = recipe.setup ?? {};
  return {
    recipe: {
      ...recipe,
      objects,
      setup: {
        ...setup,
        ...(action ? { action } : {}),
        ...(facts.useSameId ? { useSameId: true } : {}),
        ...(onlyObjects && offersSameId ? { offersSameId } : {}),
        ...(Object.keys(filledIn).length ? { filledIn } : {}),
        ...(Object.keys(filledInKeys).length ? { filledInKeys } : {}),
        ...(Object.keys(filledInActions).length ? { filledInActions } : {}),
      },
    },
    statuses,
  };
}

/** Changes what was filled in for an object, which stays filled in. An action the user chose becomes that of the user. */
export function changeFilledIn(recipe: MigrationRecipe, sobject: string, change: Partial<ObjectSettings>): MigrationRecipe {
  const objects = { ...recipe.objects, [sobject]: { ...recipe.objects[sobject], ...change } };
  const { setup } = recipe;
  if (!setup) {
    return { ...recipe, objects };
  }
  const writeKey = getWriteKey(objects[sobject]);
  return {
    ...recipe,
    objects,
    setup: {
      ...setup,
      ...(isActionFilledIn(recipe, sobject) ? { filledIn: { ...setup.filledIn, [sobject]: writeKey } } : {}),
      ...(areKeysFilledIn(recipe, sobject) ? { filledInKeys: { ...setup.filledInKeys, [sobject]: writeKey } } : {}),
      ...(isWriteModeFilledIn(recipe, sobject) ? { filledInActions: { ...setup.filledInActions, [sobject]: writeKey } } : {}),
    },
  };
}

/** Whether records without a match are inserted while an object only goes by the history. The user is asked about those. */
export function isMatchedOnHistoryOnly({ writeMode, matchKeys }: WriteSettings): boolean {
  return writeMode !== 'create' && canCreate(writeMode) && matchKeys.length > 0 && matchKeys.every(({ kind }) => kind === 'previousRun');
}
