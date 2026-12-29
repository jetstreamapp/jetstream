import type { IdMapEntry, IdMapStore, LedgerRun, MigrationRecipe, RecordState } from '@jetstream/data-migration-engine';
import { createEmptyRun, getScopeObjects, looksLikeId, to15, to18 } from '@jetstream/data-migration-engine';
import { getDexieDb, onLocalStorageScopeCleared } from '@jetstream/ui/db';
import Dexie, { type Table } from 'dexie';
import { countInFlight, MigrationRunDb } from './migration-run-db';
import { listWritingRunIds, withRunLock } from './run-lock';

/** What the list of migrations shows, kept outside the per-run database so the list never has to open them all */
export interface MigrationRunSummary {
  id: string;
  name: string;
  sourceOrgUniqueId: string | null;
  sourceOrgLabel: string | null;
  targetOrgUniqueId: string;
  targetOrgLabel: string;
  phase: LedgerRun['phase'];
  status: LedgerRun['status'];
  counts: Partial<Record<RecordState, number>>;
  /** Written records with a lookup Salesforce refused to fill in */
  lookupFailures?: number;
  /** Records that were sent and have no result yet. Missing for migrations of an earlier version. */
  inFlight?: number;
  createdAt: number;
  updatedAt: number;
}

export interface SavedRecipe {
  id: string;
  name: string;
  description?: string;
  recipe: MigrationRecipe;
  createdAt: number;
  updatedAt: number;
}

interface IdMapRow {
  key: string;
  pair: string;
  targetId: string;
  sobject: string;
  /** Missing for entries of an earlier version, which count as only matched */
  isWritten?: boolean;
  isLinked?: boolean;
}

type RegistryDb = Dexie & {
  runs: Table<MigrationRunSummary, string>;
  recipes: Table<SavedRecipe, string>;
  idmap: Table<IdMapRow, string>;
};

/**
 * Ids come with 15 or 18 characters depending on where they were read. Rows added to a package by hand have any text
 * as their Id, which stays as it is.
 */
function normalizeId(id: string) {
  return looksLikeId(id) ? to18(id) : id;
}

function getIdMapPair(sourceOrgId: string, targetOrgId: string) {
  return `${normalizeId(sourceOrgId)}|${normalizeId(targetOrgId)}`;
}

function getIdMapKey(pair: string, sourceId: string) {
  return `${pair}|${normalizeId(sourceId)}`;
}

let registry: { name: string; db: RegistryDb } | null = null;
let scopeTeardownRegistered = false;

/**
 * Logout, an account switch and account deletion all clear the local storage scope. The registry is closed with it:
 * it belongs to the departing user, and an open connection blocks deleting the database.
 */
function registerScopeTeardownOnce() {
  if (scopeTeardownRegistered) {
    return;
  }
  scopeTeardownRegistered = true;
  onLocalStorageScopeCleared(() => {
    registry?.db.close();
    registry = null;
  });
}

/** Migration data is scoped to the signed-in user by deriving every database name from the user's main database */
function getScopePrefix() {
  return `${getDexieDb().name}-mig`;
}

function getRegistry(): RegistryDb {
  registerScopeTeardownOnce();
  const name = `${getScopePrefix()}-index`;
  if (registry?.name !== name) {
    registry?.db.close();
    const db = new Dexie(name);
    db.version(1).stores({
      runs: 'id, updatedAt',
      recipes: 'id, updatedAt',
      idmap: 'key, pair',
    });
    // The first version stored Ids as they came. An entry that already has the 18 character key is the one that is kept.
    db.version(2).upgrade(async (transaction) => {
      const idmap = transaction.table<IdMapRow, string>('idmap');
      const outdated: { oldKey: string; row: IdMapRow }[] = [];
      await idmap.toCollection().each((row) => {
        const [sourceOrgId, targetOrgId, ...sourceId] = row.key.split('|');
        const pair = getIdMapPair(sourceOrgId, targetOrgId);
        const key = getIdMapKey(pair, sourceId.join('|'));
        if (key !== row.key) {
          outdated.push({ oldKey: row.key, row: { ...row, key, pair } });
        }
      });
      const existing = await idmap.bulkGet(outdated.map(({ row }) => row.key));
      await idmap.bulkPut(outdated.filter((_, i) => !existing[i]).map(({ row }) => row));
      await idmap.bulkDelete(outdated.map(({ oldKey }) => oldKey));
    });
    // Finds the source records that became a target record
    db.version(3).stores({ idmap: 'key, pair, [pair+targetId]' });
    registry = { name, db: db as RegistryDb };
  }
  return registry.db;
}

