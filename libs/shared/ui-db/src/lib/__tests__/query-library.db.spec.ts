import { SalesforceOrgUi } from '@jetstream/types';
import Dexie from 'dexie';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerDbHooks } from '../db-hooks';
import { queryHistoryDb } from '../query-history.db';
import { createDexieInstance, getDexieDb, setDexieDbInstance } from '../ui-db';

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;
const otherOrg = { uniqueId: 'org-2' } as SalesforceOrgUi;
const SOQL = 'SELECT Id FROM Account';

async function saveQuery(soql = SOQL, queryOrg = org) {
  return await queryHistoryDb.saveQueryHistoryItem(queryOrg, soql, 'Account', { sObjectLabel: 'Account', isFavorite: true });
}

async function saveFiledQuery(soql: string, folder: string, queryOrg = org) {
  return await queryHistoryDb.saveQueryHistoryItem(queryOrg, soql, 'Account', {
    sObjectLabel: 'Account',
    isFavorite: true,
    folder,
  });
}

describe('queryHistoryDb.updateSavedQuery folder', () => {
  beforeAll(() => {
    Dexie.dependencies.indexedDB = new IDBFactory();
    Dexie.dependencies.IDBKeyRange = IDBKeyRange;
    setDexieDbInstance(createDexieInstance('query-library-spec', registerDbHooks));
  });

  beforeEach(async () => {
    await getDexieDb().query_history.clear();
  });

  it('stores a normalized folder without changing the key when the SOQL is unchanged', async () => {
    const item = await saveQuery();
    const updated = await queryHistoryDb.updateSavedQuery(org, item, SOQL, 'Label', false, ' Cleanup ');

    expect(updated.key).toBe(item.key);
    expect(updated.folder).toBe('Cleanup');
    expect(await getDexieDb().query_history.get(item.key)).toMatchObject({ folder: 'Cleanup' });
  });

  it('keeps the run count when only the name or folder change', async () => {
    await queryHistoryDb.saveQueryHistoryItem(org, SOQL, 'Account', { sObjectLabel: 'Account', isFavorite: true, incrementRunCount: true });
    const item = await queryHistoryDb.saveQueryHistoryItem(org, SOQL, 'Account', { sObjectLabel: 'Account', incrementRunCount: true });
    expect(item.runCount).toBe(2);

    const updated = await queryHistoryDb.updateSavedQuery(org, item, SOQL, 'Renamed', false, 'Cleanup');

    expect(updated.runCount).toBe(2);
    expect((await getDexieDb().query_history.get(item.key))?.runCount).toBe(2);
  });

  it('clears the folder', async () => {
    const item = await saveQuery();
    const filed = await queryHistoryDb.updateSavedQuery(org, item, SOQL, 'Label', false, 'Cleanup');
    const cleared = await queryHistoryDb.updateSavedQuery(org, filed, SOQL, 'Label', false, null);

    expect(cleared.folder).toBeNull();
  });

  it('applies the folder to the surviving item when the edited SOQL collides with an existing query', async () => {
    const original = await saveQuery();
    const existing = await saveQuery('SELECT Id, Name FROM Account');

    const merged = await queryHistoryDb.updateSavedQuery(org, original, 'SELECT Id, Name FROM Account', 'Label', false, 'Merged');

    expect(merged.key).toBe(existing.key);
    expect(merged.folder).toBe('Merged');
    expect(await getDexieDb().query_history.get(original.key)).toBeUndefined();
  });

  it('keeps the surviving saved query folder when an unsaved query is edited into it', async () => {
    const existing = await queryHistoryDb.saveQueryHistoryItem(org, 'SELECT Id, Name FROM Account', 'Account', {
      sObjectLabel: 'Account',
      isFavorite: true,
      folder: 'Reports',
    });
    const unsaved = await queryHistoryDb.saveQueryHistoryItem(org, SOQL, 'Account', { sObjectLabel: 'Account' });

    const merged = await queryHistoryDb.updateSavedQuery(org, unsaved, existing.soql, 'Label', false);

    expect(merged.key).toBe(existing.key);
    expect(merged.folder).toBe('Reports');
  });
});

