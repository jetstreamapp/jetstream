import type { IdMapStore, LedgerRun, MigrationRecipe, RecordState } from '@jetstream/data-migration-engine';
import { createEmptyRun, looksLikeId, to15, to18 } from '@jetstream/data-migration-engine';
import { getDexieDb, onLocalStorageScopeCleared } from '@jetstream/ui/db';
import Dexie, { type Table } from 'dexie';
import { MigrationRunDb } from './migration-run-db';
import { withRunLock } from './run-lock';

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
): Promise<{ runId: string; db: MigrationRunDb }> {
  // A migration that is half way holds what undo needs, so the browser is asked not to clear it when space runs low
  await requestPersistence();
  const runId = newId();
  const db = new MigrationRunDb(getRunDbName(runId));
  const run = createEmptyRun(runId, recipe);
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

/** Removes a run and every record it staged on this device, unless another tab is working on it */
export async function deleteRun(runId: string) {
  const { acquired } = await withRunLock(runId, async () => {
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

/** Remembers which target record each source record became, so a later migration between the same orgs can find it */
export const idMapStore: IdMapStore = {
  async get(sourceOrgId, targetOrgId, sourceIds) {
    const pair = getIdMapPair(sourceOrgId, targetOrgId);
    const rows = await getRegistry().idmap.bulkGet(sourceIds.map((sourceId) => getIdMapKey(pair, sourceId)));
    return rows.map((row) => row?.targetId);
  },
  async put(sourceOrgId, targetOrgId, rows) {
    const pair = getIdMapPair(sourceOrgId, targetOrgId);
    await getRegistry().idmap.bulkPut(
      rows.map(({ sourceId, targetId, sobject }) => ({ key: getIdMapKey(pair, sourceId), pair, targetId, sobject })),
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
      const own = rows.flatMap((row, i) =>
        row && to15(row.targetId) === to15(entries[i].targetId) ? [{ row, previousTargetId: entries[i].previousTargetId }] : [],
      );
      await idmap.bulkDelete(own.filter(({ previousTargetId }) => !previousTargetId).map(({ row }) => row.key));
      await idmap.bulkPut(own.flatMap(({ row, previousTargetId }) => (previousTargetId ? [{ ...row, targetId: previousTargetId }] : [])));
    });
  },
};

/** Number of records remembered between two orgs */
export async function countIdMap(sourceOrgId: string, targetOrgId: string) {
  return getRegistry().idmap.where('pair').equals(getIdMapPair(sourceOrgId, targetOrgId)).count();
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
