import { SelectionItemType, SelectionSet, SelectionSetItem, SelectionSetRecent, SelectionSetSurface } from '@jetstream/types';
import { getDexieDb, getHashedRecordKey, LocalOnlyTables, SyncableTables, wrapApiWithReopenOnDatabaseClosed } from './ui-db';

/** One synced record must stay well under the server's per-record size cap (~100 characters per item) */
export const SELECTION_SET_MAX_ITEMS = 2_000;
/** Keeps a user's sets far below the point where the sync cleanup job would consider pruning them */
export const SELECTION_SET_MAX_SAVED = 250;
/** Kept per tool, so heavy use of one tool never pushes another tool's recents out */
export const SELECTION_SET_MAX_RECENTS_PER_TOOL = 10;
/** A single item is quicker to pick again than to find in a list of recents */
export const SELECTION_SET_MIN_RECENT_ITEMS = 2;
export const SELECTION_SET_MAX_NAME_LENGTH = 100;

const MIN_DATE = new Date(0);
const MAX_DATE = new Date(8.64e15);

/** A save was refused because it would exceed one of the limits above - the message is written for the user */
export class SelectionSetLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SelectionSetLimitError';
  }
}

/** A save or rename was refused because another set of the same item type already uses the name */
export class SelectionSetNameConflictError extends Error {
  constructor(public readonly existing: SelectionSet) {
    super(`A saved selection named "${existing.name}" already exists.`);
    this.name = 'SelectionSetNameConflictError';
  }
}

export interface SaveSelectionSetInput {
  itemType: SelectionItemType;
  surface: SelectionSetSurface | null;
  name: string;
  items: SelectionSetItem[];
  sourceOrgId: string | null;
  sourceOrgLabel: string | null;
  /** Overwrite this existing set (keeping its key) instead of creating a new one */
  replaceKey?: SelectionSet['key'];
}

export interface CaptureRecentSelectionInput {
  /** The calling list's session row - it is updated in place as the selection evolves */
  sessionKey: SelectionSetRecent['key'];
  itemType: SelectionItemType;
  surface: SelectionSetSurface;
  org: string;
  items: SelectionSetItem[];
}

/**
 * Item keys are API names, which Salesforce treats as case-insensitive, so comparisons are made on the
 * lower-cased form.
 */
export function normalizeSelectionItemKey(key: string): string {
  return key.toLowerCase();
}

/** Identifies a selection regardless of item order or key casing */
export function getSelectionSignature(items: SelectionSetItem[]): string {
  return Array.from(new Set(items.map(({ key }) => normalizeSelectionItemKey(key))))
    .sort()
    .join('\n');
}

export const selectionSetDb = {
  // Pure uuid generation, no db access — kept outside the wrapper, which only wraps async fns
  generateSetKey,
  generateRecentKey,
  ...wrapApiWithReopenOnDatabaseClosed({
    getSets,
    findSetByName,
    saveSet,
    renameSet,
    updateSetItems,
    deleteSet,
    getRecents,
    captureRecent,
    deleteRecents,
    saveRecentAsSet,
  }),
};

function generateSetKey(): SelectionSet['key'] {
  return `${SyncableTables.selection_set.keyPrefix}_${globalThis.crypto.randomUUID()}`;
}

function generateRecentKey(): SelectionSetRecent['key'] {
  return `${LocalOnlyTables.selection_set_recent.keyPrefix}_${globalThis.crypto.randomUUID()}`;
}

function normalizeName(name: string): string {
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new Error('A name is required');
  }
  return trimmedName.slice(0, SELECTION_SET_MAX_NAME_LENGTH);
}

function assertItemLimit(items: SelectionSetItem[]) {
  if (items.length > SELECTION_SET_MAX_ITEMS) {
    throw new SelectionSetLimitError(
      `A saved selection can hold up to ${SELECTION_SET_MAX_ITEMS.toLocaleString()} items. This selection has ${items.length.toLocaleString()}.`,
    );
  }
}

