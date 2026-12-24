import { logger } from '@jetstream/shared/client-logger';
import { describeSObject } from '@jetstream/shared/data';
import { REGEX } from '@jetstream/shared/utils';
import { QueryHistoryItem, SalesforceOrgUi } from '@jetstream/types';
import { parseQuery } from '@jetstreamapp/soql-parser-js';
import { max } from 'date-fns/max';
import Dexie from 'dexie';
import { normalizeFolder } from './query-library.utils';
import { markTransactionAsRemote } from './sync/sync-capture.middleware';
import { getDexieDb, getHashedRecordKey, SyncableTables, wrapApiWithReopenOnDatabaseClosed } from './ui-db';

export const queryHistoryDb = wrapApiWithReopenOnDatabaseClosed({
  getAllQueryHistory,
  getOrInitQueryHistoryItem,
  saveQueryHistoryItem,
  setAsFavorite,
  updateCustomLabel,
  updateSavedQuery,
  moveSavedQueryToFolder,
  renameSavedQueryFolder,
  removeSavedQueryFolder,
  deleteAllQueryHistoryForOrgExceptFavorites,
  repairFavoriteIndex,
  TEMP_deleteItem,
});

function generateKey(orgUniqueId: string, sObject: string, soql: string): QueryHistoryItem['key'] {
  return `${SyncableTables.query_history.keyPrefix}_${orgUniqueId}:${sObject}${soql.replace(
    REGEX.NOT_ALPHANUMERIC_OR_UNDERSCORE,
    '',
  )}`.toLowerCase() as QueryHistoryItem['key'];
}

/**
 * SOQL reduced to what makes two queries the same: whitespace and the case of keywords and names are ignored, while
 * operators, punctuation and the exact text of string literals are kept.
 */
function normalizeSoqlForComparison(soql: string): string {
  return soql
    .split(/('(?:\\.|[^'\\])*')/)
    .map((segment, i) => {
      const isStringLiteral = i % 2 === 1;
      if (isStringLiteral) {
        return segment;
      }
      return segment
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .replace(/ ?([^\w ]) ?/g, '$1')
        .trim();
    })
    .join('');
}

/**
 * Finds the record that holds a query, or the key to store it under.
 *
 * `generateKey` drops operators and punctuation, so different queries can share its key. It stays the first choice
 * because every existing record, synced copy and older client uses it. Only a query that finds the key taken by a
 * different query is stored under a key that also includes a hash of its SOQL.
 */
async function findQueryHistoryRecord(
  orgUniqueId: string,
  sObject: string,
  soql: string,
): Promise<{ key: QueryHistoryItem['key']; existingItem?: QueryHistoryItem }> {
  const { query_history } = getDexieDb();
  const normalizedSoql = normalizeSoqlForComparison(soql);
  const key = generateKey(orgUniqueId, sObject, soql);
  const itemWithKey = await query_history.get(key);
  if (itemWithKey && normalizeSoqlForComparison(itemWithKey.soql) === normalizedSoql) {
    return { key, existingItem: itemWithKey };
  }
  const distinctKey: QueryHistoryItem['key'] = `${key}_${await getHashedRecordKey(normalizedSoql)}`;
  const itemWithDistinctKey = await query_history.get(distinctKey);
  if (itemWithDistinctKey) {
    return { key: distinctKey, existingItem: itemWithDistinctKey };
  }
  return { key: itemWithKey ? distinctKey : key };
}

async function getAllQueryHistory(): Promise<QueryHistoryItem[]> {
  return await getDexieDb().query_history.toArray();
}

async function setAsFavorite(
  key: QueryHistoryItem['key'],
  isFavorite: boolean,
  customLabel?: string,
): Promise<QueryHistoryItem | undefined> {
  const dexieDb = getDexieDb();
  // Every edit bumps updatedAt - it is what decides which device wins when both changed the record
  const updates: Partial<QueryHistoryItem> = { isFavorite, updatedAt: new Date() };
  // update custom label if provided
  if (customLabel) {
    updates.customLabel = customLabel;
  }
  await dexieDb.query_history.update(key, updates);
  return await dexieDb.query_history.get(key);
}

