import { logger } from '@jetstream/shared/client-logger';
import { createConcurrencyLimiter } from '@jetstream/shared/utils';
import { ApiResponse, CacheItem, CacheItemWithData, DEFAULT_FEATURE_FLAGS, SalesforceOrgUi } from '@jetstream/types';
import isEmpty from 'lodash/isEmpty';
import {
  forgetEntryRead,
  getReadEntryAge,
  isCacheItemUnchanged,
  removeCacheItemIfUnchanged,
  replaceCacheItemIfUnchanged,
  ServedCacheItem,
  trackEntryRead,
} from './client-data-cache';
import { invalidateAfterDescribeReplaced } from './client-data-cache-invalidation';
import { getApiErrorCode, isApiRequestError } from './client-data-errors';
import { getLocalStore } from './local-store';

/**
 * Checks with Salesforce whether a cached response that was just served has changed, and replaces it if so. Pages that show
 * it are told, so they can read it again. The check runs in the background: it never delays or fails the read that
 * triggered it.
 *
 * An unchanged response is left exactly as it was, including its expiration. Salesforce does not report every change
 * (deleting an object does not affect the list of objects), so entries still have to expire.
 */

/** Checking the same entry again within this time is skipped */
const MIN_CHECK_INTERVAL_MS = 60_000;

/**
 * The limit for entries that were last checked before the user returned to Jetstream, since they may have been in
 * Salesforce Setup. Not zero because switching windows quickly should not send a request every time.
 */
const MIN_CHECK_INTERVAL_AFTER_RETURN_MS = 5_000;

/** Some features read hundreds of cached describes at once, and checking them must not hold up other requests */
const MAX_CONCURRENT_CHECKS = 3;

/** Platforms other than the web app report errors without Salesforce's error code, so the message is matched there */
const SALESFORCE_NOT_FOUND_CODE = 'NOT_FOUND';
const SALESFORCE_NOT_FOUND_MESSAGE = 'The requested resource does not exist';

/** Identifies cached metadata that can be checked in the background */
export type CachedMetadata =
  | { type: 'describeGlobal'; isTooling: boolean }
  | { type: 'describeSObject'; sobject: string; isTooling: boolean }
  /** Queries do not have a `Last-Modified`, so these are run again and compared */
  | { type: 'query'; soql: string; isTooling: boolean };

export interface CachedMetadataChange {
  orgUniqueId: string;
  metadata: CachedMetadata;
}

interface EntryCheck {
  /** Identifies the entry that was checked. An entry saved after a removal has its own age, so it is not held back. */
  entryAge: number;
  startedAt: number;
  isInFlight: boolean;
}

export type SendRevalidationRequest<T> = (lastModified?: string) => Promise<ApiResponse<T>>;

const limitConcurrency = createConcurrencyLimiter(MAX_CONCURRENT_CHECKS);
const checksByEntry = new Map<string, EntryCheck>();
const changeListeners = new Set<(change: CachedMetadataChange) => void>();
const userReturnedListeners = new Set<() => void>();

let userReturnedAt = 0;

let isRevalidationEnabled: boolean = DEFAULT_FEATURE_FLAGS['metadata-background-refresh'];

/**
 * Called with the user's `metadata-background-refresh` flag whenever flags are loaded. The value is pushed in because
 * the flag utilities live in `@jetstream/shared/ui-utils`, which depends on this library.
 */
export function setCacheRevalidationEnabled(isEnabled: boolean) {
  isRevalidationEnabled = isEnabled;
  // Switching tabs changes the visibility, switching between windows that are both visible only changes the focus.
  // Always listen while enabled, a page that is opened later has to know that the user was away.
  if (isEnabled) {
    window.addEventListener('focus', handleUserReturned);
    document.addEventListener('visibilitychange', handleUserReturned);
  } else {
    window.removeEventListener('focus', handleUserReturned);
    document.removeEventListener('visibilitychange', handleUserReturned);
  }
}

export function isCacheRevalidationEnabled() {
  return isRevalidationEnabled;
}

/**
 * Called after cached metadata was replaced because it changed in Salesforce, reading it again returns the new version.
 * Returns a function that removes the listener.
 */
