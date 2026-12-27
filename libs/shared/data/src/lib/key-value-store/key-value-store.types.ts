export type KeyValueStoreBackend = 'indexedDB' | 'localStorage' | 'extensionStorage';

/** Asynchronous key-value storage in the browser */
export interface KeyValueStore {
  /** Where the data is kept, or null until {@link KeyValueStore.ready} has resolved */
  readonly backend: KeyValueStoreBackend | null;
  /** Resolves once the storage is open. Every other method waits for this itself. */
  ready(): Promise<void>;
  /** Resolves to null when nothing is stored under the key */
  getItem<T>(key: string): Promise<T | null>;
  /** `undefined` is stored, and returned, as null */
  setItem<T>(key: string, value: T): Promise<T>;
  removeItem(key: string): Promise<void>;
  keys(): Promise<string[]>;
  clear(): Promise<void>;
}

export interface KeyValueStoreOptions {
  dbName: string;
  /** Separates stores that share a database. Leave out for the database's default store. */
  storeName?: string;
}

/** The name localforage gave its default store. Existing data is stored under it, so it cannot change. */
export const DEFAULT_STORE_NAME = 'keyvaluepairs';