async function updateCustomLabel(key: QueryHistoryItem['key'], customLabel: string | null): Promise<QueryHistoryItem | undefined> {
  const dexieDb = getDexieDb();
  const updates: Partial<QueryHistoryItem> = { customLabel: customLabel || null, updatedAt: new Date() };
  await dexieDb.query_history.update(key, updates);
  return await dexieDb.query_history.get(key);
}

async function updateSavedQuery(
  org: SalesforceOrgUi,
  oldItem: QueryHistoryItem,
  newSoql: string,
  newLabel: string,
  isTooling: boolean,
  /** Folder to file the query in (`null` for none); when omitted the edited item keeps its current one */
  folder?: string | null,
): Promise<QueryHistoryItem> {
  const dexieDb = getDexieDb();
  newSoql = newSoql.trim();
  newLabel = newLabel.trim();

  const nextFolder = folder === undefined ? oldItem.folder : normalizeFolder(folder);

  let sObject = parseQuery(newSoql).sObject || oldItem.sObject;

  const { key: newKey, existingItem } = await findQueryHistoryRecord(org.uniqueId, sObject, newSoql);

  // Check if the new query already exists
  // Only ANOTHER record holding the new query is a collision - when the SOQL is unchanged the record is the item's own,
  // and merging it with itself would double its run count
  const existingNewItem = newKey === oldItem.key ? undefined : existingItem;

  if (existingNewItem) {
    // TODO: should probably use getOrInitQueryHistoryItem
    // If the new query already exists, merge the metadata
    const updatedItem: QueryHistoryItem = {
      ...existingNewItem,
      soql: newSoql,
      customLabel: newLabel === existingNewItem.label ? null : newLabel,
      runCount: oldItem.runCount + existingNewItem.runCount,
      isFavorite: true,
      // Without an explicit folder the surviving query keeps its own
      folder: folder === undefined ? existingNewItem.folder : nextFolder,
      lastRun: max([oldItem.lastRun, existingNewItem.lastRun]),
      updatedAt: new Date(),
    };

    await dexieDb.transaction('rw', dexieDb.query_history, async () => {
      // Update the existing item with merged metadata
      await dexieDb.query_history.put(updatedItem);

      if (oldItem.key !== newKey) {
        // Delete the old item
        await dexieDb.query_history.delete(oldItem.key);
      }
    });

    return updatedItem;
  } else {
    // If object changed, ensure sobject label gets updated
    let sObjectLabel = oldItem.label;
    if (sObject !== oldItem.sObject) {
      const resultsWithCache = await describeSObject(org, sObject, isTooling);
      const results = resultsWithCache.data;
      sObject = results.name;
      sObjectLabel = results.label;
    }

    // Create new item with updated SOQL but preserve metadata
    const newItem: QueryHistoryItem = {
      ...oldItem,
      // The count belongs to the query that produced it, so it does not carry over to different SOQL
      recordCount: oldItem.key === newKey ? oldItem.recordCount : null,
      key: newKey,
      hashedKey: await getHashedRecordKey(newKey),
      sObject,
      label: sObjectLabel,
      customLabel: newLabel === sObjectLabel ? null : newLabel,
      soql: newSoql,
      folder: nextFolder,
      updatedAt: new Date(),
    };

    await dexieDb.transaction('rw', dexieDb.query_history, async () => {
      // Save the new item
      await dexieDb.query_history.put(newItem);

      if (oldItem.key !== newKey) {
        // Delete the old item
        await dexieDb.query_history.delete(oldItem.key);
      }
    });

    return newItem;
  }
}

