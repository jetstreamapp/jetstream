import { DEFAULT_RUN_OPTIONS, DEFAULT_USER_POLICY } from '../recipe';
import type {
  IdMapStore,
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
} from '../types';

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
    loadedObjects: [],
    patchedObjects: [],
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
  if (filter.batchId && row.batchId !== filter.batchId) {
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

  async listBatches(state: LedgerBatch['state']) {
    return Array.from(this.batches.values()).filter((batch) => batch.state === state);
  }

  async getBatch(id: string) {
    return this.batches.get(id);
  }

  async getRun() {
    return { ...this.run };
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

  async usage() {
    let usedBytes = 0;
    this.chunks.forEach((value) => {
      usedBytes += value.length;
    });
    return { usedBytes, quotaBytes: null };
  }

  async deleteAll() {
    this.chunks.clear();
  }
}

export class MemoryIdMapStore implements IdMapStore {
  map = new Map<string, string>();

  async get(sourceOrgId: string, targetOrgId: string, sourceIds: string[]) {
    return sourceIds.map((sourceId) => this.map.get(`${sourceOrgId}|${targetOrgId}|${sourceId}`));
  }

  async put(sourceOrgId: string, targetOrgId: string, rows: { sourceId: string; targetId: string; sobject: string }[]) {
    rows.forEach(({ sourceId, targetId }) => this.map.set(`${sourceOrgId}|${targetOrgId}|${sourceId}`, targetId));
  }
}
