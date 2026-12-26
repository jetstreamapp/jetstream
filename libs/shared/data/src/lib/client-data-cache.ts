/* eslint-disable @typescript-eslint/no-explicit-any */
import { logger } from '@jetstream/shared/client-logger';
import { INDEXED_DB } from '@jetstream/shared/constants';
import { REGEX } from '@jetstream/shared/utils';
import { CacheItem, CacheItemWithData, QueryHistoryItem, SalesforceOrgUi } from '@jetstream/types';
import { AxiosRequestConfig } from 'axios';
import isEqual from 'lodash/isEqual';
import isString from 'lodash/isString';
import { getLocalStore, isActiveLocalStore, LocalStore } from './local-store';

/**
 * Every cached response is its own record, so reading or writing one never loads the others and concurrent writes
 * cannot drop each other's entries. Records are named `HTTP:CACHE:<encoded org id>|<cache key>`.
 */

// 3 days
const CACHE_TTL = 1000 * 60 * 60 * 24 * 3;

/** An encoded org id never contains this, so the prefix of one org cannot match the records of another */
const ENTRY_SEPARATOR = '|';

/** A cached response as it was when it was read, used to detect that the stored one has changed since */
export interface ServedCacheItem {
  store: LocalStore;
  orgId: string;
  item: CacheItem;
}

function getOrgRecordPrefix(orgId: string) {
  return `${INDEXED_DB.KEYS.httpCache}:${encodeURIComponent(orgId)}${ENTRY_SEPARATOR}`;
}

function getRecordKey(orgId: string, cacheKey: string) {
  return `${getOrgRecordPrefix(orgId)}${cacheKey}`;
}

/** The age of each cached response, by record key, as this tab read it last. Another tab can have replaced it since. */
const readEntryAges = new Map<string, number>();

/** Call when a cached response was served to a page, or saved from a response that was */
export function trackEntryRead(org: SalesforceOrgUi, { key, age }: CacheItem) {
  readEntryAges.set(getRecordKey(org.uniqueId, key), age);
}

export function getReadEntryAge(org: SalesforceOrgUi, cacheKey: string): number | undefined {
  return readEntryAges.get(getRecordKey(org.uniqueId, cacheKey));
}

export function forgetEntryRead(org: SalesforceOrgUi, cacheKey: string) {
  readEntryAges.delete(getRecordKey(org.uniqueId, cacheKey));
}

let pendingMutation: Promise<unknown> = Promise.resolve();

/**
 * Runs changes to the cache one at a time. A change that reads before it writes (see `replaceCacheItemIfUnchanged`)
 * would otherwise be able to put back an entry that was removed between its read and its write.
 */
function runMutation<T>(mutation: () => Promise<T>): Promise<T> {
  const result = pendingMutation.then(mutation);
  pendingMutation = result.catch(() => undefined);
  return result;
}

const storesWithoutLegacyRecords = new WeakSet<LocalStore>();

/**
 * Deletes the records from when all of an org's responses were stored in one (`HTTP:CACHE:<org id>`), which can be many
 * megabytes. Nothing reads them anymore, and they are not migrated because the cache is refilled as it is used.
 */
async function removeLegacyRecords(store: LocalStore) {
  if (storesWithoutLegacyRecords.has(store)) {
    return;
  }
  storesWithoutLegacyRecords.add(store);
  try {
    const legacyKeys = (await store.keys()).filter(
      (key) => key.startsWith(`${INDEXED_DB.KEYS.httpCache}:`) && !key.includes(ENTRY_SEPARATOR),
    );
    await Promise.all(legacyKeys.map((key) => store.removeItem(key)));
  } catch (ex) {
    logger.log('[HTTP][CACHE][ERROR]', ex);
  }
}

function getCacheStore(): LocalStore {
  const store = getLocalStore();
  removeLegacyRecords(store);
  return store;
}

export function isExpired(priorCacheTime: number): boolean {
  return new Date().getTime() > priorCacheTime;
}

/**
 * Removes everything that is cached for the org. Nothing that shows the removed responses loads them again by itself, so
 * what was read is remembered and those pages are told to the next time they are checked.
 */
export async function clearCacheForOrg(org: SalesforceOrgUi) {
  await removeCacheItemsForOrg(org, () => true, { keepReadAges: true });
}

/**
 * Remove only the cached responses whose cache key matches, leaving the rest of the org's cache in place.
 * Keys are formatted as `method|url|params|body`, see `getCacheKeyForHttp`.
 */
