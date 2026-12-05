import type { IdMapStore, LedgerRun, MigrationRecipe, RecordState } from '@jetstream/data-migration-engine';
import { createEmptyRun } from '@jetstream/data-migration-engine';
import { getDexieDb, onLocalStorageScopeCleared } from '@jetstream/ui/db';
import Dexie, { type Table } from 'dexie';
import { MigrationRunDb } from './migration-run-db';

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

/** Creates the database for a new run and lists it */
export async function createRun(
  recipe: MigrationRecipe,
  orgs: Pick<MigrationRunSummary, 'sourceOrgUniqueId' | 'sourceOrgLabel' | 'targetOrgUniqueId' | 'targetOrgLabel'>,
): Promise<{ runId: string; db: MigrationRunDb }> {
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

/** Removes a run and every record it staged on this device */
export async function deleteRun(runId: string) {
  await MigrationRunDb.delete(getRunDbName(runId));
  await getRegistry().runs.delete(runId);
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
    const rows = await getRegistry().idmap.bulkGet(sourceIds.map((sourceId) => `${sourceOrgId}|${targetOrgId}|${sourceId}`));
    return rows.map((row) => row?.targetId);
  },
  async put(sourceOrgId, targetOrgId, rows) {
    const pair = `${sourceOrgId}|${targetOrgId}`;
    await getRegistry().idmap.bulkPut(
      rows.map(({ sourceId, targetId, sobject }) => ({ key: `${pair}|${sourceId}`, pair, targetId, sobject })),
    );
  },
};

export async function clearIdMap(sourceOrgId: string, targetOrgId: string) {
  await getRegistry().idmap.where('pair').equals(`${sourceOrgId}|${targetOrgId}`).delete();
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
