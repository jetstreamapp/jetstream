import { SalesforceOrgUi } from '@jetstream/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCacheForOrg,
  getCacheItemHttp,
  getCacheItemNonHttp,
  removeCacheItemsForOrg,
  replaceCacheItemIfUnchanged,
  saveCacheItemHttp,
  saveCacheItemNonHttp,
} from '../client-data-cache';
import { LocalStore, setLocalStore } from '../local-store';
import { createInMemoryStore } from './in-memory-local-store';

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;
const otherOrg = { uniqueId: 'org-2' } as SalesforceOrgUi;
const accountRequest = { method: 'get', url: '/api/describe/Account' };
const contactRequest = { method: 'get', url: '/api/describe/Contact' };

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

describe('cache storage', () => {
  let store: LocalStore;

  beforeEach(() => {
    store = createInMemoryStore();
    setLocalStore(store);
  });

  afterEach(() => {
    vi.useRealTimers();
    setLocalStore(null);
  });

  it('keeps every entry when several are saved at the same time', async () => {
    const requests = Array.from({ length: 20 }, (_, i) => ({ method: 'get', url: `/api/describe/Object${i}` }));

    await Promise.all(requests.map((request, i) => saveCacheItemHttp({ index: i }, request, org)));

    const items = await Promise.all(requests.map((request) => getCacheItemHttp<{ index: number }>(request, org)));
    expect(items.map((item) => item?.data.index)).toEqual(requests.map((_, i) => i));
  });

  it('stores one record per entry under the prefix that legacy data adoption skips', async () => {
    await saveCacheItemHttp({ name: 'Account' }, accountRequest, org);
    await saveCacheItemHttp({ name: 'Contact' }, contactRequest, org);

    expect(await store.keys()).toEqual(['HTTP:CACHE:org-1|get|/api/describe/Account', 'HTTP:CACHE:org-1|get|/api/describe/Contact']);
  });

  it('keeps the Last-Modified of a response, and leaves it out when there is none', async () => {
    const lastModified = 'Thu, 24 Dec 2026 19:11:14 GMT';
    await saveCacheItemHttp({ name: 'Account' }, accountRequest, org, false, false, lastModified);
    await saveCacheItemHttp({ name: 'Contact' }, contactRequest, org);

    expect((await getCacheItemHttp(accountRequest, org))?.lastModified).toBe(lastModified);
    expect(await getCacheItemHttp(contactRequest, org)).not.toHaveProperty('lastModified');
  });

  it('clears one org without touching an org whose id starts with the same characters', async () => {
    const longerOrg = { uniqueId: 'org-10' } as SalesforceOrgUi;
    const separatorOrg = { uniqueId: 'org-1|get' } as SalesforceOrgUi;
    await saveCacheItemHttp({ name: 'Account' }, accountRequest, org);
    await saveCacheItemHttp({ name: 'Account' }, accountRequest, longerOrg);
    await saveCacheItemHttp({ name: 'Account' }, accountRequest, separatorOrg);

    await clearCacheForOrg(org);

    expect(await getCacheItemHttp(accountRequest, org)).toBeNull();
    expect(await getCacheItemHttp(accountRequest, longerOrg)).not.toBeNull();
    expect(await getCacheItemHttp(accountRequest, separatorOrg)).not.toBeNull();
  });

  it('clears entries that did not come from a request', async () => {
    await saveCacheItemNonHttp({ flow: 'Account' }, org, 'PROCESS_BUILDERS');
    expect((await getCacheItemNonHttp(org, 'PROCESS_BUILDERS'))?.data).toEqual({ flow: 'Account' });

    await clearCacheForOrg(org);

    expect(await getCacheItemNonHttp(org, 'PROCESS_BUILDERS')).toBeNull();
  });

  // Some callers start a clear and read again without waiting for it
  it('does not serve an entry to a read that starts right after a clear', async () => {
    await saveCacheItemHttp({ name: 'Account' }, accountRequest, org);

    const clearPromise = clearCacheForOrg(org);

    expect(await getCacheItemHttp(accountRequest, org)).toBeNull();
    await clearPromise;
  });

  it('removes an entry when a read finds it expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await saveCacheItemHttp({ name: 'Account' }, accountRequest, org);
    vi.setSystemTime(Date.now() + 1000 * 60 * 60 * 24 * 3 + 1);

    expect(await getCacheItemHttp(accountRequest, org)).toBeNull();
    expect(await store.keys()).toEqual([]);
  });

  it.each([
    ['reading the cache', () => getCacheItemHttp(accountRequest, org)],
    ['clearing an org', () => clearCacheForOrg(org)],
  ])('deletes the records that used to hold all of the responses of an org when %s', async (_, useCache) => {
    const legacyRecord = { 'get|/api/describe/Account': { age: 1, exp: Date.now() + 100_000, key: 'get|/api/describe/Account', data: {} } };
    store = createInMemoryStore({ 'HTTP:CACHE:org-1': legacyRecord, 'HTTP:CACHE:org-2': legacyRecord, 'USER:PREFERENCES': { a: 1 } });
    setLocalStore(store);

    await useCache();

    await vi.waitFor(async () => expect(await store.keys()).toEqual(['USER:PREFERENCES']));
  });

  it('keeps saving and reading after a write fails, such as when the browser is out of space', async () => {
    vi.spyOn(store, 'setItem').mockRejectedValueOnce(new DOMException('No space left', 'QuotaExceededError'));

    const [failedItem, savedItem] = await Promise.all([
      saveCacheItemHttp({ name: 'Account' }, accountRequest, org),
      saveCacheItemHttp({ name: 'Contact' }, contactRequest, org),
    ]);

    expect(failedItem).toBeUndefined();
    expect(savedItem?.data).toEqual({ name: 'Contact' });
    expect(await getCacheItemHttp(accountRequest, org)).toBeNull();
    expect((await getCacheItemHttp(contactRequest, org))?.data).toEqual({ name: 'Contact' });

    await saveCacheItemHttp({ name: 'Account' }, accountRequest, org);
    expect((await getCacheItemHttp(accountRequest, org))?.data).toEqual({ name: 'Account' });
  });

  it('does not put back an entry that is removed while it is being replaced', async () => {
    const item = await saveCacheItemHttp({ name: 'Account' }, accountRequest, org);
    if (!item) {
      throw new Error('Expected the entry to be saved');
    }

    const [replacedItem] = await Promise.all([
      replaceCacheItemIfUnchanged({ store, orgId: org.uniqueId, item }, { name: 'Changed' }),
      clearCacheForOrg(org),
    ]);

    expect(replacedItem).not.toBeNull();
    expect(await getCacheItemHttp(accountRequest, org)).toBeNull();
  });
});
