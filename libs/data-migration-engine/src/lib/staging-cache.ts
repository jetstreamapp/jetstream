import type { SfRecord, StagingArea, StagingStore } from './types';

/** Records are visited in the order they are stored, so a group of them is in one chunk, or in two that follow each other */
const CHUNKS_KEPT = 2;

/**
 * Keeps the source chunks that were read last decoded. Reading one means unpacking up to 2,000 records, and records
 * are handled 200 at a time.
 *
 * Made for one stage and gone with it: only the run that holds the lock changes what is stored, and then through this
 * same store. The records are shared by everyone who reads them, so nobody may change them.
 */
export function withDecodedChunks(staging: StagingStore): StagingStore {
  const decoded = new Map<string, Promise<SfRecord[]>>();
  const getKey = (area: StagingArea, name: string, chunk: number) => `${area}/${name}/${chunk}`;

  async function readChunk(area: StagingArea, name: string, chunk: number): Promise<SfRecord[]> {
    if (area !== 'source') {
      return staging.readChunk(area, name, chunk);
    }
    const key = getKey(area, name, chunk);
    const records = decoded.get(key) ?? staging.readChunk(area, name, chunk);
    // Added again, so the first one in the map is always the one that was not used for the longest time
    decoded.delete(key);
    decoded.set(key, records);
    if (decoded.size > CHUNKS_KEPT) {
      decoded.delete(decoded.keys().next().value as string);
    }
    try {
      return await records;
    } catch (ex) {
      if (decoded.get(key) === records) {
        decoded.delete(key);
      }
      throw ex;
    }
  }

  /** Forgotten before and after: a read that started in between may still have seen the old values */
  async function change(key: string, store: () => Promise<void>) {
    decoded.delete(key);
    try {
      await store();
    } finally {
      decoded.delete(key);
    }
  }

  return {
    readChunk,
    listChunks: (area, name) => staging.listChunks(area, name),
    writeChunk: (area, name, chunk, records) => change(getKey(area, name, chunk), () => staging.writeChunk(area, name, chunk, records)),
    deleteChunk: (area, name, chunk) => change(getKey(area, name, chunk), () => staging.deleteChunk(area, name, chunk)),
    async deleteAll() {
      decoded.clear();
      await staging.deleteAll();
      decoded.clear();
    },
  };
}
