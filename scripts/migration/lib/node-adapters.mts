import type {
  LedgerBatch,
  LedgerRecord,
  LedgerReference,
  LedgerRun,
  MigrationRecipe,
  SfRecord,
  StagingArea,
  StagingStore,
} from '@jetstream/data-migration-engine';
import { MemoryLedger } from '@jetstream/data-migration-engine';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

  async usage() {
    let usedBytes = 0;
    const walk = (dir: string) => {
      readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
        if (entry.isDirectory()) {
          walk(join(dir, entry.name));
        } else {
          usedBytes += statSync(join(dir, entry.name)).size;
        }
      });
    };
    walk(this.root);
    return { usedBytes, quotaBytes: null };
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
