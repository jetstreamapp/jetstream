/**
 * What a saved selection holds. Sets are shared across every tool that picks the same item type, so this is
 * the unit a set is listed under, not the tool it was saved from.
 */
export type SelectionItemType =
  | 'sobject'
  | 'profile'
  | 'permissionSet'
  | 'metadataType'
  | 'recordType'
  | 'automationType'
  | 'sobjectExportAttribute';

/**
 * One selected item in a form that means the same thing in every org (an API name, not a record id), plus the
 * label it had when saved so items missing from another org can still be named.
 */
export interface SelectionSetItem {
  key: string;
  label: string;
}

/** A named selection, synced across devices */
export interface SelectionSet {
  key: `ss_${string}`;
  itemType: SelectionItemType;
  /** The only tool the set is listed in, or null to list it in every tool for `itemType` */
  surface: string | null;
  name: string;
  items: SelectionSetItem[];
  /**
   * The org the set was saved from - informational only. Deliberately not named `org`: the sync engine treats
   * a string `org` field as the owning org, and a set is not owned by any org.
   */
  sourceOrgId: string | null;
  /** Shown when the source org is no longer connected on this device */
  sourceOrgLabel: string | null;
  createdAt: Date;
  /** Bumped on every write - sync resolves conflicts by comparing it */
  updatedAt: Date;
}

/** An automatically captured selection, kept on this device only */
export interface SelectionSetRecent {
  key: `ssr_${string}`;
  itemType: SelectionItemType;
  surface: string;
  /** Org uniqueId - recents recover a selection on the same device, in the same org */
  org: string;
  items: SelectionSetItem[];
  /** Hash of the sorted, lower-cased item keys, used to avoid storing the same selection twice */
  itemsHash: string;
  createdAt: Date;
  updatedAt: Date;
}
