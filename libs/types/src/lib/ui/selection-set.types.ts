import { AccessProfileToolKey } from '../access-profile.types';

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

/** The tool a selection list sits in - recents are captured per tool, and sets can be listed in only one */
export type SelectionSetSurface =
  | 'automation-control'
  | 'create-fields'
  | 'create-object'
  | 'data-analysis'
  | 'deploy-metadata'
  | 'permission-analysis'
  | 'permission-comparison'
  | 'permission-manager'
  | 'sobject-export'
  | 'update-records';

/** The access-profile tool each surface is in - its label names the tool on a recent selection from another tool */
export const SELECTION_SET_SURFACE_TOOLS: Record<SelectionSetSurface, AccessProfileToolKey> = {
  'automation-control': 'automation-control',
  'create-fields': 'create-fields',
  'create-object': 'create-fields',
  'data-analysis': 'data-analysis',
  'deploy-metadata': 'deploy-metadata',
  'permission-analysis': 'permission-analysis',
  'permission-comparison': 'permission-comparison',
  'permission-manager': 'manage-permissions',
  'sobject-export': 'object-export',
  'update-records': 'update-records',
};

/** Surfaces that share a tool but are worth telling apart */
export const SELECTION_SET_SURFACE_LABEL_OVERRIDES: Partial<Record<SelectionSetSurface, string>> = {
  'create-fields': 'Create Fields',
  'create-object': 'Create Object',
};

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
  /** Typed loosely: a row captured by a newer version may name a tool this version doesn't know */
  surface: string;
  /** Org uniqueId - recents recover a selection on the same device, in the same org */
  org: string;
  items: SelectionSetItem[];
  /** Hash of the sorted, lower-cased item keys, used to avoid storing the same selection twice */
  itemsHash: string;
  createdAt: Date;
  updatedAt: Date;
}
