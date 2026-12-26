import { logger } from '@jetstream/shared/client-logger';
import { createIndexedDbStore, isIndexedDbAvailable } from './indexed-db-store';
import { KeyValueStore, KeyValueStoreOptions } from './key-value-store.types';
import { createLocalStorageStore, isLocalStorageUsable } from './local-storage-store';

/**
 * Key-value store that keeps its data in IndexedDB, or in localStorage when IndexedDB cannot be opened.
 *
 * This replaced localforage and uses the same databases, object stores and localStorage keys, because that is where the
 * data of existing users is. Changing any of those names or formats loses their data.
 *
 * Nothing is opened until the store is first used.
 */
export function createKeyValueStore(options: KeyValueStoreOptions): KeyValueStore {
  let openedStore: KeyValueStore | null = null;
  let openingStore: Promise<KeyValueStore> | null = null;

  function getOpenStore(): Promise<KeyValueStore> {
    openingStore ??= openFirstAvailableStore(options).then(
      (store) => {
        openedStore = store;
        return store;
      },
      (ex) => {
        // Allow the next call to try again
        openingStore = null;
        throw ex;
      },
    );
    return openingStore;
  }

  return {
    get backend() {
      return openedStore?.backend ?? null;
    },
    ready: async () => {
      await getOpenStore();
    },
    getItem: async <T>(key: string) => (await getOpenStore()).getItem<T>(key),
    setItem: async <T>(key: string, value: T) => (await getOpenStore()).setItem<T>(key, value),
    removeItem: async (key) => (await getOpenStore()).removeItem(key),
    keys: async () => (await getOpenStore()).keys(),
    clear: async () => (await getOpenStore()).clear(),
  };
}

async function openFirstAvailableStore(options: KeyValueStoreOptions): Promise<KeyValueStore> {
  if (isIndexedDbAvailable()) {
    try {
      const store = createIndexedDbStore(options);
      await store.ready();
      return store;
    } catch (ex) {
      logger.warn('[KEY-VALUE-STORE] Unable to open IndexedDB, falling back to localStorage', ex);
    }
  }
  if (isLocalStorageUsable()) {
    return createLocalStorageStore(options);
  }
  throw new Error('No available storage method found.');
}
