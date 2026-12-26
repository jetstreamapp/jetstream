import { SalesforceOrgUi } from '@jetstream/types';
import { AxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getCacheItemHttp, saveCacheItemHttp } from '../client-data-cache';
import { invalidateDescribeCache, invalidateListMetadataCache } from '../client-data-cache-invalidation';
import { setLocalStore } from '../local-store';

type LocalStore = NonNullable<Parameters<typeof setLocalStore>[0]>;

/** Clones on read and write like IndexedDB. Complete enough for the cache to store its entries in any layout. */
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

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;

const getQueryRequest = (query: string): AxiosRequestConfig => ({
  method: 'POST',
  url: '/api/query',
  params: { isTooling: true },
  data: { query },
});

const getListRequest = (): AxiosRequestConfig => ({ method: 'POST', url: '/api/metadata/list', data: { types: [{ type: 'ApexClass' }] } });

/** Save through the real cache, so that the cache key is the one that is used for requests */
const save = (request: AxiosRequestConfig) => saveCacheItemHttp('cached', request, org, true, true);
const isCached = async (request: AxiosRequestConfig) => (await getCacheItemHttp(request, org, true, true)) !== null;

beforeEach(() => {
  setLocalStore(createInMemoryStore());
});

afterEach(() => {
  setLocalStore(null);
});

describe('invalidating responses that were saved to the cache', () => {
  it.each([
    { layout: 'one line', query: `SELECT Id FROM CustomField WHERE DeveloperName = 'Total' LIMIT 1` },
    {
      layout: 'line breaks',
      query: `SELECT Id, Metadata FROM CustomField
      WHERE EntityDefinition.QualifiedApiName = 'Account'
      AND DeveloperName = 'Total'
      LIMIT 1`,
    },
    { layout: 'a line break before each clause', query: `SELECT Id\n  FROM CustomField\n  WHERE DeveloperName = 'Total'\n  LIMIT 1` },
    { layout: 'windows line breaks and tabs', query: `SELECT Id\r\n\tFROM\r\n\t\tEntityParticle\r\n\tORDER BY Label` },
    { layout: 'a trailing line break', query: `SELECT Id FROM RecordType\n` },
  ])('drops a query for object metadata with $layout', async ({ query }) => {
    await save(getQueryRequest(query));
    expect(await isCached(getQueryRequest(query))).toBe(true);

    await invalidateDescribeCache(org, { sobjects: ['Account'] });

    expect(await isCached(getQueryRequest(query))).toBe(false);
  });

  it.each([
    `SELECT Id\nFROM Account\nWHERE Name = 'Total'`,
    `SELECT Id\nFROM LayoutItem__c\nWHERE Name = 'Total'`,
    `SELECT Id\nFROM RecordTypeNote__c`,
  ])('keeps a query for records: %s', async (query) => {
    await save(getQueryRequest(query));
    await invalidateDescribeCache(org);
    expect(await isCached(getQueryRequest(query))).toBe(true);
  });

  it('drops the lists of metadata components and nothing else', async () => {
    const query = getQueryRequest('SELECT Id FROM Account');
    await save(getListRequest());
    await save(query);

    await invalidateListMetadataCache(org);

    expect(await isCached(getListRequest())).toBe(false);
    expect(await isCached(query)).toBe(true);
  });
});