/** Sets listed in a tool: shared sets for the item type plus the ones saved for this tool only, by name */
async function getSets(itemType: SelectionItemType, surface: SelectionSetSurface): Promise<SelectionSet[]> {
  const sets = await getDexieDb().selection_set.where('itemType').equals(itemType).toArray();
  return sets
    .filter((set) => set.surface === null || set.surface === surface)
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }));
}

/**
 * Names are unique per item type (case-insensitive), across every tool, so a shared set and a tool-only set
 * never show up side by side under the same name.
 */
async function findSetByName(itemType: SelectionItemType, name: string): Promise<SelectionSet | undefined> {
  const normalizedName = name.trim().toLowerCase();
  return await getDexieDb()
    .selection_set.where('itemType')
    .equals(itemType)
    .filter((set) => set.name.toLowerCase() === normalizedName)
    .first();
}

/**
 * Must run inside the write transaction, so two tabs saving under the same name at once can't both pass the check.
 * Sets synced from another device can still collide; those are listed side by side and can be renamed.
 */
async function assertNameAvailable(itemType: SelectionItemType, name: string, ownKey?: SelectionSet['key']) {
  const existing = await findSetByName(itemType, name);
  if (existing && existing.key !== ownKey) {
    throw new SelectionSetNameConflictError(existing);
  }
}

