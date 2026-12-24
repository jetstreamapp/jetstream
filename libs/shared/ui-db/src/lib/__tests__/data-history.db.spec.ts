import Dexie from 'dexie';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dataHistoryDb } from '../data-history.db';
import { createDexieInstance, getDexieDb, setDexieDbInstance } from '../ui-db';

const makeKeys = (count: number, prefix: string) => Array.from({ length: count }, (_, i) => `dh_${prefix}_${i}`);

describe('dataHistoryDb deleted entry tombstones', () => {
  beforeAll(() => {
    Dexie.dependencies.indexedDB = new IDBFactory();
    Dexie.dependencies.IDBKeyRange = IDBKeyRange;
    setDexieDbInstance(createDexieInstance('data-history-spec'));
  });

  beforeEach(async () => {
    await getDexieDb().data_history_config.clear();
  });

  it('keeps earlier tombstones and every key of a large delete', async () => {
    const earlierKeys = makeKeys(10, 'earlier');
    const bulkKeys = makeKeys(3_000, 'bulk');
    await dataHistoryDb.addDeletedEntryTombstones(earlierKeys);
    await dataHistoryDb.addDeletedEntryTombstones(bulkKeys);

    expect(await dataHistoryDb.getDeletedEntryTombstones()).toEqual([...earlierKeys, ...bulkKeys]);
  });

  it('never drops part of the batch being added, even above the limit', async () => {
    const bulkKeys = makeKeys(50_001, 'bulk');
    await dataHistoryDb.addDeletedEntryTombstones(bulkKeys);

    expect(await dataHistoryDb.getDeletedEntryTombstones()).toHaveLength(bulkKeys.length);
  });
});