export function getRunDbName(runId: string) {
  return `${getScopePrefix()}-run-${runId}`;
}

export function newId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export async function listRuns(): Promise<MigrationRunSummary[]> {
  return getRegistry().runs.orderBy('updatedAt').reverse().toArray();
}

export async function getRunSummary(runId: string) {
  return getRegistry().runs.get(runId);
}

export async function saveRunSummary(summary: MigrationRunSummary) {
  await getRegistry().runs.put(summary);
}

export async function patchRunSummary(runId: string, patch: Partial<MigrationRunSummary>) {
  await getRegistry().runs.update(runId, { ...patch, updatedAt: Date.now() });
}

/** Granted or refused without a question in every browser but Firefox, which interrupts the user with one */
async function requestPersistence() {
  try {
    if (!/firefox/i.test(navigator.userAgent)) {
      await navigator.storage?.persist?.();
    }
  } catch {
    // The migration works the same without it
  }
}

/** Creates the database for a new run and lists it */
export async function createRun(
  recipe: MigrationRecipe,
  orgs: Pick<MigrationRunSummary, 'sourceOrgUniqueId' | 'sourceOrgLabel' | 'targetOrgUniqueId' | 'targetOrgLabel'>,
  /** The migration whose selection was edited to make this one */
  replaces?: LedgerRun['replaces'],
): Promise<{ runId: string; db: MigrationRunDb }> {
  // A migration that is half way holds what undo needs, so the browser is asked not to clear it when space runs low
  await requestPersistence();
  const runId = newId();
  const db = new MigrationRunDb(getRunDbName(runId));
  const run: LedgerRun = { ...createEmptyRun(runId, recipe), ...(replaces ? { replaces } : {}) };
  await db.initRun(run);
  await saveRunSummary({
    id: runId,
    name: recipe.name,
    ...orgs,
    phase: run.phase,
    status: run.status,
    counts: {},
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  });
  return { runId, db };
}

export function openRun(runId: string) {
  return new MigrationRunDb(getRunDbName(runId));
}

export type StoredRunStatus = Pick<MigrationRunSummary, 'phase' | 'status' | 'counts' | 'lookupFailures' | 'inFlight'>;

export function sumByState(records: Record<string, Partial<Record<RecordState, number>>>): MigrationRunSummary['counts'] {
  const counts: MigrationRunSummary['counts'] = {};
  Object.values(records).forEach((byState) => {
    (Object.entries(byState) as [RecordState, number][]).forEach(([state, count]) => {
      counts[state] = (counts[state] ?? 0) + count;
    });
  });
  return counts;
}

/** How far a migration got, from the migration itself: a crash leaves the list out of date. Null when its data is gone. */
export async function getStoredRunStatus(runId: string): Promise<StoredRunStatus | null> {
  const db = openRun(runId);
  try {
    const run = await db.findRun();
    if (!run) {
      return null;
    }
    const [records, inFlight] = await Promise.all([db.summarize(), countInFlight(db)]);
    return { phase: run.phase, status: run.status, counts: sumByState(records), lookupFailures: run.lookupFailures ?? 0, inFlight };
  } finally {
    db.close();
  }
}

export interface BlockingMigration {
  id: string;
  name: string;
  /** `unknown`: records were sent and nothing says yet what became of them. `stopped`: it still has records to write. */
  reason: 'running' | 'unknown' | 'stopped';
}

/** The objects a migration writes or has read. Null when that cannot be told. */
function getMigratedObjects({ recipe, stats }: Pick<LedgerRun, 'recipe' | 'stats'>): Set<string> | null {
  try {
    const sobjects = new Set([...getScopeObjects(recipe), ...Object.keys(stats ?? {})]);
    return sobjects.size ? sobjects : null;
  } catch {
    return null;
  }
}

