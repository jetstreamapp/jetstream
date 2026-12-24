import { SalesforceOrgUi } from '@jetstream/types';
import Dexie from 'dexie';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { queryHistoryDb } from '../query-history.db';
import { createDexieInstance, getDexieDb, setDexieDbInstance } from '../ui-db';

const ORG_A = { uniqueId: 'org-a' } as SalesforceOrgUi;
const ORG_B = { uniqueId: 'org-b' } as SalesforceOrgUi;
const SOQL = 'SELECT Id FROM Account';
// Passing the label up front keeps these specs away from the describe call used to look it up
const SAVE_OPTIONS = { sObjectLabel: 'Account' };

describe('queryHistoryDb', () => {
  beforeAll(() => {
    Dexie.dependencies.indexedDB = new IDBFactory();
    Dexie.dependencies.IDBKeyRange = IDBKeyRange;
    setDexieDbInstance(createDexieInstance('query-history-spec'));
  });

  beforeEach(async () => {
    await getDexieDb().query_history.clear();
  });

  describe('recordCount', () => {
    it('stores the record count from the latest run', async () => {
      await queryHistoryDb.saveQueryHistoryItem(ORG_A, SOQL, 'Account', { ...SAVE_OPTIONS, incrementRunCount: true, recordCount: 12 });
      const item = await queryHistoryDb.saveQueryHistoryItem(ORG_A, SOQL, 'Account', {
        ...SAVE_OPTIONS,
        incrementRunCount: true,
        recordCount: 15,
      });

      expect(item.runCount).toBe(2);
      expect(item.recordCount).toBe(15);
      expect((await getDexieDb().query_history.get(item.key))?.recordCount).toBe(15);
    });

    it('stores a count of zero', async () => {
      const item = await queryHistoryDb.saveQueryHistoryItem(ORG_A, SOQL, 'Account', { ...SAVE_OPTIONS, recordCount: 0 });
      expect(item.recordCount).toBe(0);
    });

    it('keeps the existing count when a save does not provide one', async () => {
      await queryHistoryDb.saveQueryHistoryItem(ORG_A, SOQL, 'Account', { ...SAVE_OPTIONS, recordCount: 12 });
      const item = await queryHistoryDb.saveQueryHistoryItem(ORG_A, SOQL, 'Account', { ...SAVE_OPTIONS, isFavorite: true });

      expect(item.isFavorite).toBe(true);
      expect(item.recordCount).toBe(12);
    });
  });

  describe('updateSavedQuery', () => {
    it('keeps the record count when only the label changes', async () => {
      const item = await queryHistoryDb.saveQueryHistoryItem(ORG_A, SOQL, 'Account', {
        ...SAVE_OPTIONS,
        isFavorite: true,
        recordCount: 12,
      });
      const updatedItem = await queryHistoryDb.updateSavedQuery(ORG_A, item, SOQL, 'My accounts', false);

      expect(updatedItem.key).toBe(item.key);
      expect(updatedItem.customLabel).toBe('My accounts');
      expect(updatedItem.recordCount).toBe(12);
    });

    it('drops the record count when the SOQL changes', async () => {
      const item = await queryHistoryDb.saveQueryHistoryItem(ORG_A, SOQL, 'Account', {
        ...SAVE_OPTIONS,
        isFavorite: true,
        recordCount: 12,
      });
      const updatedItem = await queryHistoryDb.updateSavedQuery(ORG_A, item, `${SOQL} LIMIT 5`, 'Account', false);

      expect(updatedItem.key).not.toBe(item.key);
      expect(updatedItem.recordCount).toBeNull();
      expect(await getDexieDb().query_history.get(item.key)).toBeUndefined();
    });

    it('keys the edited query by the org it belongs to', async () => {
      const item = await queryHistoryDb.saveQueryHistoryItem(ORG_B, SOQL, 'Account', { ...SAVE_OPTIONS, isFavorite: true });
      const updatedItem = await queryHistoryDb.updateSavedQuery(ORG_B, item, `${SOQL} LIMIT 5`, 'Account', false);

      expect(updatedItem.org).toBe('org-b');
      expect(updatedItem.key.startsWith('qh_org-b:')).toBe(true);
    });
  });

  describe('queries that differ only by operators, punctuation or literal case', () => {
    const save = (soql: string, options = {}) =>
      queryHistoryDb.saveQueryHistoryItem(ORG_A, soql, 'Account', { ...SAVE_OPTIONS, incrementRunCount: true, ...options });

    it.each([
      ['operator', `${SOQL} WHERE Amount > 100`, `${SOQL} WHERE Amount < 100`],
      ['negation', `${SOQL} WHERE Name = 'Open'`, `${SOQL} WHERE Name != 'Open'`],
      ['wildcard position', `${SOQL} WHERE Name LIKE 'A%'`, `${SOQL} WHERE Name LIKE '%A'`],
      ['sign', `${SOQL} WHERE Score = 1`, `${SOQL} WHERE Score = -1`],
      ['literal case', `${SOQL} WHERE Id = '001000000000abc'`, `${SOQL} WHERE Id = '001000000000ABC'`],
      ['literal whitespace', `${SOQL} WHERE Name = 'a b'`, `${SOQL} WHERE Name = 'ab'`],
      ['escaped quote', `${SOQL} WHERE Name = 'a\\'B'`, `${SOQL} WHERE Name = 'a\\'b'`],
    ])('keeps a saved query intact when a query with a different %s runs', async (_label, savedSoql, otherSoql) => {
      const saved = await save(savedSoql, { isFavorite: true, customLabel: 'Mine', folder: 'Reports' });
      const other = await save(otherSoql);
      const otherAgain = await save(otherSoql);

      expect(other.key).not.toBe(saved.key);
      expect(other).toMatchObject({ isFavorite: false, soql: otherSoql });
      expect(otherAgain).toMatchObject({ key: other.key, runCount: 2 });
      expect(await getDexieDb().query_history.get(saved.key)).toMatchObject({
        soql: savedSoql,
        isFavorite: true,
        customLabel: 'Mine',
        folder: 'Reports',
        runCount: 1,
      });
      expect(await getDexieDb().query_history.count()).toBe(2);
    });

    it('reuses a record stored under the original key format, whatever the formatting', async () => {
      const key = 'qh_org-a:accountselectidnamefromaccountwherenamea';
      const existing = await save(`SELECT Id, Name FROM Account WHERE Name = 'A'`, { isFavorite: true });
      expect(existing.key).toBe(key);

      const rerun = await save(`select Id,Name\nFROM Account\n  WHERE Name='A'`);

      expect(rerun).toMatchObject({ key, isFavorite: true, runCount: 2 });
      expect(await getDexieDb().query_history.count()).toBe(1);
    });

    it('applies an edit that only changes an operator, without touching another saved query', async () => {
      const greater = await save(`${SOQL} WHERE Amount > 100`, { isFavorite: true });
      const less = await save(`${SOQL} WHERE Amount < 100`, { isFavorite: true });

      const edited = await queryHistoryDb.updateSavedQuery(ORG_A, less, `${SOQL} WHERE Amount = 100`, 'Exact', false);

      expect(edited).toMatchObject({ soql: `${SOQL} WHERE Amount = 100`, customLabel: 'Exact' });
      expect(await getDexieDb().query_history.get(edited.key)).toMatchObject({ soql: `${SOQL} WHERE Amount = 100` });
      expect(await getDexieDb().query_history.get(greater.key)).toMatchObject({ soql: `${SOQL} WHERE Amount > 100` });
      expect(await getDexieDb().query_history.count()).toBe(2);
    });

    it('still merges an edit into the record that already holds the same query', async () => {
      const greater = await save(`${SOQL} WHERE Amount > 100`, { isFavorite: true });
      const less = await save(`${SOQL} WHERE Amount < 100`, { isFavorite: true });

      const merged = await queryHistoryDb.updateSavedQuery(ORG_A, less, `${SOQL} WHERE Amount > 100`, 'Merged', false);

      expect(merged).toMatchObject({ key: greater.key, runCount: 2, soql: `${SOQL} WHERE Amount > 100` });
      expect(await getDexieDb().query_history.toCollection().primaryKeys()).toEqual([greater.key]);
    });
  });
});
