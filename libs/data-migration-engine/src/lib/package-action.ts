import { isSameOrgId, removeFixedTargets } from './fixed-targets';
import type { PackageManifest, PackageReader } from './package';
import { readPackageRecordIds } from './package';
import type { DescribeMap } from './plan';
import { getScopeObjects } from './recipe';
import { queryIn } from './resolve';
import { getKeyPrefix, looksLikeId, quoteSoqlValue } from './soql';
import { applyTargetAction, getOwnObjectSettings, withoutSameIdKeys } from './target-action';
import type { MigrationRecipe, OrgClient } from './types';

/** Unrelated orgs never share an Id. A few are asked for, so a typed or reused one proves nothing. */
const MIN_SHARED_RECORDS = 3;
const MAX_CHECKED_RECORDS = 200;

/** Whether records of the package are in the target under their own Id. Anything that cannot be checked is not proven. */
async function hasOwnRecords(target: OrgClient, reader: PackageReader, manifest: PackageManifest, describes: DescribeMap) {
  let shared = 0;
  for (const sobject of Object.keys(manifest.objects)) {
    const keyPrefix = describes[sobject]?.keyPrefix;
    if (!keyPrefix) {
      continue;
    }
    const ids = (await readPackageRecordIds(reader, manifest, sobject)).filter((id) => looksLikeId(id) && getKeyPrefix(id) === keyPrefix);
    const interval = Math.max(1, Math.ceil(ids.length / MAX_CHECKED_RECORDS));
    const sample = ids.filter((_, i) => i % interval === 0);
    const found = sample.length ? await queryIn(target, sobject, [], 'Id', sample.map(quoteSoqlValue)).catch(() => []) : [];
    shared += found.length;
    if (shared >= MIN_SHARED_RECORDS) {
      return true;
    }
  }
  return false;
}

/**
 * The recipe of a package for the org it is opened in. What was filled in for the orgs it was made with says nothing
 * about this one, so that is worked out again. An object nothing is found for has no match key, and the user chooses
 * before the review. What the user or the recipe chose is kept.
 */
export async function getPackageRecipe(
  target: OrgClient,
  reader: PackageReader,
  manifest: PackageManifest,
  sourceDescribes: DescribeMap,
): Promise<MigrationRecipe> {
  if (!manifest.recipe.setup) {
    return manifest.recipe;
  }
  const { targetOrgId, ...setup } = manifest.recipe.setup;
  const packaged: MigrationRecipe = { ...manifest.recipe, setup };
  const targetInfo = await target.info().catch(() => null);
  // A package of an earlier version does not say which org its fixed records are in
  const recipe = targetOrgId && targetInfo && !isSameOrgId(targetOrgId, targetInfo.orgId) ? removeFixedTargets(packaged) : packaged;
  const action = setup.action ?? null;
  const own = withoutSameIdKeys(getOwnObjectSettings(recipe));
  const filledInObjects = Object.keys(recipe.objects).filter(
    (sobject) =>
      setup.filledIn?.[sobject] || setup.filledInActions?.[sobject] || (recipe.objects[sobject].matchKeys && !own[sobject].matchKeys),
  );
  const base: MigrationRecipe = {
    ...recipe,
    objects: own,
    setup: { ...recipe.setup, filledIn: {}, filledInKeys: {}, filledInActions: {}, useSameId: false, offersSameId: false },
  };
  const targetDescribes: DescribeMap = {};
  if (action === 'refresh' || filledInObjects.length) {
    const sobjects = Array.from(new Set([...getScopeObjects(recipe), ...Object.keys(manifest.objects)]));
    await Promise.all(
      sobjects.map(async (sobject) => {
        const describe = await target.describe(sobject).catch(() => null);
        if (describe) {
          targetDescribes[sobject] = describe;
        }
      }),
    );
  }
  const sharesIds = Object.keys(targetDescribes).length > 0 && (await hasOwnRecords(target, reader, manifest, targetDescribes));
  // Two sandboxes of one org share Ids as well. A package of an earlier version does not say what its source is.
  const isSandboxOfSource = sharesIds && manifest.source?.isSandbox === false && targetInfo?.isSandbox === true;
  const facts = { useSameId: isSandboxOfSource, historyCounts: {}, sourceDescribes, targetDescribes, isPackage: true };
  const { recipe: applied } = applyTargetAction(base, action, facts, action ? undefined : filledInObjects);
  return sharesIds && !isSandboxOfSource ? { ...applied, setup: { ...applied.setup, offersSameId: true } } : applied;
}