/**
 * Another migration of the same objects that has to be over first. One that is writing to the same target org right now
 * always does, wherever its records come from. Between the same two orgs, so does one that could still write the same
 * records, or has without knowing it: nothing remembers those yet, so starting now could make duplicates. Of two that
 * have started, one that merely stopped does not hold up the other: what it wrote is known, and neither could go on.
 * Read from the migrations themselves, because a crash leaves the list out of date. Migrations in other browsers are
 * not seen. `onlyRunning` is for an undo, which has to stay possible next to one that stopped.
 */
export async function findBlockingMigration(
  {
    id: ownId,
    phase: ownPhase,
    sourceOrgId,
    targetOrgId,
    recipe,
    stats,
  }: Pick<LedgerRun, 'id' | 'phase' | 'sourceOrgId' | 'targetOrgId' | 'recipe' | 'stats'>,
  { onlyRunning = false }: { onlyRunning?: boolean } = {},
): Promise<BlockingMigration | null> {
  if (!targetOrgId) {
    return null;
  }
  const hasStarted = ownPhase === 'loading' || ownPhase === 'loaded';
  const ownObjects = getMigratedObjects({ recipe, stats });
  const writingRunIds = await listWritingRunIds();
  for (const { id } of await listRuns()) {
    if (id === ownId) {
      continue;
    }
    const db = openRun(id);
    try {
      const run = await db.getRun().catch(() => null);
      if (!run?.targetOrgId || run.phase === 'undone' || to15(run.targetOrgId) !== to15(targetOrgId)) {
        continue;
      }
      const objects = getMigratedObjects(run);
      if (ownObjects && objects && !Array.from(ownObjects).some((sobject) => objects.has(sobject))) {
        continue;
      }
      const { name, phase } = run;
      if (writingRunIds.has(id)) {
        return { id, name, reason: 'running' };
      }
      if (onlyRunning || !sourceOrgId || !run.sourceOrgId || to15(run.sourceOrgId) !== to15(sourceOrgId)) {
        continue;
      }
      if ((await db.listBatches('sent')).length || (await db.countRecords({ states: ['unknown'] }))) {
        return { id, name, reason: 'unknown' };
      }
      if (phase === 'loading' && !hasStarted) {
        return { id, name, reason: 'stopped' };
      }
    } finally {
      db.close();
    }
  }
  return null;
}

/**
 * Removes a run and every record it staged on this device, unless another tab is working on it. `check` can still refuse
 * by throwing, at a moment when no other tab can change the run any more.
 */
export async function deleteRun(runId: string, check?: () => Promise<void>) {
  const { acquired } = await withRunLock(runId, async () => {
    await check?.();
    await MigrationRunDb.delete(getRunDbName(runId));
    await getRegistry().runs.delete(runId);
  });
  if (!acquired) {
    throw new Error('This migration is running in another tab or window. Pause it there before you delete it.');
  }
}

export async function listRecipes(): Promise<SavedRecipe[]> {
  return getRegistry().recipes.orderBy('updatedAt').reverse().toArray();
}

