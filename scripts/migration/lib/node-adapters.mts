import type {
  IdMapPut,
  IdMapRemoval,
  IdMapRun,
  LedgerBatch,
  LedgerRecord,
  LedgerReference,
  LedgerRun,
  MigrationRecipe,
  SfRecord,
  StagingArea,
  StagingStore,
  StoredWrite,
} from '@jetstream/data-migration-engine';
import { MemoryIdMapStore, MemoryLedger } from '@jetstream/data-migration-engine';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

/** Staging on the local disk: one gzip file per chunk, as the browser adapters do */
export class FsStagingStore implements StagingStore {
  constructor(private root: string) {
    mkdirSync(root, { recursive: true });
  }

  private dir(area: StagingArea, name: string) {
    return join(this.root, area, name);
  }

  async writeChunk(area: StagingArea, name: string, chunk: number, records: SfRecord[]) {
    mkdirSync(this.dir(area, name), { recursive: true });
    const file = join(this.dir(area, name), `${chunk}.json.gz`);
    writeFileSync(`${file}.tmp`, gzipSync(JSON.stringify(records)));
    renameSync(`${file}.tmp`, file);
  }

  async readChunk(area: StagingArea, name: string, chunk: number): Promise<SfRecord[]> {
    return JSON.parse(gunzipSync(readFileSync(join(this.dir(area, name), `${chunk}.json.gz`))).toString('utf8'));
  }

  async listChunks(area: StagingArea, name: string) {
    if (!existsSync(this.dir(area, name))) {
      return [];
    }
    return readdirSync(this.dir(area, name))
      .filter((file) => file.endsWith('.json.gz'))
      .map((file) => Number(file.split('.')[0]))
      .sort((chunkA, chunkB) => chunkA - chunkB);
  }

  async deleteChunk(area: StagingArea, name: string, chunk: number) {
    rmSync(join(this.dir(area, name), `${chunk}.json.gz`), { force: true });
  }

  async deleteAll() {
    rmSync(this.root, { recursive: true, force: true });
  }
}

interface LedgerSnapshot {
  run: LedgerRun;
  records: LedgerRecord[];
  references: LedgerReference[];
  batches: LedgerBatch[];
}

/**
 * The in-memory ledger, written to one file after every batch and every checkpoint. Good enough to prove resume
 * from a script; the app uses IndexedDB.
 */
export class FileLedger extends MemoryLedger {
  constructor(
    private file: string,
    runId: string,
    recipe?: MigrationRecipe,
  ) {
    super(runId, recipe);
    if (existsSync(file)) {
      const snapshot: LedgerSnapshot = JSON.parse(readFileSync(file, 'utf8'));
      this.run = snapshot.run;
      snapshot.records.forEach((row) => this.records.set(row.sourceId, row));
      snapshot.references.forEach((row) => this.references.set(row.sourceId, row));
      snapshot.batches.forEach((batch) => this.batches.set(batch.id, batch));
    }
  }

  save() {
    const snapshot: LedgerSnapshot = {
      run: this.run,
      records: Array.from(this.records.values()),
      references: Array.from(this.references.values()),
      batches: Array.from(this.batches.values()),
    };
    writeFileSync(`${this.file}.tmp`, JSON.stringify(snapshot));
    renameSync(`${this.file}.tmp`, this.file);
  }

  override async putBatch(batch: LedgerBatch) {
    await super.putBatch(batch);
    this.save();
  }

  override async patchRun(patch: Partial<LedgerRun>) {
    const run = await super.patchRun(patch);
    this.save();
    return run;
  }
}

interface IdMapSnapshot {
  map: [string, string][];
  written: string[];
  linked: string[];
  chosen: string[];
  log: StoredWrite[];
}

/**
 * What earlier runs wrote, in one file next to the folders of the runs. A run counts as deleted once its folder is.
 * Two processes that write at the same time would lose each other's entries.
 */
export class FileIdMapStore extends MemoryIdMapStore {
  constructor(private runsDir: string) {
    super();
    if (existsSync(this.file)) {
      const snapshot: IdMapSnapshot = JSON.parse(readFileSync(this.file, 'utf8'));
      this.map = new Map(snapshot.map);
      this.written = new Set(snapshot.written);
      this.linked = new Set(snapshot.linked);
      this.chosen = new Set(snapshot.chosen);
      this.log = new Map(snapshot.log.map((row) => [row.key, row]));
    }
  }

  private get file() {
    return join(this.runsDir, 'id-map.json');
  }

  protected override isRunStored(runId: string) {
    return !!runId && existsSync(join(this.runsDir, runId));
  }

  private save() {
    const snapshot: IdMapSnapshot = {
      map: Array.from(this.map),
      written: Array.from(this.written),
      linked: Array.from(this.linked),
      chosen: Array.from(this.chosen),
      log: Array.from(this.log.values()),
    };
    writeFileSync(`${this.file}.tmp`, JSON.stringify(snapshot));
    renameSync(`${this.file}.tmp`, this.file);
  }

  override async put(sourceOrgId: string, targetOrgId: string, rows: IdMapPut[], run?: IdMapRun) {
    await super.put(sourceOrgId, targetOrgId, rows, run);
    this.save();
  }

  override async remove(sourceOrgId: string, targetOrgId: string, entries: IdMapRemoval[], runId?: string) {
    await super.remove(sourceOrgId, targetOrgId, entries, runId);
    this.save();
  }
}