export async function removeCacheItemsForOrg(
  org: SalesforceOrgUi,
  shouldRemove: (cacheKey: string) => boolean,
  { keepReadAges = false }: { keepReadAges?: boolean } = {},
) {
  const recordPrefix = getOrgRecordPrefix(org.uniqueId);
  const isMatch = (recordKey: string) => recordKey.startsWith(recordPrefix) && shouldRemove(recordKey.slice(recordPrefix.length));

  // Whoever invalidates entries also loads them again, so pages do not have to be told that they are missing
  if (!keepReadAges) {
    Array.from(readEntryAges.keys())
      .filter(isMatch)
      .forEach((recordKey) => readEntryAges.delete(recordKey));
  }

  try {
    const store = getCacheStore();
    await runMutation(async () => {
      const recordKeys = (await store.keys()).filter(isMatch);
      await Promise.all(recordKeys.map((recordKey) => store.removeItem(recordKey)));
      logger.log('[HTTP][CACHE][REMOVED]', recordKeys);
    });
  } catch (ex) {
    logger.log('[HTTP][CACHE][ERROR]', ex);
  }
}

export async function clearQueryHistoryForOrg(org: SalesforceOrgUi) {
  try {
    const queryHistory = (await getLocalStore().getItem<Record<string, QueryHistoryItem | undefined>>(INDEXED_DB.KEYS.queryHistory)) || {};
    for (const [key] of Object.entries(queryHistory)) {
      if (key.startsWith(org.uniqueId)) {
        queryHistory[key] = undefined;
      }
    }
    await getLocalStore().setItem(INDEXED_DB.KEYS.queryHistory, JSON.parse(JSON.stringify(queryHistory)));
    logger.log('[QUERY-HISTORY][REMOVED]');
  } catch (ex) {
    logger.log('[QUERY-HISTORY][ERROR]', ex);
  }
}

function createCacheItem<T>(cacheKey: string, data: T, lastModified?: string): CacheItemWithData<T> {
  const now = Date.now();
  return { age: now, exp: now + CACHE_TTL, key: cacheKey, data, ...(lastModified ? { lastModified } : {}) };
}

async function readCacheItem<T>(orgId: string, cacheKey: string): Promise<CacheItemWithData<T> | null> {
  const store = getCacheStore();
  // Not every caller waits for a clear to finish before reading again
  await pendingMutation;
  const item = await store.getItem<CacheItemWithData<T>>(getRecordKey(orgId, cacheKey));
  if (!item) {
    return null;
  }
  if (isExpired(item.exp)) {
    await removeCacheItemIfUnchanged({ store, orgId, item });
    return null;
  }
  return item;
}

async function writeCacheItem<T>(orgId: string, cacheKey: string, data: T, lastModified?: string): Promise<CacheItemWithData<T>> {
  const store = getCacheStore();
  const cacheItem = createCacheItem(cacheKey, data, lastModified);
  await runMutation(() => store.setItem(getRecordKey(orgId, cacheKey), cacheItem));
  return cacheItem;
}

/**
 * Applies a change only while the entry that was served is still the one stored and its store still belongs to the
 * signed-in user, so work that started before an invalidation, a refresh or a user switch cannot undo it.
 */
function mutateIfUnchanged(
  { store, orgId, item }: ServedCacheItem,
  mutation: (recordKey: string, storedItem: CacheItemWithData<unknown>) => Promise<unknown>,
): Promise<boolean> {
  return runMutation(async () => {
    const recordKey = getRecordKey(orgId, item.key);
    const storedItem = await store.getItem<CacheItemWithData<unknown>>(recordKey);
    if (!isActiveLocalStore(store) || storedItem?.age !== item.age) {
      return false;
    }
    await mutation(recordKey, storedItem);
    return true;
  });
}

/** Whether a served entry is still the one stored, for the signed-in user */
export function isCacheItemUnchanged(served: ServedCacheItem): Promise<boolean> {
  return mutateIfUnchanged(served, async () => undefined);
}

/**
 * Replaces a served entry with a newer response, returning null if the entry was left alone because the stored one had
 * changed or because the response is the same.
 *
 * The data is compared with the stored entry instead of the served one, which callers are free to modify.
 */