export async function saveRecipe(recipe: MigrationRecipe, existingId?: string): Promise<SavedRecipe> {
  const now = Date.now();
  const existing = existingId ? await getRegistry().recipes.get(existingId) : undefined;
  const saved: SavedRecipe = {
    id: existing?.id ?? newId(),
    name: recipe.name,
    description: recipe.description,
    recipe,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await getRegistry().recipes.put(saved);
  return saved;
}

export async function deleteRecipe(id: string) {
  await getRegistry().recipes.delete(id);
}

function toIdMapEntry({ targetId, isWritten, isLinked }: IdMapRow): IdMapEntry {
  return { targetId, isWritten: !!isWritten, ...(isLinked ? { isLinked } : {}) };
}

/** Remembers which target record each source record became, so a later migration between the same orgs can find it */
export const idMapStore: IdMapStore = {
  async get(sourceOrgId, targetOrgId, sourceIds) {
    const pair = getIdMapPair(sourceOrgId, targetOrgId);
    const rows = await getRegistry().idmap.bulkGet(sourceIds.map((sourceId) => getIdMapKey(pair, sourceId)));
    return rows.map((row) => row?.targetId);
  },
  async getEntries(sourceOrgId, targetOrgId, sourceIds) {
    const pair = getIdMapPair(sourceOrgId, targetOrgId);
    const rows = await getRegistry().idmap.bulkGet(sourceIds.map((sourceId) => getIdMapKey(pair, sourceId)));
    return rows.map((row) => row && toIdMapEntry(row));
  },
  async getSources(sourceOrgId, targetOrgId, targetIds) {
    const pair = getIdMapPair(sourceOrgId, targetOrgId);
    // Stored with 15 or 18 characters, as they came
    const forms = Array.from(new Set(targetIds.flatMap((targetId) => [targetId, to15(targetId), normalizeId(to15(targetId))])));
    const db = getRegistry();
    // One lookup each, because `anyOf` walks through the index and takes seconds with many entries
    const rows = await db.transaction('r', db.idmap, () =>
      Promise.all(forms.map((targetId) => db.idmap.where('[pair+targetId]').equals([pair, targetId]).toArray())),
    );
    return rows.flat().map((row) => ({ sourceId: row.key.slice(pair.length + 1), ...toIdMapEntry(row) }));
  },
  async put(sourceOrgId, targetOrgId, rows) {
    const pair = getIdMapPair(sourceOrgId, targetOrgId);
    await getRegistry().idmap.bulkPut(
      rows.map(({ sourceId, targetId, sobject, isWritten = false, isLinked = false }) => ({
        key: getIdMapKey(pair, sourceId),
        pair,
        targetId,
        sobject,
        isWritten,
        isLinked,
      })),
    );
  },
  /** Entries go back to what they were before. A later migration may have replaced one since, which then has to stay. */
  async remove(sourceOrgId, targetOrgId, entries) {
    const db = getRegistry();
    const { idmap } = db;
    const pair = getIdMapPair(sourceOrgId, targetOrgId);
    const keys = entries.map(({ sourceId }) => getIdMapKey(pair, sourceId));
    await db.transaction('rw', idmap, async () => {
      const rows = await idmap.bulkGet(keys);
      const own = rows.flatMap((row, i) => (row && to15(row.targetId) === to15(entries[i].targetId) ? [{ row, ...entries[i] }] : []));
      await idmap.bulkDelete(own.filter(({ previousTargetId }) => !previousTargetId).map(({ row }) => row.key));
      await idmap.bulkPut(
        own.flatMap(({ row, previousTargetId, previousIsWritten = false, previousIsLinked = false }) =>
          previousTargetId ? [{ ...row, targetId: previousTargetId, isWritten: previousIsWritten, isLinked: previousIsLinked }] : [],
        ),
      );
    });
  },
};

/** Number of records remembered between two orgs */
export async function countIdMap(sourceOrgId: string, targetOrgId: string) {
  return getRegistry().idmap.where('pair').equals(getIdMapPair(sourceOrgId, targetOrgId)).count();
}

/** Object -> number of its records remembered between two orgs */
export async function countIdMapByObject(sourceOrgId: string, targetOrgId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  await getRegistry()
    .idmap.where('pair')
    .equals(getIdMapPair(sourceOrgId, targetOrgId))
    .each(({ sobject }) => {
      counts[sobject] = (counts[sobject] ?? 0) + 1;
    });
  return counts;
}

/** Every pair of orgs with remembered records */
export async function listIdMapPairs(): Promise<{ sourceOrgId: string; targetOrgId: string; count: number }[]> {
  const pairs = (await getRegistry().idmap.orderBy('pair').uniqueKeys()) as string[];
  return Promise.all(
    pairs.map(async (pair) => {
      const [sourceOrgId, targetOrgId] = pair.split('|');
      return { sourceOrgId, targetOrgId, count: await countIdMap(sourceOrgId, targetOrgId) };
    }),
  );
}

export async function clearIdMap(sourceOrgId: string, targetOrgId: string) {
  await getRegistry().idmap.where('pair').equals(getIdMapPair(sourceOrgId, targetOrgId)).delete();
}

/** Bytes used by every migration on this device, and the browser's quota */
export async function getStorageEstimate() {
  try {
    const { usage, quota } = (await navigator.storage?.estimate?.()) ?? {};
    return { usedBytes: usage ?? null, quotaBytes: quota ?? null };
  } catch {
    return { usedBytes: null, quotaBytes: null };
  }
}
