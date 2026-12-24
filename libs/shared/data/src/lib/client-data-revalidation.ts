import { logger } from '@jetstream/shared/client-logger';
import { createConcurrencyLimiter } from '@jetstream/shared/utils';
import { ApiResponse, CacheItem, CacheItemWithData, DEFAULT_FEATURE_FLAGS, SalesforceOrgUi } from '@jetstream/types';
import isEmpty from 'lodash/isEmpty';
import { isCacheItemUnchanged, removeCacheItemIfUnchanged, replaceCacheItemIfUnchanged, ServedCacheItem } from './client-data-cache';
import { getApiErrorCode, isApiRequestError } from './client-data-errors';
import { getLocalStore } from './local-store';

/**
 * Checks with Salesforce whether a cached response that was just served has changed, and replaces it if so, so the next
 * read is current. The check runs in the background: it never delays or fails the read that triggered it.
 *
 * An unchanged response is left exactly as it was, including its expiration. Salesforce does not report every change
 * (deleting an object does not affect the list of objects), so entries still have to expire.
 */

/** Checking the same entry again within this time is skipped */
const MIN_CHECK_INTERVAL_MS = 60_000;

/** Some features read hundreds of cached describes at once, and checking them must not hold up other requests */
const MAX_CONCURRENT_CHECKS = 3;

/** Platforms other than the web app report errors without Salesforce's error code, so the message is matched there */
const SALESFORCE_NOT_FOUND_CODE = 'NOT_FOUND';
const SALESFORCE_NOT_FOUND_MESSAGE = 'The requested resource does not exist';

interface EntryCheck {
  /** Identifies the entry that was checked. An entry saved after a removal has its own age, so it is not held back. */
  entryAge: number;
  startedAt: number;
  isInFlight: boolean;
}

export type SendRevalidationRequest<T> = (lastModified: string) => Promise<ApiResponse<T>>;

const limitConcurrency = createConcurrencyLimiter(MAX_CONCURRENT_CHECKS);
const checksByEntry = new Map<string, EntryCheck>();

let isRevalidationEnabled: boolean = DEFAULT_FEATURE_FLAGS['metadata-background-refresh'];

/**
 * Called with the user's `metadata-background-refresh` flag whenever flags are loaded. The value is pushed in because
 * the flag utilities live in `@jetstream/shared/ui-utils`, which depends on this library.
 */
export function setCacheRevalidationEnabled(isEnabled: boolean) {
  isRevalidationEnabled = isEnabled;
}

/** Never rejects, so callers can ignore the returned promise */
export async function revalidateCacheItem<T>(
  org: SalesforceOrgUi,
  item: CacheItemWithData<T>,
  sendRequest: SendRevalidationRequest<T>,
): Promise<void> {
  const { lastModified } = item;
  if (!isRevalidationEnabled || !lastModified) {
    return;
  }
  const check = startCheck(org, item);
  if (!check) {
    return;
  }
  try {
    const served: ServedCacheItem = { store: getLocalStore(), orgId: org.uniqueId, item };
    const newItem = await limitConcurrency(() => fetchAndUpdate(served, () => sendRequest(lastModified)));
    if (newItem) {
      check.entryAge = newItem.age;
    }
  } catch (ex) {
    logger.warn('[HTTP][CACHE][REVALIDATE][ERROR]', item.key, ex);
  } finally {
    check.isInFlight = false;
  }
}

/** Returns null if this entry is being checked already or was checked recently */
function startCheck(org: SalesforceOrgUi, { key, age }: CacheItem): EntryCheck | null {
  const entryKey = `${org.uniqueId}|${key}`;
  const previousCheck = checksByEntry.get(entryKey);
  if (previousCheck?.entryAge === age && (previousCheck.isInFlight || Date.now() - previousCheck.startedAt < MIN_CHECK_INTERVAL_MS)) {
    return null;
  }
  const check: EntryCheck = { entryAge: age, startedAt: Date.now(), isInFlight: true };
  checksByEntry.set(entryKey, check);
  return check;
}

async function fetchAndUpdate<T>(served: ServedCacheItem, sendRequest: () => Promise<ApiResponse<T>>): Promise<CacheItem | null> {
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
  const newItem = await replaceCacheItemIfUnchanged(served, response.data, response.lastModified);
  logger.debug('[HTTP][CACHE][REVALIDATE][MODIFIED]', item.key, { wasReplaced: !!newItem });
  return newItem;
}

/** Whether Salesforce said the object does not exist, either because it was deleted or the user lost access to it */
function isNotFoundError(ex: unknown): boolean {
  return getApiErrorCode(ex) === SALESFORCE_NOT_FOUND_CODE || (isApiRequestError(ex) && ex.message === SALESFORCE_NOT_FOUND_MESSAGE);
}
