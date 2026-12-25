import type { LocalStore } from '../local-store';

/** Clones on read and write like IndexedDB, so a test cannot pass by sharing references with the store */
export function createInMemoryStore(initialItems: Record<string, unknown> = {}): LocalStore {
  const items = new Map<string, unknown>(Object.entries(initialItems));
  return {
    getItem: async (key: string) => (items.has(key) ? structuredClone(items.get(key)) : null),
    setItem: async (key: string, value: unknown) => {
      items.set(key, structuredClone(value));
      return value;
    },
    removeItem: async (key: string) => {
      items.delete(key);
    },
    keys: async () => Array.from(items.keys()),
  } as unknown as LocalStore;
}
