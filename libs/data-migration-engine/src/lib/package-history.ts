import type { EngineContext } from './context';
import { checkpoint } from './context';
import { getRemembered, isSourceRecordId } from './match';
import type { PackageManifest, PackageReader } from './package';
import { readPackageRecordIds } from './package';
import { UNSETTLED_STATES } from './prepare';
import { getObjectSettings } from './recipe';
import { queryIn } from './resolve';
import { getKeyPrefix, looksLikeId, quoteSoqlValue, to15 } from './soql';
import { changeFilledIn } from './target-action';
import type { LedgerRun, MatchKey, MigrationRecipe, ObjectSettings, OrgClient, PackageObjectHistory } from './types';
import { canSeeEveryRecord } from './visibility';

/** Enough to notice that a package came from the target itself, where nearly all of its records would be found */
const ORIGIN_CHECK_RECORDS = 200;
const HISTORY_KEY_PATTERN = /^pkg-[a-z0-9]{1,11}$/;

/** Null when the package does not say which org its records came from */
export function getPackageSourceOrgId({ source }: PackageManifest): string | null {
  const orgId = source?.orgId?.trim();
  return orgId && looksLikeId(orgId) ? orgId : null;
}

/** cyrb53: a short, stable hash. Nothing depends on it being hard to reverse. */
function hashText(text: string) {
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
  return (4294967296 * (2097151 & low) + (high >>> 0)).toString(36);
}

/**
 * Stands in for the source org Id when a package does not have one, so what it became is still remembered. It depends
 * only on what stays the same when the rows of a package are edited. Two such packages never share their history.
 */
export function getPackageHistoryKey({ historyKey, createdAt, recipe, keyPrefixes }: PackageManifest): string {
  return isPackageHistoryKey(historyKey) ? historyKey : `pkg-${hashText(JSON.stringify([createdAt, recipe.id, keyPrefixes]))}`;
}

export function isPackageHistoryKey(value: unknown): value is string {
  return typeof value === 'string' && HISTORY_KEY_PATTERN.test(value);
}

/**
 * Refuses the org the records of a package came from as its target. Writes nothing, so it can run before a migration
 * is created. A package that does not say where it came from is recognized by its record Ids. A sandbox copied from
 * the source has the same Ids, and only the source org Id can tell the two apart, so that is refused as well.
 */
export async function assertPackageTarget(target: OrgClient, reader: PackageReader, manifest: PackageManifest): Promise<void> {
  const { orgId: targetOrgId } = await target.info();
  const sourceOrgId = getPackageSourceOrgId(manifest);
  if (sourceOrgId) {
    if (to15(sourceOrgId) === to15(targetOrgId)) {
      throw new Error(
        'The target org must be different from the source org. The records in this package came from this org. Select another target org.',
      );
    }
    return;
  }
  const retry = (ex: unknown): never => {
    const reason = ex instanceof Error ? ex.message : String(ex);
    throw new Error(`Could not check whether the records of this package came from the target org. Try again. ${reason}`, { cause: ex });
  };
  const targetObjects = new Map((await target.describeGlobal().catch(retry)).map((object) => [object.name, object]));
  for (const sobject of Object.keys(manifest.objects)) {
    const targetObject = targetObjects.get(sobject);
    if (!targetObject?.keyPrefix || targetObject.queryable === false) {
      // Not in the target org or not readable there, which the plan reports
      continue;
    }
    const ids = (await readPackageRecordIds(reader, manifest, sobject)).filter(
      (id) => looksLikeId(id) && getKeyPrefix(id) === targetObject.keyPrefix,
    );
    const interval = Math.max(1, Math.ceil(ids.length / ORIGIN_CHECK_RECORDS));
    const sample = ids.filter((_, i) => i % interval === 0);
    const found = sample.length ? await queryIn(target, sobject, [], 'Id', sample.map(quoteSoqlValue)).catch(retry) : [];
    if (found.length) {
      throw new Error(
        `This package does not say which org its records came from, and some of its ${targetObject.label ?? sobject} records are already in the target org with the same Ids. ` +
          'Select another target org, or download the package again from the source org.',
      );
    }
  }
}

const COUNTED_STATES = [...UNSETTLED_STATES, 'failed' as const, 'blocked' as const];

