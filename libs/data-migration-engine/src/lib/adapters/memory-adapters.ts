import { DEFAULT_RUN_OPTIONS, DEFAULT_USER_POLICY } from '../recipe';
import { to15 } from '../soql';
import type {
  IdMapEntry,
  IdMapPut,
  IdMapRemoval,
  IdMapRun,
  IdMapStore,
  Ledger,
  LedgerBatch,
  LedgerFilter,
  LedgerRecord,
  LedgerReference,
  LedgerRun,
  LoggedWrite,
  MigrationRecipe,
  RecordState,
  ReferenceState,
  ServerMs,
  SfRecord,
  StagingArea,
  StagingStore,
} from '../types';
import {
  getFormerOwners,
  getHistoryKey,
  type HistoryChanges,
  isWriteOfOther,
  planHistoryPut,
  planHistoryRemoval,
  type StoredWrite,
} from '../write-log';

export function createEmptyRun(id: string, recipe: MigrationRecipe): LedgerRun {
  const now = Date.now();
  return {
    id,
    name: recipe.name,
    recipe,
    sourceOrgId: null,
    targetOrgId: null,
    phase: 'new',
    status: 'idle',
    extract: { nodesDone: [], closureRounds: 0, done: false },
    stats: {},
    createdAt: now,
    updatedAt: now,
  };
}

export function matchesLedgerFilter(row: LedgerRecord, filter: LedgerFilter) {
  if (filter.sobject && row.sobject !== filter.sobject) {
    return false;
  }
  if (filter.states && !filter.states.includes(row.state)) {
    return false;
  }
  if (filter.chunk !== undefined && row.chunk !== filter.chunk) {
    return false;
  }
  if (filter.hasPendingPatch && !row.pendingPatch?.length) {
    return false;
  }
  return true;
}

/** Ledger held in memory. Used by tests and by headless runs, where a restart starts over anyway. */
export class MemoryLedger implements Ledger {
  records = new Map<string, LedgerRecord>();
  references = new Map<string, LedgerReference>();
  batches = new Map<string, LedgerBatch>();
  run: LedgerRun;

  constructor(runId: string, recipe?: MigrationRecipe) {
    this.run = createEmptyRun(
      runId,
      recipe ?? {
        schemaVersion: 1,
        id: runId,
        name: runId,
        roots: [],
        objects: {},
        references: {},
        users: DEFAULT_USER_POLICY,
        options: DEFAULT_RUN_OPTIONS,
      },
    );
  }

  async putRecords(rows: LedgerRecord[]) {
    rows.forEach((row) => this.records.set(row.sourceId, { ...row }));
  }

  async commitStaged(rows: LedgerRecord[], references: LedgerReference[], patch: Partial<LedgerRun>) {
    await this.putRecords(rows);
    await this.putReferences(references);
    await this.patchRun(patch);
  }

  async getRecords(sourceIds: string[]) {
    return sourceIds.map((sourceId) => {
      const row = this.records.get(sourceId);
      return row ? { ...row } : undefined;
    });
  }

  async updateRecords(changes: { sourceId: string; patch: Partial<LedgerRecord> }[]) {
    changes.forEach(({ sourceId, patch }) => {
      const row = this.records.get(sourceId);
      if (row) {
        this.records.set(sourceId, { ...row, ...patch });
      }
    });
  }

  async iterateRecords(filter: LedgerFilter, onPage: (rows: LedgerRecord[]) => Promise<void>, pageSize = 2000) {
    const snapshot = Array.from(this.records.values())
      .filter((row) => matchesLedgerFilter(row, filter))
      .map((row) => ({ ...row }));
    for (let i = 0; i < snapshot.length; i += pageSize) {
      await onPage(snapshot.slice(i, i + pageSize));
    }
  }

  async countRecords(filter: LedgerFilter) {
    let count = 0;
    this.records.forEach((row) => {
      if (matchesLedgerFilter(row, filter)) {
        count++;
      }
    });
    return count;
  }

  async summarize() {
    const output: Record<string, Partial<Record<RecordState, number>>> = {};
    this.records.forEach(({ sobject, state }) => {
      output[sobject] = output[sobject] ?? {};
      output[sobject][state] = (output[sobject][state] ?? 0) + 1;
    });
    return output;
  }

  async putReferences(rows: LedgerReference[]) {
    rows.forEach((row) => this.references.set(row.sourceId, { ...row }));
  }