describe('queryHistoryDb saved query library', () => {
  beforeAll(() => {
    Dexie.dependencies.indexedDB = new IDBFactory();
    Dexie.dependencies.IDBKeyRange = IDBKeyRange;
    setDexieDbInstance(createDexieInstance('query-library-folders-spec', registerDbHooks));
  });

  beforeEach(async () => {
    await getDexieDb().query_history.clear();
  });

  it('keeps the folder when a filed query is run again', async () => {
    await queryHistoryDb.saveQueryHistoryItem(org, SOQL, 'Account', {
      sObjectLabel: 'Account',
      isFavorite: true,
      folder: 'Cleanup',
    });

    const rerun = await queryHistoryDb.saveQueryHistoryItem(org, SOQL, 'Account', { sObjectLabel: 'Account', incrementRunCount: true });

    expect(rerun).toMatchObject({ folder: 'Cleanup', runCount: 1 });
  });

  it('renames a folder across every saved query in it, leaving other folders alone', async () => {
    const first = await saveQuery();
    const second = await saveQuery('SELECT Id, Name FROM Account');
    const other = await saveQuery('SELECT Id, Phone FROM Account');
    for (const [item, folder] of [
      [first, 'Cleanup'],
      [second, 'Cleanup'],
      [other, 'Reports'],
    ] as const) {
      await queryHistoryDb.updateSavedQuery(org, item, item.soql, 'Label', false, folder);
    }

    await queryHistoryDb.renameSavedQueryFolder('Cleanup', '  Data cleanup ');

    const folders = (await getDexieDb().query_history.toArray()).map(({ folder }) => folder).sort();
    expect(folders).toEqual(['Data cleanup', 'Data cleanup', 'Reports']);
  });

  it('removes a folder by un-filing its queries without un-saving them', async () => {
    const item = await saveQuery();
    await queryHistoryDb.updateSavedQuery(org, item, SOQL, 'Label', false, 'Cleanup');

    await queryHistoryDb.removeSavedQueryFolder('Cleanup');

    expect(await getDexieDb().query_history.get(item.key)).toMatchObject({ folder: null, isFavorite: true });
  });

  it('only changes the given org when renaming or removing a folder for one org', async () => {
    const mine = await saveFiledQuery(SOQL, 'Cleanup');
    const theirs = await saveFiledQuery(SOQL, 'Cleanup', otherOrg);

    await queryHistoryDb.renameSavedQueryFolder('Cleanup', 'Reports', org.uniqueId);
    expect((await getDexieDb().query_history.get(mine.key))?.folder).toBe('Reports');
    expect((await getDexieDb().query_history.get(theirs.key))?.folder).toBe('Cleanup');

    await queryHistoryDb.removeSavedQueryFolder('Cleanup', otherOrg.uniqueId);
    expect((await getDexieDb().query_history.get(mine.key))?.folder).toBe('Reports');
    expect((await getDexieDb().query_history.get(theirs.key))?.folder).toBeNull();
  });

  it('merges into an existing folder that differs only by case, keeping its spelling', async () => {
    const cleanup = await saveFiledQuery(SOQL, 'Cleanup');
    const reports = await saveFiledQuery('SELECT Id, Name FROM Account', 'Reports');

    const renamedTo = await queryHistoryDb.renameSavedQueryFolder('Cleanup', 'reports');

    expect(renamedTo).toBe('Reports');
    expect((await getDexieDb().query_history.get(cleanup.key))?.folder).toBe('Reports');
    expect((await getDexieDb().query_history.get(reports.key))?.folder).toBe('Reports');
  });

  it('keeps one folder when a case-only rename is scoped to an org that shares it with another', async () => {
    const mine = await saveFiledQuery(SOQL, 'Cleanup');
    const theirs = await saveFiledQuery(SOQL, 'Cleanup', otherOrg);

    expect(await queryHistoryDb.renameSavedQueryFolder('Cleanup', 'cleanup', org.uniqueId)).toBe('Cleanup');

    expect((await getDexieDb().query_history.get(mine.key))?.folder).toBe('Cleanup');
    expect((await getDexieDb().query_history.get(theirs.key))?.folder).toBe('Cleanup');
  });

  it('a scoped rename joins the matching folder another org already has', async () => {
    const mine = await saveFiledQuery(SOQL, 'Cleanup');
    await saveFiledQuery(SOQL, 'Reports', otherOrg);

    expect(await queryHistoryDb.renameSavedQueryFolder('Cleanup', 'reports', org.uniqueId)).toBe('Reports');
    expect((await getDexieDb().query_history.get(mine.key))?.folder).toBe('Reports');
  });

  it('allows changing only the case of a folder name', async () => {
    const item = await saveFiledQuery(SOQL, 'cleanup');

    expect(await queryHistoryDb.renameSavedQueryFolder('cleanup', 'Cleanup')).toBe('Cleanup');
    expect((await getDexieDb().query_history.get(item.key))?.folder).toBe('Cleanup');
  });

  it('moves a single saved query into a folder and out of it again', async () => {
    const item = await saveFiledQuery(SOQL, 'Cleanup');
    const other = await saveFiledQuery('SELECT Id, Name FROM Account', 'Cleanup');

    await queryHistoryDb.moveSavedQueryToFolder(item.key, ' Reports ');
    expect((await getDexieDb().query_history.get(item.key))?.folder).toBe('Reports');
    expect((await getDexieDb().query_history.get(other.key))?.folder).toBe('Cleanup');

    await queryHistoryDb.moveSavedQueryToFolder(item.key, null);
    expect(await getDexieDb().query_history.get(item.key)).toMatchObject({ folder: null, isFavorite: true, isFavoriteIdx: 'true' });
  });

  it('does not touch the query when it is dropped on the folder it is already in', async () => {
    const item = await saveFiledQuery(SOQL, 'Cleanup');
    const { updatedAt } = (await getDexieDb().query_history.get(item.key))!;

    await queryHistoryDb.moveSavedQueryToFolder(item.key, 'Cleanup');
    expect((await getDexieDb().query_history.get(item.key))?.updatedAt).toEqual(updatedAt);
  });

  it('does nothing when the new folder name is blank or unchanged', async () => {
    const item = await saveFiledQuery(SOQL, 'Cleanup');
    const { updatedAt } = (await getDexieDb().query_history.get(item.key))!;

    expect(await queryHistoryDb.renameSavedQueryFolder('Cleanup', '   ')).toBe('Cleanup');
    expect(await queryHistoryDb.renameSavedQueryFolder('Cleanup', ' Cleanup ')).toBe('Cleanup');
    expect(await getDexieDb().query_history.get(item.key)).toMatchObject({ folder: 'Cleanup', updatedAt });
  });
});