async function getOrInitQueryHistoryItem(
  org: SalesforceOrgUi,
  soql: string,
  sObject: string,
  sObjectLabel?: string,
  customLabel?: string,
  isTooling = false,
): Promise<QueryHistoryItem> {
  // FIXME: isTooling should be part of key - not a huge deal either way but could have some edge-cases for the few duplicate objects
  const { key, existingItem } = await findQueryHistoryRecord(org.uniqueId, sObject, soql);

  sObjectLabel = sObjectLabel || existingItem?.label;

  if (!sObjectLabel) {
    const resultsWithCache = await describeSObject(org, sObject, isTooling);
    const results = resultsWithCache.data;
    sObject = results.name;
    sObjectLabel = results.label;
  }

  const queryHistoryItem: QueryHistoryItem = {
    key,
    hashedKey: existingItem?.hashedKey ?? (await getHashedRecordKey(key)),
    label: sObjectLabel,
    customLabel: existingItem?.customLabel ?? customLabel,
    soql,
    org: org.uniqueId,
    runCount: existingItem?.runCount || 0,
    recordCount: existingItem?.recordCount,
    folder: existingItem?.folder,
    sObject,
    lastRun: new Date(),
    isTooling,
    isFavorite: existingItem?.isFavorite ?? false,
    createdAt: existingItem?.createdAt || new Date(),
    updatedAt: new Date(),
  };

  return queryHistoryItem;
}

async function saveQueryHistoryItem(
  org: SalesforceOrgUi,
  soql: string,
  sObject: string,
  {
    customLabel,
    incrementRunCount,
    isFavorite,
    isTooling,
    recordCount,
    sObjectLabel,
    folder,
  }: {
    sObjectLabel?: string;
    customLabel?: string;
    isFavorite?: boolean;
    isTooling?: boolean;
    incrementRunCount?: boolean;
    recordCount?: number;
    /** Folder to file the query in (`null` for none); when omitted an existing item keeps its current one */
    folder?: string | null;
  } = {},
): Promise<QueryHistoryItem> {
  const queryHistoryItem = await getOrInitQueryHistoryItem(org, soql, sObject, sObjectLabel, customLabel, isTooling);

  if (incrementRunCount) {
    queryHistoryItem.runCount++;
  }

  queryHistoryItem.isFavorite = isFavorite ?? queryHistoryItem.isFavorite;
  queryHistoryItem.label = sObjectLabel ?? queryHistoryItem.label;
  queryHistoryItem.customLabel = customLabel ?? queryHistoryItem.customLabel;
  queryHistoryItem.isTooling = isTooling ?? queryHistoryItem.isTooling;
  queryHistoryItem.recordCount = recordCount ?? queryHistoryItem.recordCount;
  if (folder !== undefined) {
    queryHistoryItem.folder = normalizeFolder(folder);
  }

  await getDexieDb().query_history.put(queryHistoryItem);
  return queryHistoryItem;
}

/** Saved queries, optionally limited to one org, read through the favorite index */
function getSavedQueries(orgUniqueId?: string) {
  const table = getDexieDb().query_history;
  return orgUniqueId ? table.where({ org: orgUniqueId, isFavoriteIdx: 'true' }) : table.where('isFavoriteIdx').equals('true');
}

/**
 * Moves every saved query in a folder to another folder and returns the folder name used.
 * Folder names are matched case-insensitively, so an existing folder with the same name (in any org) absorbs the
 * queries under its own spelling. Blank or unchanged names are a no-op.
 *
 * @param orgUniqueId limits the change to one org's saved queries; all orgs when omitted
 */