  async getReferences(sourceIds: string[]) {
    return sourceIds.map((sourceId) => {
      const row = this.references.get(sourceId);
      return row ? { ...row } : undefined;
    });
  }

  async deleteReferences(sourceIds: string[]) {
    sourceIds.forEach((sourceId) => this.references.delete(sourceId));
  }

  async iterateReferences(
    filter: { sobject?: string; states?: ReferenceState[] },
    onPage: (rows: LedgerReference[]) => Promise<void>,
    pageSize = 2000,
  ) {
    const snapshot = Array.from(this.references.values())
      .filter((row) => (!filter.sobject || row.sobject === filter.sobject) && (!filter.states || filter.states.includes(row.state)))
      .map((row) => ({ ...row }));
    for (let i = 0; i < snapshot.length; i += pageSize) {
      await onPage(snapshot.slice(i, i + pageSize));
    }
  }

  async listReferenceObjects() {
    const output: Record<string, Partial<Record<ReferenceState, number>>> = {};
    this.references.forEach(({ sobject, state }) => {
      output[sobject] = output[sobject] ?? {};
      output[sobject][state] = (output[sobject][state] ?? 0) + 1;
    });
    return output;
  }

  async putBatch(batch: LedgerBatch) {
    this.batches.set(batch.id, { ...batch });
  }

  async commitBatch(batch: LedgerBatch, changes: { sourceId: string; patch: Partial<LedgerRecord> }[]) {
    await this.updateRecords(changes);
    await this.putBatch(batch);
  }

  async listBatches(state: LedgerBatch['state']) {
    return Array.from(this.batches.values()).filter((batch) => batch.state === state);
  }

  async getRun() {
    return { ...this.run };
  }

  /** Settings that change once writing has started have to be reviewed before more is written */
  async updateRecipe(change: (current: MigrationRecipe) => MigrationRecipe) {
    const { recipe: current, recipeRevision = 0, phase } = this.run;
    const recipe = change(current);
    const hasChanged = JSON.stringify(recipe) !== JSON.stringify(current);
    return this.patchRun({
      recipe,
      name: recipe.name,
      recipeRevision: recipeRevision + 1,
      ...(hasChanged && (phase === 'loading' || phase === 'loaded') ? { needsReview: true } : {}),
    });
  }

  async patchRun(patch: Partial<LedgerRun>) {
    this.run = { ...this.run, ...patch, updatedAt: Date.now() };
    return { ...this.run };
  }
}

export class MemoryStagingStore implements StagingStore {
  chunks = new Map<string, string>();

  private key(area: StagingArea, name: string, chunk: number) {
    return `${area}/${name}/${chunk}`;
  }

  async writeChunk(area: StagingArea, name: string, chunk: number, records: SfRecord[]) {
    this.chunks.set(this.key(area, name, chunk), JSON.stringify(records));
  }

  async readChunk(area: StagingArea, name: string, chunk: number): Promise<SfRecord[]> {
    const value = this.chunks.get(this.key(area, name, chunk));
    if (value === undefined) {
      throw new Error(`Staged data is missing (${area}/${name}/${chunk})`);
    }
    return JSON.parse(value);
  }

  async listChunks(area: StagingArea, name: string) {
    const prefix = `${area}/${name}/`;
    return Array.from(this.chunks.keys())
      .filter((key) => key.startsWith(prefix))
      .map((key) => Number(key.slice(prefix.length)))
      .sort((chunkA, chunkB) => chunkA - chunkB);
  }

  async deleteChunk(area: StagingArea, name: string, chunk: number) {
    this.chunks.delete(this.key(area, name, chunk));
  }

  async deleteAll() {
    this.chunks.clear();
  }
}

export class MemoryIdMapStore implements IdMapStore {
  map = new Map<string, string>();
  /** Keys of the entries that a migration inserted or updated */
  written = new Set<string>();
  linked = new Set<string>();
  chosen = new Set<string>();
  log = new Map<string, StoredWrite>();

  /** Whether the data of a run is still there, so it can be undone */
  protected isRunStored(runId: string) {
    return !!runId;
  }

  private getEntry(key: string): IdMapEntry | undefined {
    const targetId = this.map.get(key);
    return targetId
      ? { targetId, isWritten: this.written.has(key), isLinked: this.linked.has(key), isChosen: this.chosen.has(key) }
      : undefined;
  }

