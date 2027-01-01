import type {
  Ledger,
  LedgerBatch,
  LedgerFilter,
  LedgerRecord,
  LedgerReference,
  LedgerRun,
  MigrationRecipe,
  RecordState,
  ReferenceState,
  SfRecord,
  StagingArea,
  StagingStore,
} from '@jetstream/data-migration-engine';
import { matchesLedgerFilter } from '@jetstream/data-migration-engine';
import { gzipDecode, gzipEncode } from '@jetstream/shared/utils';
import Dexie, { type Collection, type Table } from 'dexie';
import { isDatabaseGone, refuseToRecreate } from './database-gone';

/** Stored next to the ledger row so rows waiting for the patch pass can be found without reading every row */
type StoredRecord = LedgerRecord & { hasPatch?: 0 | 1 };

interface StoredChunk {
  key: string;
  area: StagingArea;
  name: string;
  chunk: number;
  bytes: number;
  data: Uint8Array;
}

const RUN_KEY = 'run';
const MIGRATION_GONE = 'This migration no longer exists on this device';
const KEY_PAGE_SIZE = 2000;

/** True when `recordKeys` can return rows the filter leaves out, because no index covers all of its conditions */
function needsRowCheck({ chunk, hasPendingPatch }: LedgerFilter) {
  return chunk !== undefined || !!hasPendingPatch;
}

function withPatchFlag<T extends Partial<LedgerRecord>>(row: T): T & { hasPatch?: 0 | 1 } {
  return 'pendingPatch' in row ? { ...row, hasPatch: row.pendingPatch?.length ? 1 : 0 } : row;
}

function stripPatchFlag(row: StoredRecord | undefined): LedgerRecord | undefined {
  if (!row) {
    return undefined;
  }
  const { hasPatch: _hasPatch, ...record } = row;
  return record;
}

const SETTLED_WRITE_STATES: RecordState[] = ['created', 'updated', 'unknown', 'undone', 'undoFailed'];

/** Records that were sent to the target and have no result stored yet, which their state does not show */
export async function countInFlight(ledger: Pick<Ledger, 'listBatches' | 'getRecords'>): Promise<number> {
  const batches = (await ledger.listBatches('sent')).filter(({ purpose }) => purpose === 'load');
  const sourceIds = Array.from(new Set(batches.flatMap((batch) => batch.sourceIds)));
  const records = sourceIds.length ? await ledger.getRecords(sourceIds) : [];
  return records.filter((record) => record && !SETTLED_WRITE_STATES.includes(record.state)).length;
}

/**
 * Everything one migration run keeps on the user's device, in one IndexedDB database: the ledger (one row per
 * record, reference and batch) and the staged record data as gzip chunks. One database per run means deleting a run
 * is deleting a database, and a very large run never slows the main app database down.
 */
export class MigrationRunDb implements Ledger, StagingStore {
  private db: Dexie & {
    records: Table<StoredRecord, string>;
    references: Table<LedgerReference, string>;
    batches: Table<LedgerBatch, string>;
    run: Table<LedgerRun & { key: string }, string>;
    chunks: Table<StoredChunk, string>;
  };

  /** Without `mayCreate` a database that does not exist, or was deleted, is not made again. It would only be empty. */
  constructor(
    public readonly name: string,
    { mayCreate = true }: { mayCreate?: boolean } = {},
  ) {
    const db = new Dexie(name);
    db.version(1).stores({
      records: 'sourceId, [sobject+state], [sobject+chunk], [sobject+hasPatch], state',
      references: 'sourceId, [sobject+state], sobject',
      batches: 'id, state',
      run: 'key',
      chunks: 'key, [area+name]',
    });
    refuseToRecreate(db, { mayCreate, message: MIGRATION_GONE });
    this.db = db as typeof this.db;
  }

  close() {
    this.db.close();
  }

  static delete(name: string) {
    return Dexie.delete(name);
  }

  /* ---------------------------------------------------- run ---------------------------------------------------- */

  async initRun(run: LedgerRun) {
    if (!(await this.db.run.get(RUN_KEY))) {
      await this.db.run.put({ ...run, key: RUN_KEY });
    }
  }

  /** Undefined when the data of the migration is gone, which leaves its entry in the list */
  async findRun(): Promise<LedgerRun | undefined> {
    return this.db.run.get(RUN_KEY).catch((ex) => {
      if (isDatabaseGone(ex)) {
        return undefined;
      }
      throw ex;
    });
  }

  async getRun(): Promise<LedgerRun> {
    const run = await this.findRun();
    if (!run) {
      throw new Error(MIGRATION_GONE);
    }
    return run;
  }

  async patchRun(patch: Partial<LedgerRun>): Promise<LedgerRun> {
    return this.db.transaction('rw', this.db.run, async () => {
      const run = { ...(await this.getRun()), ...patch, updatedAt: Date.now(), key: RUN_KEY };
      await this.db.run.put(run);
      return run;
    });
  }

