import { DEFAULT_STORE_NAME, KeyValueStore, KeyValueStoreOptions } from './key-value-store.types';
import { getSharedConnection } from './shared-indexed-db-connection';

/** Another tab can close the connection between getting it and using it */
const MAX_TRANSACTION_ATTEMPTS = 3;

export function isIndexedDbAvailable(): boolean {
  try {
    // Reading the global can throw when the browser blocks storage
    return typeof indexedDB !== 'undefined' && !!indexedDB;
  } catch {
    return false;
  }
}

/** Each store is an object store without a key path, so records are the bare values under their (string) keys */
export function createIndexedDbStore({ dbName, storeName = DEFAULT_STORE_NAME }: KeyValueStoreOptions): KeyValueStore {
  const connection = getSharedConnection(dbName);

  async function startTransaction(mode: IDBTransactionMode): Promise<IDBTransaction> {
    for (let attempt = 1; ; attempt++) {
      const db = await connection.getDatabase(storeName);
      try {
        return db.transaction(storeName, mode);
      } catch (ex) {
        // The connection was closed underneath us, nothing has been read or written yet
        connection.release(db);
        if (attempt >= MAX_TRANSACTION_ATTEMPTS) {
          throw ex;
        }
      }
    }
  }

  async function run<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const transaction = await startTransaction(mode);
    return new Promise<T>((resolve, reject) => {
      const request = operation(transaction.objectStore(storeName));
      // A successful request can still be rolled back (e.g. exceeded quota), only a completed transaction is saved
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error);
    });
  }

  return {
    backend: 'indexedDB',
    ready: async () => {
      await connection.getDatabase(storeName);
    },
    getItem: async <T>(key: string) => ((await run('readonly', (store) => store.get(key))) as T | undefined) ?? null,
    setItem: async <T>(key: string, value: T) => {
      // localforage stored null as undefined
      await run('readwrite', (store) => store.put(value ?? undefined, key));
      return (value ?? null) as T;
    },
    removeItem: (key) => run('readwrite', (store) => store.delete(key)),
    keys: async () => (await run('readonly', (store) => store.getAllKeys())) as string[],
    clear: () => run('readwrite', (store) => store.clear()),
  };
}
