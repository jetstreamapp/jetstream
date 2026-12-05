import { formatNumber } from '@jetstream/shared/ui-utils';
import { pluralizeFromNumber } from '@jetstream/shared/utils';
import {
  ACCESS_PROFILE_TOOLS,
  SELECTION_SET_SURFACE_LABEL_OVERRIDES,
  SELECTION_SET_SURFACE_TOOLS,
  SelectionSetItem,
  SelectionSetRecent,
  SelectionSetSurface,
} from '@jetstream/types';
import { normalizeSelectionItemKey } from '@jetstream/ui/db';

/** How many missing items a message names before summarizing the rest */
const MAX_NAMED_MISSING_ITEMS = 5;

/** Whether the recents list shows only the current tool's recents, or every tool's */
export type RecentSelectionScope = 'tool' | 'all';

const RECENT_SCOPE_STORAGE_KEY = 'SelectionSets.recentScope';

export function getStoredRecentScope(): RecentSelectionScope {
  try {
    return localStorage.getItem(RECENT_SCOPE_STORAGE_KEY) === 'all' ? 'all' : 'tool';
  } catch {
    return 'tool';
  }
}

export function storeRecentScope(scope: RecentSelectionScope) {
  try {
    localStorage.setItem(RECENT_SCOPE_STORAGE_KEY, scope);
  } catch {
    // A preference that doesn't stick is not worth interrupting the user over
  }
}

/** The tool name for a recent's surface, or null for a surface this version doesn't know */
export function getSurfaceLabel(surface: string): string | null {
  if (!Object.hasOwn(SELECTION_SET_SURFACE_TOOLS, surface)) {
    return null;
  }
  const knownSurface = surface as SelectionSetSurface;
  const toolKey = SELECTION_SET_SURFACE_TOOLS[knownSurface];
  return SELECTION_SET_SURFACE_LABEL_OVERRIDES[knownSurface] ?? ACCESS_PROFILE_TOOLS.find(({ key }) => key === toolKey)?.label ?? null;
}

/** A recent to list, plus the keys of every copy of it that the row stands for */
export interface ListedRecent {
  recent: SelectionSetRecent;
  copyKeys: SelectionSetRecent['key'][];
}

/**
 * The recents to list for a scope, newest first (as given). Each tool keeps its own copy of a selection, so the
 * all-tools view lists the newest copy of each, standing in for the others.
 */
export function getRecentsForScope(
  recents: SelectionSetRecent[],
  surface: SelectionSetSurface,
  scope: RecentSelectionScope,
): ListedRecent[] {
  if (scope === 'tool') {
    return recents.filter((recent) => recent.surface === surface).map((recent) => ({ recent, copyKeys: [recent.key] }));
  }
  const listedByHash = new Map<string, ListedRecent>();
  recents.forEach((recent) => {
    const listed = listedByHash.get(recent.itemsHash);
    if (listed) {
      listed.copyKeys.push(recent.key);
    } else {
      listedByHash.set(recent.itemsHash, { recent, copyKeys: [recent.key] });
    }
  });
  return Array.from(listedByHash.values());
}

export interface SelectionSetNoun {
  singular: string;
  plural: string;
}

export interface ResolvedSelection {
  /** Ids of the list items that match, in the order the set lists them */
  matchedIds: string[];
  missing: SelectionSetItem[];
}

/**
 * Looks up list items by their portable key. Built from the full, unfiltered list - resolving against the
 * filtered view would report items hidden by a search term as missing.
 */
export class PortableItemIndex<TItem> {
  private readonly idByKey = new Map<string, string>();

  constructor(
    private readonly items: TItem[],
    private readonly getId: (item: TItem) => string,
    private readonly getPortableItem: (item: TItem) => SelectionSetItem,
  ) {
    for (const item of items) {
      const normalizedKey = normalizeSelectionItemKey(getPortableItem(item).key);
      // The first wins, matching what the user sees first in the list
      if (!this.idByKey.has(normalizedKey)) {
        this.idByKey.set(normalizedKey, getId(item));
      }
    }
  }