  /**
   * Saves a change to the recipe on top of whatever is stored right now, and raises its revision. Another tab may
   * have saved since this one read the recipe, so the change is never applied to a copy held in memory.
   * Once writing has started the new settings were not reviewed yet, which the next load insists on.
   */
  async updateRecipe(change: (current: MigrationRecipe) => MigrationRecipe): Promise<LedgerRun> {
    return this.db.transaction('rw', this.db.run, async () => {
      const current = await this.getRun();
      const recipe = change(current.recipe);
      const isChanged = JSON.stringify(recipe) !== JSON.stringify(current.recipe);
      return this.patchRun({
        recipe,
        name: recipe.name,
        recipeRevision: (current.recipeRevision ?? 0) + 1,
        ...((current.phase === 'loading' || current.phase === 'loaded') && isChanged ? { needsReview: true } : {}),
      });
    });
  }

  /* -------------------------------------------------- records -------------------------------------------------- */

  async putRecords(rows: LedgerRecord[]) {
    await this.db.records.bulkPut(rows.map(withPatchFlag));
  }

  async commitStaged(rows: LedgerRecord[], references: LedgerReference[], patch: Partial<LedgerRun>) {
    await this.db.transaction('rw', this.db.records, this.db.references, this.db.run, async () => {
      await this.putRecords(rows);
      await this.putReferences(references);
      await this.patchRun(patch);
    });
  }

  async getRecords(sourceIds: string[]) {
    return (await this.db.records.bulkGet(sourceIds)).map(stripPatchFlag);
  }

  async updateRecords(changes: { sourceId: string; patch: Partial<LedgerRecord> }[]) {
    if (!changes.length) {
      return;
    }
    await this.db.transaction('rw', this.db.records, async () => {
      const rows = await this.db.records.bulkGet(changes.map(({ sourceId }) => sourceId));
      const updated: StoredRecord[] = [];
      changes.forEach(({ patch }, i) => {
        const row = rows[i];
        if (row) {
          updated.push(withPatchFlag({ ...row, ...patch }));
        }
      });
      await this.db.records.bulkPut(updated);
    });
  }

  /** One exact lookup per state: IndexedDB answers those at once, while `anyOf` goes through the records one by one */
  private recordRanges({ sobject, states, chunk, hasPendingPatch }: LedgerFilter): Collection<StoredRecord, string>[] {
    const { records } = this.db;
    if (sobject && chunk !== undefined) {
      return [records.where('[sobject+chunk]').equals([sobject, chunk])];
    }
    if (sobject && hasPendingPatch) {
      return [records.where('[sobject+hasPatch]').equals([sobject, 1])];
    }
    if (states) {
      return Array.from(new Set(states))
        .sort()
        .map((state) => (sobject ? records.where('[sobject+state]').equals([sobject, state]) : records.where('state').equals(state)));
    }
    if (sobject) {
      return [records.where('[sobject+state]').between([sobject, Dexie.minKey], [sobject, Dexie.maxKey])];
    }
    return [records.toCollection()];
  }

  /** In one transaction, so a record that changes its state meanwhile is neither missed nor found twice */
  private readRanges<T>(filter: LedgerFilter, read: (range: Collection<StoredRecord, string>) => PromiseLike<T>): Promise<T[]> {
    return this.db.transaction('r', this.db.records, () => Promise.all(this.recordRanges(filter).map(read)));
  }

  private async recordKeys(filter: LedgerFilter): Promise<string[]> {
    return (await this.readRanges(filter, (range) => range.primaryKeys())).flat();
  }

  /** The keys are read first, so rows changed by the callback are neither skipped nor visited twice */
  async iterateRecords(filter: LedgerFilter, onPage: (rows: LedgerRecord[]) => Promise<void>, pageSize = KEY_PAGE_SIZE) {
    const keys = await this.recordKeys(filter);
    for (let i = 0; i < keys.length; i += pageSize) {
      const rows = (await this.db.records.bulkGet(keys.slice(i, i + pageSize)))
        .map(stripPatchFlag)
        .filter((row): row is LedgerRecord => !!row && matchesLedgerFilter(row, filter));
      if (rows.length) {
        await onPage(rows);
      }
    }
  }

  async countRecords(filter: LedgerFilter) {
    if (!needsRowCheck(filter)) {
      return (await this.readRanges(filter, (range) => range.count())).reduce((total, count) => total + count, 0);
    }
    let count = 0;
    await this.iterateRecords(filter, async (rows) => {
      count += rows.length;
    });
    return count;
  }

