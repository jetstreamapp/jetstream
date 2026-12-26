import { DEFAULT_STORE_NAME, KeyValueStore, KeyValueStoreOptions } from './key-value-store.types';

const USABLE_TEST_KEY = '_jetstream_storage_test';

export function isLocalStorageUsable(): boolean {
  try {
    localStorage.setItem(USABLE_TEST_KEY, 'true');
    localStorage.removeItem(USABLE_TEST_KEY);
    return true;
  } catch {
    try {
      // Writes fail when it is full, but what is already there can still be read
      return localStorage.length > 0;
    } catch {
      return false;
    }
  }
}

/**
 * Fallback for browsers where IndexedDB cannot be opened. Values are stored as JSON.
 *
 * The keys are the ones localforage used. As a result the default store's prefix is also a prefix of the other stores in
 * the same database, so its `keys` and `clear` include theirs.
 */
export function createLocalStorageStore({ dbName, storeName = DEFAULT_STORE_NAME }: KeyValueStoreOptions): KeyValueStore {
  const keyPrefix = storeName === DEFAULT_STORE_NAME ? `${dbName}/` : `${dbName}/${storeName}/`;

  function getPrefixedKeys(): string[] {
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(
      (key): key is string => key?.startsWith(keyPrefix) ?? false,
    );
  }

  return {
    backend: 'localStorage',
    ready: async () => undefined,
    getItem: async <T>(key: string) => {
      const value = localStorage.getItem(keyPrefix + key);
      return value ? (JSON.parse(value) as T) : null;
    },
    setItem: async <T>(key: string, value: T) => {
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value) || value instanceof Blob) {
        // JSON.stringify would silently turn it into an empty object
        throw new Error('Binary data can only be stored in IndexedDB');
      }
      const storedValue = (value ?? null) as T;
      localStorage.setItem(keyPrefix + key, JSON.stringify(storedValue));
      return storedValue;
    },
    removeItem: async (key) => localStorage.removeItem(keyPrefix + key),
    keys: async () => getPrefixedKeys().map((key) => key.slice(keyPrefix.length)),
    clear: async () => getPrefixedKeys().forEach((key) => localStorage.removeItem(key)),
  };
}