  /** The current selection in the portable form a set stores */
  toPortableItems(selectedIds: string[]): SelectionSetItem[] {
    const selectedIdSet = new Set(selectedIds);
    return this.items.filter((item) => selectedIdSet.has(this.getId(item))).map(this.getPortableItem);
  }

  resolve(setItems: SelectionSetItem[]): ResolvedSelection {
    const matchedIds = new Set<string>();
    const missing: SelectionSetItem[] = [];
    for (const setItem of setItems) {
      const id = this.idByKey.get(normalizeSelectionItemKey(setItem.key));
      if (id) {
        matchedIds.add(id);
      } else {
        missing.push(setItem);
      }
    }
    return { matchedIds: Array.from(matchedIds), missing };
  }

  countMatches(setItems: SelectionSetItem[]): number {
    return setItems.filter(({ key }) => this.idByKey.has(normalizeSelectionItemKey(key))).length;
  }
}

/** "1 object" / "1,204 objects" */
export function formatSelectionCount(count: number, noun: SelectionSetNoun) {
  return `${formatNumber(count)} ${count === 1 ? noun.singular : noun.plural}`;
}

/** "Invoice__c, Subscription__c" or "A, B, C, D, E and 3 more" */
export function formatMissingItemLabels(missing: SelectionSetItem[]): string {
  const named = missing.slice(0, MAX_NAMED_MISSING_ITEMS).map(({ label, key }) => label || key);
  const remainder = missing.length - named.length;
  return remainder > 0 ? `${named.join(', ')} and ${formatNumber(remainder)} more` : named.join(', ');
}

/**
 * The message shown after applying a set. Null when every item was applied - that case is only announced to
 * screen readers.
 */
export function getApplySelectionMessage({
  setName,
  noun,
  totalCount,
  matchedCount,
  missing,
  hint,
}: {
  setName: string;
  noun: SelectionSetNoun;
  totalCount: number;
  matchedCount: number;
  missing: SelectionSetItem[];
  hint?: string | null;
}): string | null {
  if (missing.length === 0) {
    return null;
  }
  const missingLabels = formatMissingItemLabels(missing);
  const message =
    matchedCount === 0
      ? `None of the ${formatSelectionCount(totalCount, noun)} in "${setName}" were found in this org, so your selection was not changed: ${missingLabels}.`
      : `Applied ${formatNumber(matchedCount)} of ${formatSelectionCount(totalCount, noun)} from "${setName}". ${formatNumber(missing.length)} not found in this org: ${missingLabels}.`;
  return hint ? `${message} ${hint}` : message;
}

/**
 * Managed permission sets are listed only while "Show managed permission sets" is on, so a saved one can be
 * missing purely because of that toggle.
 */
export function getManagedPermissionSetMissingHint(missing: SelectionSetItem[], managedPermissionSetKeys: string[]): string | null {
  const managedKeys = new Set(managedPermissionSetKeys.map(normalizeSelectionItemKey));
  const managedCount = missing.filter(({ key }) => managedKeys.has(normalizeSelectionItemKey(key))).length;
  if (managedCount === 0) {
    return null;
  }
  const subject =
    managedCount === 1 ? '1 of these is a managed permission set' : `${formatNumber(managedCount)} of these are managed permission sets`;
  return `${subject}. Turn on "Show managed permission sets" and apply the selection again to include ${managedCount === 1 ? 'it' : 'them'}.`;
}

/**
 * With Salesforce profile filtering, a user without View All Profiles cannot see most profiles, so a saved profile
 * can exist in the org and still not be found. Which ones are hidden is unknowable (their names are what is
 * hidden), so the hint is given whenever any profile is hidden.
 */
export function getHiddenProfileMissingHint(missing: SelectionSetItem[], hiddenProfileCount: number): string | null {
  if (missing.length === 0 || hiddenProfileCount <= 0) {
    return null;
  }
  return `${formatNumber(hiddenProfileCount)} ${pluralizeFromNumber('profile', hiddenProfileCount)} in this org ${
    hiddenProfileCount === 1 ? 'is' : 'are'
  } hidden because your Salesforce user does not have the View All Profiles permission, so some of these may exist.`;
}
