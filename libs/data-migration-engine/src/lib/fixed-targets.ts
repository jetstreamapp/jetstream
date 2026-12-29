import { looksLikeId, to15 } from './soql';
import type { MigrationRecipe } from './types';

/** Object -> field -> the record it was set to */
export type DroppedConstants = Record<string, Record<string, string>>;

/** A word can have the length of an Id, but one without any digit is not an Id */
const isRecordId = (value: unknown): value is string => looksLikeId(value) && /\d/.test(value);

/** Unknown org Ids are never the same */
export const isSameOrgId = (orgId: string | null | undefined, otherOrgId: string | null | undefined) =>
  !!orgId && !!otherOrgId && to15(orgId) === to15(otherOrgId);

/**
 * A fixed target record belongs to one org, so it means nothing once the target is another one. Neither does a record
 * Id used as a fixed value. Those are remembered, because without them a field is written that the user set otherwise.
 */
export function removeFixedTargets(recipe: MigrationRecipe): MigrationRecipe {
  const dropped: DroppedConstants = { ...recipe.setup?.droppedConstants };
  const objects = Object.fromEntries(
    Object.entries(recipe.objects).map(([sobject, settings]) => {
      const constants = Object.entries(settings.constants ?? {});
      const records = constants.filter((constant): constant is [string, string] => isRecordId(constant[1]));
      if (records.length) {
        dropped[sobject] = { ...dropped[sobject], ...Object.fromEntries(records) };
      }
      return [sobject, { ...settings, constants: Object.fromEntries(constants.filter(([, value]) => !isRecordId(value))) }];
    }),
  );
  return {
    ...recipe,
    objects,
    users: { ...recipe.users, fixedTargetId: undefined },
    references: Object.fromEntries(
      Object.entries(recipe.references).map(([sobject, policy]) => [sobject, { ...policy, fixedTargetId: undefined }]),
    ),
    ...(Object.keys(dropped).length ? { setup: { ...recipe.setup, droppedConstants: dropped } } : {}),
  };
}

/** The fixed records that were left out and that nothing was chosen for since. Undefined when there are none. */
export function getOpenDroppedConstants(
  dropped: DroppedConstants | undefined,
  objects: MigrationRecipe['objects'],
): DroppedConstants | undefined {
  const open = Object.entries(dropped ?? {}).flatMap(([sobject, fields]) => {
    const openFields = Object.entries(fields).filter(([field]) => !(field in (objects[sobject]?.constants ?? {})));
    return openFields.length ? [[sobject, Object.fromEntries(openFields)] as const] : [];
  });
  return open.length ? Object.fromEntries(open) : undefined;
}

/** Without one of the fixed records that were left out, because the user does not want a fixed value for the field */
export function forgetDroppedConstant(dropped: DroppedConstants | undefined, sobject: string, field: string): DroppedConstants {
  const { [field]: _forgotten, ...fields } = dropped?.[sobject] ?? {};
  return { ...dropped, [sobject]: fields };
}

/** For a recipe that leaves the orgs it was made with: its fixed records are only good for this target */
export function withTargetOrg(recipe: MigrationRecipe, targetOrgId: string | undefined): MigrationRecipe {
  return recipe.setup && targetOrgId ? { ...recipe, setup: { ...recipe.setup, targetOrgId } } : recipe;
}