async function saveSet({ replaceKey, ...input }: SaveSelectionSetInput): Promise<SelectionSet> {
  assertItemLimit(input.items);
  const name = normalizeName(input.name);
  const dexieDb = getDexieDb();
  const table = dexieDb.selection_set;
  return await dexieDb.transaction('rw', table, async () => {
    const now = new Date();
    const existing = replaceKey ? await table.get(replaceKey) : undefined;
    await assertNameAvailable(input.itemType, name, existing?.key);
    if (!existing && (await table.count()) >= SELECTION_SET_MAX_SAVED) {
      throw new SelectionSetLimitError(
        `You can keep up to ${SELECTION_SET_MAX_SAVED} saved selections. Delete one you no longer need and try again.`,
      );
    }
    const record: SelectionSet = {
      ...input,
      key: existing?.key ?? generateSetKey(),
      name,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await table.put(record);
    return record;
  });
}

async function renameSet(key: SelectionSet['key'], name: string): Promise<void> {
  const normalizedName = normalizeName(name);
  const dexieDb = getDexieDb();
  const table = dexieDb.selection_set;
  await dexieDb.transaction('rw', table, async () => {
    const set = await table.get(key);
    if (!set) {
      return;
    }
    await assertNameAvailable(set.itemType, normalizedName, key);
    await table.update(key, { name: normalizedName, updatedAt: new Date() });
  });
}

async function updateSetItems(
  key: SelectionSet['key'],
  { items, sourceOrgId, sourceOrgLabel }: Pick<SelectionSet, 'items' | 'sourceOrgId' | 'sourceOrgLabel'>,
): Promise<void> {
  assertItemLimit(items);
  await getDexieDb().selection_set.update(key, { items, sourceOrgId, sourceOrgLabel, updatedAt: new Date() });
}

async function deleteSet(key: SelectionSet['key']): Promise<void> {
  await getDexieDb().selection_set.delete(key);
}

/** Recent selections for one item type in one org, from every tool, newest first */
async function getRecents(itemType: SelectionItemType, org: string): Promise<SelectionSetRecent[]> {
  return await getDexieDb()
    .selection_set_recent.where('[itemType+org+updatedAt]')
    .between([itemType, org, MIN_DATE], [itemType, org, MAX_DATE], true, true)
    .reverse()
    .toArray();
}

/**
 * Record the current selection of a list in its session row.
 *
 * - Below the minimum size the session row is removed, since there is nothing worth recovering.
 * - A selection that matches a saved set, or another recent from the same tool, is not stored twice: the
 *   session row is removed and a matching recent is moved to the top instead.
 * - Only the newest recents per item type, org and tool are kept, pruned in the same transaction.
 */
async function captureRecent({ sessionKey, itemType, surface, org, items }: CaptureRecentSelectionInput): Promise<void> {
  const dexieDb = getDexieDb();
  const recentTable = dexieDb.selection_set_recent;
  if (items.length < SELECTION_SET_MIN_RECENT_ITEMS || items.length > SELECTION_SET_MAX_ITEMS) {
    await recentTable.delete(sessionKey);
    return;
  }
  const signature = getSelectionSignature(items);
  // Hashed before the transaction opens - an await on anything other than Dexie would commit it early
  const itemsHash = await getHashedRecordKey(signature);

  await dexieDb.transaction('rw', recentTable, dexieDb.selection_set, async () => {
    const now = new Date();
    // Only sets listed in this tool count - a set saved for another tool can't stand in for the recent here
    const savedSets = await dexieDb.selection_set.where('itemType').equals(itemType).toArray();
    const listedSets = savedSets.filter((set) => set.surface === null || set.surface === surface);
    if (listedSets.some((set) => getSelectionSignature(set.items) === signature)) {
      await recentTable.delete(sessionKey);
      return;
    }

    // Recents of other tools are left alone - the same selection may be worth recovering in each tool it was made in
    const toolRecents = (
      await recentTable
        .where('[itemType+org+updatedAt]')
        .between([itemType, org, MIN_DATE], [itemType, org, MAX_DATE], true, true)
        .reverse()
        .toArray()
    ).filter((recent) => recent.surface === surface);
    const matchingRecent = toolRecents.find((recent) => recent.key !== sessionKey && recent.itemsHash === itemsHash);
    if (matchingRecent) {
      await recentTable.delete(sessionKey);
      await recentTable.update(matchingRecent.key, { updatedAt: now });
      return;
    }

    const existingSessionRow = toolRecents.find((recent) => recent.key === sessionKey);
    await recentTable.put({
      key: sessionKey,
      itemType,
      surface,
      org,
      items,
      itemsHash,
      createdAt: existingSessionRow?.createdAt ?? now,
      updatedAt: now,
    });

    // The session row is now the newest, so keep it plus the newest of the others
    const otherKeys = toolRecents.filter(({ key }) => key !== sessionKey).map(({ key }) => key);
    const expiredKeys = otherKeys.slice(SELECTION_SET_MAX_RECENTS_PER_TOOL - 1);
    if (expiredKeys.length > 0) {
      await recentTable.bulkDelete(expiredKeys);
    }
  });
}

async function deleteRecents(keys: SelectionSetRecent['key'][]): Promise<void> {
  await getDexieDb().selection_set_recent.bulkDelete(keys);
}

/**
 * Promote a recent selection to a named set. The selection may be a recent in several tools: the copies in tools
 * the set is listed in are removed, since the set now covers them, and copies in other tools are kept.
 */
async function saveRecentAsSet(recentKey: SelectionSetRecent['key'], input: SaveSelectionSetInput): Promise<SelectionSet> {
  const dexieDb = getDexieDb();
  const recentTable = dexieDb.selection_set_recent;
  // Hash what is being saved, not the recent row: a session row is rewritten in place when its selection changes, so
  // it may no longer hold the items the save form was opened with. Hashed before the transaction opens - an await on
  // anything other than Dexie would commit it early
  const itemsHash = await getHashedRecordKey(getSelectionSignature(input.items));
  return await dexieDb.transaction('rw', dexieDb.selection_set, recentTable, async () => {
    const promoted = await recentTable.get(recentKey);
    const savedSet = await saveSet(input);
    if (!promoted) {
      return savedSet;
    }
    const { itemType, org } = promoted;
    const coveredKeys = (
      await recentTable
        .where('[itemType+org+updatedAt]')
        .between([itemType, org, MIN_DATE], [itemType, org, MAX_DATE], true, true)
        .toArray()
    )
      .filter((recent) => recent.itemsHash === itemsHash && (savedSet.surface === null || recent.surface === savedSet.surface))
      .map(({ key }) => key);
    await recentTable.bulkDelete(coveredKeys);
    return savedSet;
  });
}