/** Counts the records still to be written that an earlier migration already wrote or linked, and rows typed by hand */
export async function countHistory(context: EngineContext, sobject: string): Promise<PackageObjectHistory> {
  const { target, ledger, plan, signal, progress } = context;
  const history = { matched: 0, linked: 0, unrecognized: 0 };
  const states = COUNTED_STATES;
  const total = await ledger.countRecords({ sobject, states });
  let done = 0;
  await ledger.iterateRecords({ sobject, states }, async (rows) => {
    checkpoint(context);
    const entries = await getRemembered(
      context,
      sobject,
      rows.map(({ sourceId }) => sourceId),
    );
    // A refreshed sandbox no longer has the records an earlier migration created
    const targetIds = entries.flatMap((entry) => (entry ? [quoteSoqlValue(entry.targetId)] : []));
    const existing = new Set((await queryIn(target, sobject, [], 'Id', targetIds, signal)).map(({ Id }) => to15(Id)));
    const mayBeHidden =
      entries.some((entry) => entry && !existing.has(to15(entry.targetId))) && !(await canSeeEveryRecord(context, sobject));
    rows.forEach(({ sourceId, hasTypedId }, i) => {
      const entry = entries[i];
      if (entry && (mayBeHidden || existing.has(to15(entry.targetId)))) {
        history[entry.isWritten ? 'matched' : 'linked']++;
      } else if (hasTypedId || !isSourceRecordId(plan, sobject, sourceId)) {
        history.unrecognized++;
      }
    });
    done += rows.length;
    progress({ step: 'history', sobject, done, total, message: 'Looking for records that were migrated before' });
  });
  return history;
}

/** Records that were only linked before belong to the target org, so settings chosen for the user never change those */
const HISTORY_KEY = { kind: 'previousRun', writtenOnly: true } satisfies MatchKey;

const usesHistory = ({ matchKeys }: ObjectSettings) => matchKeys.some(({ kind }) => kind === 'previousRun');

/** Tells a choice of the user from the settings a package came with, or was given here */
const getAction = (settings: ObjectSettings) => `${settings.writeMode}${usesHistory(settings) ? '+history' : ''}`;

/** The settings that keep records an earlier migration wrote from being inserted again. Null when they already do. */
function getHistorySettings(settings: ObjectSettings, isUpdateable: boolean): Partial<ObjectSettings> | null {
  const { writeMode, matchKeys } = settings;
  if (writeMode === 'create') {
    // Match fields left over from another action were not in use, so they are not brought back
    return { writeMode: isUpdateable ? 'upsert' : 'insertIfAbsent', matchKeys: [HISTORY_KEY] };
  }
  if ((writeMode === 'upsert' || writeMode === 'insertIfAbsent') && !usesHistory(settings)) {
    // Tried last: the chosen fields still decide, and history only settles what they leave open
    return { matchKeys: [...matchKeys, HISTORY_KEY] };
  }
  return null;
}

/**
 * What is remembered about the records of a package that are still to be written, and the settings that take it into
 * account. Another migration can write them at any time, so this is done again for every review. An object the user
 * chose another action for since the last time (`known`) keeps it.
 */
export async function findPackageHistory(
  context: EngineContext,
  known: LedgerRun['packageHistory'] = {},
): Promise<{ history: Record<string, PackageObjectHistory>; recipe: MigrationRecipe }> {
  const { plan, recipe, targetDescribes } = context;
  const history: Record<string, PackageObjectHistory> = {};
  let changed = recipe;
  for (const sobject of plan.order) {
    if (!targetDescribes[sobject]) {
      continue;
    }
    const counts = await countHistory(context, sobject);
    const settings = getObjectSettings(recipe, sobject);
    // Without anything remembered at the time, another action was not chosen to insert the records again
    const isChosenByUser = known[sobject]?.matched > 0 && known[sobject].action !== getAction(settings);
    const change = counts.matched && !isChosenByUser ? getHistorySettings(settings, !!targetDescribes[sobject].updateable) : null;
    if (change) {
      changed = changeFilledIn(changed, sobject, change);
    }
    history[sobject] = { ...counts, action: isChosenByUser ? known[sobject].action : getAction({ ...settings, ...change }) };
  }
  return { history, recipe: changed };
}
