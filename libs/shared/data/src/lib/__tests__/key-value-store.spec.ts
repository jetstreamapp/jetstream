import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKeyValueStore } from '../key-value-store/key-value-store';

const USER_STORE = 'u_0123456789abcdef0123456789abcdef01234567';
const OTHER_USER_STORE = 'u_89abcdef0123456789abcdef0123456789abcdef';

function openDatabase(name: string, version?: number, onUpgrade?: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onupgradeneeded = () => onUpgrade?.(request.result);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function putRecord(db: IDBDatabase, storeName: string, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, 'readwrite');
    transaction.objectStore(storeName).put(value, key);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

function getRecord(db: IDBDatabase, storeName: string, key: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName).objectStore(storeName).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * The same steps localforage takes: it creates an empty database, adds the default store together with the one it uses
 * to detect Blob support, and then adds every other store in an upgrade of its own.
 */
async function createLocalforageDatabase(name: string): Promise<IDBDatabase> {
  (await openDatabase(name)).close();
  const defaultStoreDb = await openDatabase(name, 2, (db) => {
    db.createObjectStore('keyvaluepairs');
    db.createObjectStore('local-forage-detect-blob-support');
  });
  defaultStoreDb.close();
  return openDatabase(name, 3, (db) => db.createObjectStore(USER_STORE));
}

/** A second copy of the module has its own connections, like another tab */
async function loadInAnotherTab(): Promise<typeof createKeyValueStore> {
  vi.resetModules();
  return (await import('../key-value-store/key-value-store')).createKeyValueStore;
}

describe('createKeyValueStore', () => {
  let dbName: string;
  let testCount = 0;

  beforeEach(() => {
    // Connections are kept for the lifetime of the page, so a database name cannot be used twice
    dbName = `Jetstream-${testCount++}`;
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  describe('IndexedDB', () => {
    beforeEach(() => {
      vi.stubGlobal('indexedDB', new IDBFactory());
    });

    it('reads what localforage saved, without changing the database', async () => {
      const deployHistory = [{ key: 'item-1', start: new Date('2026-01-01T00:00:00.000Z'), url: undefined }];
      const legacyDb = await createLocalforageDatabase(dbName);
      await putRecord(legacyDb, 'keyvaluepairs', 'USER:PREFERENCES', { colorScheme: 'dark' });
      await putRecord(legacyDb, USER_STORE, 'DEPLOY:HISTORY', deployHistory);
      await putRecord(legacyDb, USER_STORE, 'DEPLOY:HISTORY:FILE:item-1', new Uint8Array([80, 75, 3, 4]).buffer);
      await putRecord(legacyDb, USER_STORE, 'null-value', undefined);
      legacyDb.close();

      const defaultStore = createKeyValueStore({ dbName });
      const userStore = createKeyValueStore({ dbName, storeName: USER_STORE });

      expect(await defaultStore.keys()).toEqual(['USER:PREFERENCES']);
      expect(await defaultStore.getItem('USER:PREFERENCES')).toEqual({ colorScheme: 'dark' });
      expect(await userStore.getItem('DEPLOY:HISTORY')).toEqual(deployHistory);
      const file = await userStore.getItem<ArrayBuffer>('DEPLOY:HISTORY:FILE:item-1');
      expect(Array.from(new Uint8Array(file as ArrayBuffer))).toEqual([80, 75, 3, 4]);
      expect(await userStore.getItem('null-value')).toBeNull();

      const db = await openDatabase(dbName);
      expect(db.version).toBe(3);
      expect(Array.from(db.objectStoreNames)).toEqual(['keyvaluepairs', 'local-forage-detect-blob-support', USER_STORE]);
      db.close();
    });

    it('saves in the layout localforage reads, so the previous release still works', async () => {
      const store = createKeyValueStore({ dbName, storeName: USER_STORE });
      await store.setItem('object', { nested: [1, 2] });
      await store.setItem('null-value', null);

      const db = await openDatabase(dbName);
      const { keyPath, autoIncrement } = db.transaction(USER_STORE).objectStore(USER_STORE);
      expect({ keyPath, autoIncrement }).toEqual({ keyPath: null, autoIncrement: false });
      expect(await getRecord(db, USER_STORE, 'object')).toEqual({ nested: [1, 2] });
      expect(await getRecord(db, USER_STORE, 'null-value')).toBeUndefined();
      db.close();
    });

    it('adds a missing object store and keeps the data in the others', async () => {
      const legacyDb = await createLocalforageDatabase(dbName);
      await putRecord(legacyDb, USER_STORE, 'draft', 'System.debug(1);');
      legacyDb.close();

      const otherUserStore = createKeyValueStore({ dbName, storeName: OTHER_USER_STORE });
      expect(await otherUserStore.getItem('draft')).toBeNull();
      await otherUserStore.setItem('draft', 'mine');

      expect(await createKeyValueStore({ dbName, storeName: USER_STORE }).getItem('draft')).toBe('System.debug(1);');
      const db = await openDatabase(dbName);
      expect(db.version).toBe(4);
      db.close();
    });

    it('opens several new stores in one database at the same time', async () => {
      const storeNames = [undefined, USER_STORE, OTHER_USER_STORE];
      const stores = storeNames.map((storeName) => createKeyValueStore({ dbName, storeName }));

      await Promise.all(stores.map((store, i) => store.setItem('key', i)));

      expect(await Promise.all(stores.map((store) => store.getItem('key')))).toEqual([0, 1, 2]);
      expect(await Promise.all(stores.map((store) => store.keys()))).toEqual([['key'], ['key'], ['key']]);
    });

    it('does not block two tabs that add a store at the same time', async () => {
      const createStoreInOtherTab = await loadInAnotherTab();
      const store = createKeyValueStore({ dbName, storeName: USER_STORE });
      const storeInOtherTab = createStoreInOtherTab({ dbName, storeName: OTHER_USER_STORE });

      await Promise.all([store.setItem('key', 'this tab'), storeInOtherTab.setItem('key', 'other tab')]);

      expect(await store.getItem('key')).toBe('this tab');
      expect(await storeInOtherTab.getItem('key')).toBe('other tab');
    });

    it('lets another tab upgrade the database and reconnects afterwards', async () => {
      const store = createKeyValueStore({ dbName });
      await store.setItem('key', 'value');

      // Would never resolve if the store kept its connection open
      const upgradedDb = await openDatabase(dbName, 2, (db) => db.createObjectStore(USER_STORE));
      upgradedDb.close();

      expect(await store.getItem('key')).toBe('value');
      await store.setItem('key', 'changed');
      expect(await store.getItem('key')).toBe('changed');
    });

    it('recovers when the connection was closed without notice', async () => {
      const store = createKeyValueStore({ dbName });
      const openSpy = vi.spyOn(indexedDB, 'open');
      await store.setItem('key', 'value');
      const [{ value: request }] = openSpy.mock.results as [{ value: IDBOpenDBRequest }];
      request.result.close();

      expect(await store.getItem('key')).toBe('value');
    });

    it('applies writes in the order they were made', async () => {
      const store = createKeyValueStore({ dbName });
      await Promise.all([1, 2, 3].map((value) => store.setItem('key', value)));
      expect(await store.getItem('key')).toBe(3);
    });

    it('returns null for a missing or undefined value', async () => {
      const store = createKeyValueStore({ dbName });
      expect(await store.getItem('missing')).toBeNull();
      expect(await store.setItem('key', undefined)).toBeNull();
      expect(await store.getItem('key')).toBeNull();
      expect(await store.keys()).toEqual(['key']);
    });

    it('removes one item, or all items of only this store', async () => {
      const store = createKeyValueStore({ dbName });
      const userStore = createKeyValueStore({ dbName, storeName: USER_STORE });
      await userStore.setItem('a', 1);
      await store.setItem('a', 1);
      await store.setItem('b', 2);

      await store.removeItem('a');
      expect(await store.keys()).toEqual(['b']);
      await store.clear();
      expect(await store.keys()).toEqual([]);
      expect(await userStore.keys()).toEqual(['a']);
    });

    it('rejects a value that cannot be stored and keeps the previous one', async () => {
      const store = createKeyValueStore({ dbName });
      await store.setItem('key', 'value');
      await expect(store.setItem('key', { callback: () => undefined })).rejects.toThrow();
      expect(await store.getItem('key')).toBe('value');
    });

    it('reports its backend once it is ready', async () => {
      const store = createKeyValueStore({ dbName });
      expect(store.backend).toBeNull();
      await store.ready();
      expect(store.backend).toBe('indexedDB');
    });
  });

  describe('localStorage fallback', () => {
    beforeEach(() => {
      vi.stubGlobal('indexedDB', undefined);
    });

    it('uses the keys and format of localforage', async () => {
      localStorage.setItem(`${dbName}/USER:PREFERENCES`, '{"colorScheme":"dark"}');
      const store = createKeyValueStore({ dbName });
      const userStore = createKeyValueStore({ dbName, storeName: USER_STORE });

      expect(await store.getItem('USER:PREFERENCES')).toEqual({ colorScheme: 'dark' });
      expect(store.backend).toBe('localStorage');

      expect(await userStore.getItem('draft')).toBeNull();
      await userStore.setItem('draft', 'System.debug(1);');
      expect(localStorage.getItem(`${dbName}/${USER_STORE}/draft`)).toBe('"System.debug(1);"');
      expect(await userStore.keys()).toEqual(['draft']);

      localStorage.setItem('unrelated', '1');
      await userStore.clear();
      expect(await userStore.keys()).toEqual([]);
      expect(localStorage.getItem('unrelated')).toBe('1');
    });

    it('is used when the database fails to open', async () => {
      vi.stubGlobal('indexedDB', {
        open: () => {
          throw new Error('The operation is insecure.');
        },
      });
      const store = createKeyValueStore({ dbName });
      await store.setItem('key', 'value');
      expect(store.backend).toBe('localStorage');
      expect(await store.getItem('key')).toBe('value');
    });

    it('refuses binary data instead of saving an empty object', async () => {
      const store = createKeyValueStore({ dbName });
      await expect(store.setItem('file', new Uint8Array([1]))).rejects.toThrow(/Binary data/);
      expect(await store.getItem('file')).toBeNull();
    });
  });

  it('rejects when nothing is available, and tries again on the next call', async () => {
    vi.stubGlobal('indexedDB', undefined);
    vi.stubGlobal('localStorage', undefined);
    const store = createKeyValueStore({ dbName });
    await expect(store.getItem('key')).rejects.toThrow('No available storage method found.');
    expect(store.backend).toBeNull();

    vi.unstubAllGlobals();
    vi.stubGlobal('indexedDB', new IDBFactory());
    expect(await store.getItem('key')).toBeNull();
    expect(store.backend).toBe('indexedDB');
  });
});