describe('query_history isFavoriteIdx', () => {
  beforeAll(() => {
    Dexie.dependencies.indexedDB = new IDBFactory();
    Dexie.dependencies.IDBKeyRange = IDBKeyRange;
    setDexieDbInstance(createDexieInstance('query-library-idx-spec', registerDbHooks));
  });

  beforeEach(async () => {
    await getDexieDb().query_history.clear();
  });

  it('keeps a saved query in the favorite index after it is run again', async () => {
    const item = await saveQuery();
    // Re-running builds a fresh record and puts it over the stored one
    await queryHistoryDb.saveQueryHistoryItem(org, SOQL, 'Account', { sObjectLabel: 'Account', incrementRunCount: true });

    expect((await getDexieDb().query_history.get(item.key))?.isFavoriteIdx).toBe('true');
    expect(await getDexieDb().query_history.where('isFavoriteIdx').equals('true').primaryKeys()).toEqual([item.key]);
  });

  it('restores the index when a put omits it', async () => {
    const item = await saveQuery();
    const { isFavoriteIdx: _isFavoriteIdx, ...withoutIdx } = item;
    await getDexieDb().query_history.put(withoutIdx);

    expect((await getDexieDb().query_history.get(item.key))?.isFavoriteIdx).toBe('true');
  });

  it('repairs records whose index no longer matches, without queueing them for sync', async () => {
    const item = await saveQuery();
    const unsaved = await queryHistoryDb.saveQueryHistoryItem(org, 'SELECT Id, Name FROM Account', 'Account', { sObjectLabel: 'Account' });
    // Written below the hooks, as the old hook left a re-run saved query
    const { isFavoriteIdx: _savedIdx, ...savedWithoutIdx } = item;
    const { isFavoriteIdx: _unsavedIdx, ...unsavedWithoutIdx } = unsaved;
    await getDexieDb().transaction('rw', getDexieDb().query_history, async (transaction) => {
      const store = transaction.idbtrans.objectStore('query_history');
      store.put(savedWithoutIdx);
      store.put(unsavedWithoutIdx);
    });
    await getDexieDb()._sync_outbox.clear();

    expect(await queryHistoryDb.repairFavoriteIndex()).toBe(2);
    expect(await getDexieDb().query_history.where('isFavoriteIdx').equals('true').primaryKeys()).toEqual([item.key]);
    expect((await getDexieDb().query_history.get(unsaved.key))?.isFavoriteIdx).toBe('false');
    expect(await getDexieDb()._sync_outbox.count()).toBe(0);
    expect(await queryHistoryDb.repairFavoriteIndex()).toBe(0);
  });

  it('follows isFavorite when it changes', async () => {
    const item = await saveQuery();
    await queryHistoryDb.setAsFavorite(item.key, false);

    expect((await getDexieDb().query_history.get(item.key))?.isFavoriteIdx).toBe('false');
  });
});