  private setEntry(key: string, entry: IdMapEntry | null) {
    const flags: [Set<string>, boolean | undefined][] = [
      [this.written, entry?.isWritten],
      [this.linked, entry?.isLinked],
      [this.chosen, entry?.isChosen],
    ];
    flags.forEach(([keys, isSet]) => (isSet ? keys.add(key) : keys.delete(key)));
    if (entry) {
      this.map.set(key, entry.targetId);
    } else {
      this.map.delete(key);
    }
  }

  private getState(sourceOrgId: string, targetOrgId: string, rows: { sourceId: string; targetId: string }[]) {
    const pair = `${sourceOrgId}|${targetOrgId}`;
    const sourceKeys = new Set(rows.map(({ sourceId }) => getHistoryKey(sourceId)));
    const targetKeys = new Set(rows.map(({ targetId }) => to15(targetId)));
    return {
      pair,
      entries: rows.map(({ sourceId }) => this.getEntry(`${pair}|${sourceId}`)),
      log: Array.from(this.log.values()).filter(
        (row) =>
          (row.pair === pair && sourceKeys.has(row.sourceKey)) || (targetKeys.has(row.targetKey) && row.pair.endsWith(`|${targetOrgId}`)),
      ),
    };
  }

  private apply(pair: string, rows: { sourceId: string }[], { entries, put, deletedKeys }: HistoryChanges) {
    entries.forEach((entry, i) => entry !== undefined && this.setEntry(`${pair}|${rows[i].sourceId}`, entry));
    put.forEach((row) => this.log.set(row.key, row));
    deletedKeys.forEach((key) => this.log.delete(key));
  }

  async get(sourceOrgId: string, targetOrgId: string, sourceIds: string[]) {
    return sourceIds.map((sourceId) => this.map.get(`${sourceOrgId}|${targetOrgId}|${sourceId}`));
  }

  async getEntries(sourceOrgId: string, targetOrgId: string, sourceIds: string[]) {
    return sourceIds.map((sourceId) => this.getEntry(`${sourceOrgId}|${targetOrgId}|${sourceId}`));
  }

  async getSources(sourceOrgId: string, targetOrgId: string, targetIds: string[]) {
    const pair = `${sourceOrgId}|${targetOrgId}`;
    const wanted = new Set(targetIds.map(to15));
    const current = Array.from(this.map.keys()).flatMap((key) => {
      const entry = key.startsWith(`${pair}|`) ? this.getEntry(key) : undefined;
      return entry && wanted.has(to15(entry.targetId)) ? [{ sourceId: key.slice(pair.length + 1), ...entry }] : [];
    });
    const log = Array.from(this.log.values()).filter((row) => row.pair === pair && wanted.has(row.targetKey));
    return [...current, ...getFormerOwners(log, current)];
  }

  async getHistory(sourceOrgId: string, targetOrgId: string, sourceIds: string[]): Promise<LoggedWrite[]> {
    const wanted = new Set(sourceIds.map(getHistoryKey));
    return Array.from(this.log.values()).filter((row) => row.pair === `${sourceOrgId}|${targetOrgId}` && wanted.has(row.sourceKey));
  }

  async getWrites(targetOrgId: string, targetIds: string[]): Promise<LoggedWrite[]> {
    const wanted = new Set(targetIds.map(to15));
    return Array.from(this.log.values())
      .filter((row) => wanted.has(row.targetKey) && row.pair.endsWith(`|${targetOrgId}`))
      .map((row) => (this.isRunStored(row.runId) ? row : { ...row, runId: '' }));
  }

  async getWritesOfOthers(targetOrgId: string, runId: string, since: ServerMs | undefined): Promise<LoggedWrite[]> {
    return Array.from(this.log.values())
      .filter((row) => row.pair.endsWith(`|${targetOrgId}`) && isWriteOfOther(row, runId, since))
      .map((row) => (this.isRunStored(row.runId) ? row : { ...row, runId: '' }));
  }

  async put(sourceOrgId: string, targetOrgId: string, rows: IdMapPut[], run?: IdMapRun) {
    const state = this.getState(sourceOrgId, targetOrgId, rows);
    this.apply(
      state.pair,
      rows,
      planHistoryPut(rows, state, run, (runId) => this.isRunStored(runId)),
    );
  }

  async remove(sourceOrgId: string, targetOrgId: string, entries: IdMapRemoval[], runId?: string) {
    const state = this.getState(sourceOrgId, targetOrgId, entries);
    this.apply(state.pair, entries, planHistoryRemoval(entries, state, runId));
  }
}
