import type { KeyValueStore } from '@jetstream/shared/data';
import browser from 'webextension-polyfill';

/**
 * Key-value store backed by `browser.storage.local`, for pages that are not owned by Jetstream.
 *
 * Keys have no prefix, so this shares its storage with everything else the extension keeps there (e.g. `options`), and
 * `keys` and `clear` apply to all of it.
 */
export function createExtensionStorageStore(): KeyValueStore {
  return {
    backend: 'extensionStorage',
    ready: async () => undefined,
    getItem: async <T>(key: string) => ((await browser.storage.local.get(key))[key] as T | undefined) ?? null,
    setItem: async <T>(key: string, value: T) => {
      const storedValue = (value ?? null) as T;
      await browser.storage.local.set({ [key]: storedValue });
      return storedValue;
    },
    removeItem: (key) => browser.storage.local.remove(key),
    keys: async () => Object.keys(await browser.storage.local.get(null)),
    clear: () => browser.storage.local.clear(),
  };
}