async function renameSavedQueryFolder(folder: string, newFolder: string, orgUniqueId?: string): Promise<string> {
  const normalized = normalizeFolder(newFolder);
  if (!normalized || normalized === folder) {
    return folder;
  }
  const lowerCased = normalized.toLowerCase();
  // Only the queries this rename rewrites are excluded - the same folder in an org outside the rename scope keeps its
  // spelling and still counts as an existing folder, so a scoped case-only rename cannot split one folder in two
  const isRenamed = (item: QueryHistoryItem) => item.folder === folder && (!orgUniqueId || item.org === orgUniqueId);
  const existingFolder = (await getSavedQueries().toArray())
    .filter((item) => !isRenamed(item))
    .map((item) => item.folder)
    .find((existing): existing is string => !!existing && existing.toLowerCase() === lowerCased);
  const targetFolder = existingFolder ?? normalized;
  if (targetFolder === folder) {
    return folder;
  }
  await setFolderForSavedQueriesIn(folder, targetFolder, orgUniqueId);
  return targetFolder;
}

/** Files one saved query in a folder (`null` to un-file it), e.g. after it is dragged onto a folder */
async function moveSavedQueryToFolder(key: QueryHistoryItem['key'], folder: string | null): Promise<void> {
  const dexieDb = getDexieDb();
  const normalized = normalizeFolder(folder);
  await dexieDb.transaction('rw', dexieDb.query_history, async () => {
    const item = await dexieDb.query_history.get(key);
    if (!item || (item.folder || null) === normalized) {
      return;
    }
    // put (not modify) so the change goes through the same write path sync captures for every other edit
    await dexieDb.query_history.put({ ...item, folder: normalized, updatedAt: new Date() });
  });
}

/**
 * Removes the folder by un-filing its queries - the queries stay saved
 *
 * @param orgUniqueId limits the change to one org's saved queries; all orgs when omitted
 */
async function removeSavedQueryFolder(folder: string, orgUniqueId?: string): Promise<void> {
  await setFolderForSavedQueriesIn(folder, null, orgUniqueId);
}

async function setFolderForSavedQueriesIn(folder: string, newFolder: string | null, orgUniqueId?: string): Promise<void> {
  const dexieDb = getDexieDb();
  await dexieDb.transaction('rw', dexieDb.query_history, async () => {
    const items = await getSavedQueries(orgUniqueId)
      .filter((item) => item.folder === folder)
      .toArray();
    const updatedAt = new Date();
    // put (not modify) so each change goes through the same write path sync captures for every other edit
    await dexieDb.query_history.bulkPut(items.map((item) => ({ ...item, folder: newFolder, updatedAt })));
  });
}

/**
 * Restores `isFavoriteIdx` where it no longer matches `isFavorite` and returns how many records were fixed.
 * Re-running a query used to drop the field (see the `updating` hook in `db-hooks`), which hid saved queries from every
 * lookup through that index. The field is derived locally, so the repair is not queued for sync.
 */
async function repairFavoriteIndex(): Promise<number> {
  const dexieDb = getDexieDb();
  return await dexieDb.transaction('rw', dexieDb.query_history, async () => {
    const transaction = Dexie.currentTransaction;
    if (transaction?.idbtrans) {
      markTransactionAsRemote(transaction.idbtrans);
    }
    const items = await dexieDb.query_history
      .filter(({ isFavorite, isFavoriteIdx }) => (isFavorite ? 'true' : 'false') !== isFavoriteIdx)
      .toArray();
    await dexieDb.query_history.bulkPut(items.map((item) => ({ ...item, isFavoriteIdx: item.isFavorite ? 'true' : 'false' })));
    return items.length;
  });
}

async function TEMP_deleteItem(key: string): Promise<void> {
  try {
    await getDexieDb().query_history.where({ key }).delete();
  } catch (ex) {
    logger.error('[DB] Error deleting query history for key', key, ex);
  }
}

async function deleteAllQueryHistoryForOrgExceptFavorites(org: SalesforceOrgUi): Promise<void> {
  try {
    await getDexieDb().query_history.where({ org: org.uniqueId, isFavoriteIdx: 'false' }).delete();
  } catch (ex) {
    logger.error('[DB] Error deleting query history for org', ex);
  }
}
