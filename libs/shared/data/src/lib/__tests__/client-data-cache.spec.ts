import { SalesforceOrgUi } from '@jetstream/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getCacheItemHttp, removeCacheItemsForOrg, saveCacheItemHttp } from '../client-data-cache';
import { setLocalStore } from '../local-store';

type LocalStore = NonNullable<Parameters<typeof setLocalStore>[0]>;

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;
const otherOrg = { uniqueId: 'org-2' } as SalesforceOrgUi;
const accountRequest = { method: 'get', url: '/api/describe/Account' };
const contactRequest = { method: 'get', url: '/api/describe/Contact' };

/** Clones on read and write like IndexedDB, so a test cannot pass by sharing references with the store */
function createInMemoryStore(): LocalStore {
  const items = new Map<string, unknown>();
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

describe('removeCacheItemsForOrg', () => {
  beforeEach(() => {
    setLocalStore(createInMemoryStore());
  });

  afterEach(() => {
    setLocalStore(null);
  });

  it('removes matching entries and keeps the rest of the org cache', async () => {
    await saveCacheItemHttp({ name: 'Account' }, accountRequest, org);
    await saveCacheItemHttp({ name: 'Contact' }, contactRequest, org);

    await removeCacheItemsForOrg(org, (cacheKey) => cacheKey.includes('/api/describe/Account'));

    expect(await getCacheItemHttp(accountRequest, org)).toBeNull();
    expect((await getCacheItemHttp(contactRequest, org))?.data).toEqual({ name: 'Contact' });
  });

  it('does not touch other orgs', async () => {
    await saveCacheItemHttp({ name: 'Account' }, accountRequest, org);
    await saveCacheItemHttp({ name: 'Account' }, accountRequest, otherOrg);

    await removeCacheItemsForOrg(org, () => true);

    expect(await getCacheItemHttp(accountRequest, org)).toBeNull();
    expect((await getCacheItemHttp(accountRequest, otherOrg))?.data).toEqual({ name: 'Account' });
  });

  it('does nothing when the org has no cache', async () => {
    await expect(removeCacheItemsForOrg(org, () => true)).resolves.toBeUndefined();
  });
});