export function onCachedMetadataChanged(listener: (change: CachedMetadataChange) => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

function handleUserReturned() {
  if (document.visibilityState === 'hidden') {
    return;
  }
  userReturnedAt = Date.now();
  userReturnedListeners.forEach((listener) => listener());
}

/**
 * Called when the user comes back to Jetstream from another tab or window, which is when metadata is most likely to have
 * changed. Only called while background checks are enabled. Returns a function that removes the listener.
 */
export function onUserReturned(listener: () => void): () => void {
  userReturnedListeners.add(listener);
  return () => {
    userReturnedListeners.delete(listener);
  };
}

async function publishChange(org: SalesforceOrgUi, metadata: CachedMetadata) {
  if (metadata.type !== 'query') {
    await invalidateAfterDescribeReplaced(org, metadata.type === 'describeSObject' ? metadata.sobject : undefined);
  }
  changeListeners.forEach((listener) => listener({ orgUniqueId: org.uniqueId, metadata }));
}

/**
 * Tells pages about an entry that is not the version this tab read last. It was replaced by another tab that has
 * Jetstream open, or it expired (`item` is null). Checking it with Salesforce would not find that out.
 */
export async function publishIfOutOfDate(org: SalesforceOrgUi, cacheKey: string, item: CacheItem | null, metadata: CachedMetadata) {
  const readAge = getReadEntryAge(org, cacheKey);
  if (readAge === undefined || readAge === item?.age) {
    return;
  }
  // Pages are only told once, even if they fail to read it again
  if (item) {
    trackEntryRead(org, item);
  } else {
    forgetEntryRead(org, cacheKey);
  }
  await publishChange(org, metadata);
}

/** Never rejects, so callers can ignore the returned promise */
export async function revalidateCacheItem<T>(
  org: SalesforceOrgUi,
  item: CacheItemWithData<T>,
  metadata: CachedMetadata,
  sendRequest: SendRevalidationRequest<T>,
): Promise<void> {
  const { lastModified } = item;
  if (!isRevalidationEnabled || (!lastModified && metadata.type !== 'query')) {
    return;
  }
  const check = startCheck(org, item);
  if (!check) {
    return;
  }
  try {
    const served: ServedCacheItem = { store: getLocalStore(), orgId: org.uniqueId, item };
    const replacement = await limitConcurrency(() => fetchAndUpdate(served, () => sendRequest(lastModified)));
    if (replacement) {
      check.entryAge = replacement.item.age;
      trackEntryRead(org, replacement.item);
      if (replacement.isDataChanged) {
        await publishChange(org, metadata);
      }
    }
  } catch (ex) {
    logger.warn('[HTTP][CACHE][REVALIDATE][ERROR]', item.key, ex);
  } finally {
    check.isInFlight = false;
  }
}

function getEntryKey(org: SalesforceOrgUi, cacheKey: string) {
  return `${org.uniqueId}|${cacheKey}`;
}

function wasCheckedRecently({ startedAt }: EntryCheck) {
  const minInterval = startedAt < userReturnedAt ? MIN_CHECK_INTERVAL_AFTER_RETURN_MS : MIN_CHECK_INTERVAL_MS;
  return Date.now() - startedAt < minInterval;
}

/** Returns null if this entry is being checked already or was checked recently */
function startCheck(org: SalesforceOrgUi, { key, age }: CacheItem): EntryCheck | null {
  const entryKey = getEntryKey(org, key);
  const previousCheck = checksByEntry.get(entryKey);
  if (previousCheck?.entryAge === age && (previousCheck.isInFlight || wasCheckedRecently(previousCheck))) {
    return null;
  }
  const check: EntryCheck = { entryAge: age, startedAt: Date.now(), isInFlight: true };
  checksByEntry.set(entryKey, check);
  return check;
}

async function fetchAndUpdate<T>(
  served: ServedCacheItem,
  sendRequest: () => Promise<ApiResponse<T>>,
): Promise<{ item: CacheItem; isDataChanged: boolean } | null> {
  const { item } = served;
  // The flag, the entry or the user can change while the check is waiting for its turn
  if (!isRevalidationEnabled || !(await isCacheItemUnchanged(served))) {
    return null;
  }

  let response: ApiResponse<T>;
  try {
    response = await sendRequest();
  } catch (ex) {
    if (!isNotFoundError(ex)) {
      throw ex;
    }
    const wasRemoved = await removeCacheItemIfUnchanged(served);
    logger.debug('[HTTP][CACHE][REVALIDATE][NOT FOUND]', item.key, { wasRemoved });
    return null;
  }

  if (response.notModified) {
    logger.debug('[HTTP][CACHE][REVALIDATE][NOT MODIFIED]', item.key);
    return null;
  }
  if (isEmpty(response.data)) {
    logger.warn('[HTTP][CACHE][REVALIDATE][EMPTY RESPONSE]', item.key);
    return null;
  }
  const replacement = await replaceCacheItemIfUnchanged(served, response.data, response.lastModified);
  logger.debug('[HTTP][CACHE][REVALIDATE][RESPONSE]', item.key, {
    wasReplaced: !!replacement,
    isDataChanged: !!replacement?.isDataChanged,
  });
  return replacement;
}

/** Whether Salesforce said the object does not exist, either because it was deleted or the user lost access to it */
function isNotFoundError(ex: unknown): boolean {
  return getApiErrorCode(ex) === SALESFORCE_NOT_FOUND_CODE || (isApiRequestError(ex) && ex.message === SALESFORCE_NOT_FOUND_MESSAGE);
}