  async summarize() {
    const output: Record<string, Partial<Record<RecordState, number>>> = {};
    await this.db.records.orderBy('[sobject+state]').eachUniqueKey((key) => {
      const [sobject, state] = key as unknown as [string, RecordState];
      output[sobject] = output[sobject] ?? {};
      output[sobject][state] = 0;
    });
    for (const sobject of Object.keys(output)) {
      for (const state of Object.keys(output[sobject]) as RecordState[]) {
        output[sobject][state] = await this.db.records.where('[sobject+state]').equals([sobject, state]).count();
      }
    }
    return output;
  }

  /** One page of rows for a grid */
  async getRecordPage(filter: LedgerFilter, offset: number, limit: number): Promise<LedgerRecord[]> {
    const keys = await this.recordKeys(filter);
    const readRows = async (start: number, end: number) =>
      (await this.db.records.bulkGet(keys.slice(start, end)))
        .map(stripPatchFlag)
        .filter((row): row is LedgerRecord => !!row && matchesLedgerFilter(row, filter));
    if (!needsRowCheck(filter)) {
      return readRows(offset, offset + limit);
    }
    // The index alone does not decide which rows belong, so the position of a page is only known by going through them
    const rows: LedgerRecord[] = [];
    for (let i = 0; i < keys.length && rows.length < offset + limit; i += KEY_PAGE_SIZE) {
      rows.push(...(await readRows(i, i + KEY_PAGE_SIZE)));
    }
    return rows.slice(offset, offset + limit);
  }

  /* ------------------------------------------------- references ------------------------------------------------ */

  async putReferences(rows: LedgerReference[]) {
    await this.db.references.bulkPut(rows);
  }

  async getReferences(sourceIds: string[]) {
    return this.db.references.bulkGet(sourceIds);
  }

  async deleteReferences(sourceIds: string[]) {
    await this.db.references.bulkDelete(sourceIds);
  }

  async iterateReferences(
    filter: { sobject?: string; states?: ReferenceState[] },
    onPage: (rows: LedgerReference[]) => Promise<void>,
    pageSize = KEY_PAGE_SIZE,
  ) {
    const collection = filter.sobject ? this.db.references.where('sobject').equals(filter.sobject) : this.db.references.toCollection();
    const keys = await collection.primaryKeys();
    for (let i = 0; i < keys.length; i += pageSize) {
      const rows = (await this.db.references.bulkGet(keys.slice(i, i + pageSize))).filter(
        (row): row is LedgerReference => !!row && (!filter.states || filter.states.includes(row.state)),
      );
      if (rows.length) {
        await onPage(rows);
      }
    }
  }

  async listReferenceObjects() {
    const output: Record<string, Partial<Record<ReferenceState, number>>> = {};
    const keys = (await this.db.references.orderBy('[sobject+state]').uniqueKeys()) as unknown as [string, ReferenceState][];
    for (const [sobject, state] of keys) {
      output[sobject] = output[sobject] ?? {};
      output[sobject][state] = await this.db.references.where('[sobject+state]').equals([sobject, state]).count();
    }
    return output;
  }

  /* -------------------------------------------------- batches -------------------------------------------------- */

  async putBatch(batch: LedgerBatch) {
    await this.db.batches.put(batch);
  }

  async commitBatch(batch: LedgerBatch, changes: { sourceId: string; patch: Partial<LedgerRecord> }[]) {
    await this.db.transaction('rw', this.db.records, this.db.batches, async () => {
      await this.updateRecords(changes);
      await this.db.batches.put(batch);
    });
  }

  async listBatches(state: LedgerBatch['state']) {
    return this.db.batches.where('state').equals(state).toArray();
  }

  /* -------------------------------------------------- staging -------------------------------------------------- */

  private chunkKey(area: StagingArea, name: string, chunk: number) {
    return `${area}/${name}/${chunk}`;
  }

  async writeChunk(area: StagingArea, name: string, chunk: number, records: SfRecord[]) {
    const data = await gzipEncode(records);
    await this.db.chunks.put({ key: this.chunkKey(area, name, chunk), area, name, chunk, bytes: data.byteLength, data });
  }

  async readChunk(area: StagingArea, name: string, chunk: number): Promise<SfRecord[]> {
    const stored = await this.db.chunks.get(this.chunkKey(area, name, chunk));
    if (!stored) {
      throw new Error(`Staged data is missing (${area}/${name}/${chunk})`);
    }
    return gzipDecode<SfRecord[]>(stored.data);
  }

  async listChunks(area: StagingArea, name: string) {
    const keys = await this.db.chunks.where('[area+name]').equals([area, name]).primaryKeys();
    return keys.map((key) => Number(key.slice(key.lastIndexOf('/') + 1))).sort((chunkA, chunkB) => chunkA - chunkB);
  }

  async deleteChunk(area: StagingArea, name: string, chunk: number) {
    await this.db.chunks.delete(this.chunkKey(area, name, chunk));
  }

  async deleteAll() {
    this.db.close();
    await Dexie.delete(this.name);
  }
}