export async function replaceCacheItemIfUnchanged<T>(
  served: ServedCacheItem,
  data: T,
  lastModified?: string,
): Promise<{ item: CacheItemWithData<T>; isDataChanged: boolean } | null> {
  const item = createCacheItem(served.item.key, data, lastModified);
  let isDataChanged = false;
  let wasReplaced = false;
  await mutateIfUnchanged(served, async (recordKey, storedItem) => {
    isDataChanged = !isEqual(storedItem.data, data);
    if (isDataChanged || storedItem.lastModified !== lastModified) {
      await served.store.setItem(recordKey, item);
      wasReplaced = true;
    }
  });
  return wasReplaced ? { item, isDataChanged } : null;
}

/** Removes a served entry, returning false if the stored entry had changed */
export function removeCacheItemIfUnchanged(served: ServedCacheItem): Promise<boolean> {
  return mutateIfUnchanged(served, (recordKey) => served.store.removeItem(recordKey));
}

/**
 * Get cached data from HTTP prior request
 *
 * @param data
 * @param config
 * @param org
 * @param useQueryParamsInCacheKey
 */
export async function getCacheItemHttp<T>(
  config: AxiosRequestConfig,
  org?: SalesforceOrgUi,
  useQueryParamsInCacheKey?: boolean,
  useBodyInCacheKey?: boolean,
): Promise<CacheItemWithData<T> | null> {
  try {
    return await readCacheItem<T>(org?.uniqueId || 'unset', getCacheKeyForHttp(config, useQueryParamsInCacheKey, useBodyInCacheKey));
  } catch (ex) {
    logger.log('[HTTP][CACHE][ERROR]', ex);
  }
  return null;
}

/**
 * Get cache from non-http
 *
 * @param data
 * @param config
 * @param org
 * @param useQueryParamsInCacheKey
 */
export async function getCacheItemNonHttp<T>(org: SalesforceOrgUi, key: string): Promise<CacheItemWithData<T> | null> {
  try {
    return await readCacheItem<T>(org.uniqueId, getCacheKeyForNonHttp(key));
  } catch (ex) {
    logger.log('[HTTP][CACHE][ERROR]', ex);
  }
  return null;
}

/**
 * SAVE ITEM TO CACHE
 * @param data
 * @param config
 * @param org
 * @param useQueryParamsInCacheKey
 * @param useBodyInCacheKey
 * @param lastModified Salesforce's `Last-Modified` for the response, which allows it to be revalidated
 */
export async function saveCacheItemHttp<T>(
  data: any,
  config: AxiosRequestConfig,
  org?: SalesforceOrgUi,
  useQueryParamsInCacheKey?: boolean,
  useBodyInCacheKey?: boolean,
  lastModified?: string,
): Promise<CacheItemWithData<T> | undefined> {
  try {
    const cacheKey = getCacheKeyForHttp(config, useQueryParamsInCacheKey, useBodyInCacheKey);
    return await writeCacheItem<T>(org?.uniqueId || 'unset', cacheKey, data, lastModified);
  } catch (ex) {
    logger.log('[HTTP][CACHE][ERROR]', ex);
    return undefined;
  }
}

export async function saveCacheItemNonHttp<T>(data: T, org: SalesforceOrgUi, key: string): Promise<CacheItemWithData<T> | undefined> {
  try {
    return await writeCacheItem<T>(org?.uniqueId || 'unset', getCacheKeyForNonHttp(key), data);
  } catch (ex) {
    logger.log('[HTTP][CACHE][ERROR]', ex);
    return undefined;
  }
}

/**
 * Gets cache key HTTP requests
 *
 * @param key
 * @returns
 */
export function getCacheKeyForHttp(config: AxiosRequestConfig, useQueryParamsInCacheKey?: boolean, useBodyInCacheKey?: boolean) {
  const cacheKeys = [config.method, config.url];
  if (useQueryParamsInCacheKey && config.params) {
    cacheKeys.push(
      Object.keys(config.params)
        .sort()
        .map((key) => `${key}=${config.params[key]}`)
        .join('|'),
    );
  }
  if (useBodyInCacheKey && config.data) {
    let data = config.data;
    if (!isString(data)) {
      data = JSON.stringify(data);
    }
    data = data.replace(REGEX.NOT_ALPHANUMERIC_OR_UNDERSCORE, '');
    cacheKeys.push(data);
  }
  const cacheKey = `${cacheKeys.join('|')}`;
  return cacheKey;
}

/**
 * Gets cache key for arbitrary cached items that are not from HTTP
 *
 * @param key
 * @returns
 */
function getCacheKeyForNonHttp(key: string) {
  const cacheKeys = ['_', key];
  const cacheKey = `${cacheKeys.join('|')}`;
  return cacheKey;
}
