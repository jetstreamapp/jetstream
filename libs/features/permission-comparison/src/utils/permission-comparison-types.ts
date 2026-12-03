import type { PermissionSetRecord } from '@jetstream/types';

export type PermissionComparisonParentType = 'Profile' | 'PermissionSet';

/** A profile or permission set that exists in both orgs, paired by name (ids always differ between orgs). */
export interface PermissionSetMatch {
  /** Stable across orgs: the profile name, or the namespace + api name of the permission set */
  key: string;
  type: PermissionComparisonParentType;
  label: string;
  /** Api name of the permission set, or the profile name */
  name: string;
  source: PermissionSetRecord;
  target: PermissionSetRecord;
  /** Set when Salesforce will not accept changes to the target (managed package or Salesforce standard permission set) */
  targetReadOnlyReason: string | null;
}

export interface UnmatchedPermissionSet {
  key: string;
  type: PermissionComparisonParentType;
  label: string;
  name: string;
  record: PermissionSetRecord;
}

export interface PermissionSetMatchResult {
  matched: PermissionSetMatch[];
  sourceOnly: UnmatchedPermissionSet[];
  targetOnly: UnmatchedPermissionSet[];
}

export const OBJECT_ACCESS_KEYS = ['read', 'create', 'edit', 'delete', 'viewAll', 'modifyAll', 'viewAllFields'] as const;
export type ObjectAccessKey = (typeof OBJECT_ACCESS_KEYS)[number];
export type ObjectAccess = Record<ObjectAccessKey, boolean>;

export const FIELD_ACCESS_KEYS = ['read', 'edit'] as const;
export type FieldAccessKey = (typeof FIELD_ACCESS_KEYS)[number];
export type FieldAccess = Record<FieldAccessKey, boolean>;

export type TabVisibility = 'DefaultOn' | 'DefaultOff';

export interface ObjectPermissionSnapshotRow {
  id: string;
  parentId: string;
  sobject: string;
  access: ObjectAccess;
}

export interface FieldPermissionSnapshotRow {
  id: string;
  parentId: string;
  sobject: string;
  /** `Object.Field`, exactly as Salesforce stores it on `FieldPermissions.Field` */
  field: string;
  access: FieldAccess;
}

export interface TabSettingSnapshotRow {
  id: string;
  parentId: string;
  /** Tab api name, e.g. `standard-Account` or `My_Object__c` */
  name: string;
  visibility: TabVisibility;
}

export interface SystemPermissionField {
  name: string;
  label: string;
  /** False when the connected user cannot change the permission, which only matters in the target org */
  updateable: boolean;
}

/**
 * What exists in an org, used to tell "this org grants no access" apart from "this org has nothing to grant access
 * to". A `null` catalog means it could not be read, in which case nothing is blocked up front and Salesforce's own
 * error is reported if the change is rejected.
 */
export interface PermissionCatalog {
  /** Objects that accept an `ObjectPermissions` record */
  objects: Set<string> | null;
  /** `Object.Field` for every field that accepts a `FieldPermissions` record */
  fields: Set<string> | null;
  /** Tab api names */
  tabs: Set<string> | null;
}

/** Everything read from one org for the selected profiles and permission sets */
export interface PermissionSnapshot {
  objectPermissions: ObjectPermissionSnapshotRow[];
  fieldPermissions: FieldPermissionSnapshotRow[];
  tabSettings: TabSettingSnapshotRow[];
  systemPermissionFields: SystemPermissionField[];
  /** Permission set id => system permission field => enabled */
  systemPermissionsByParentId: Record<string, Record<string, boolean>>;
  catalog: PermissionCatalog;
}

export type PermissionDifferenceCategory = 'object' | 'field' | 'tab' | 'system';

export const PERMISSION_DIFFERENCE_CATEGORIES: PermissionDifferenceCategory[] = ['object', 'field', 'tab', 'system'];

export const PERMISSION_DIFFERENCE_CATEGORY_LABELS: Record<PermissionDifferenceCategory, string> = {
  object: 'Object Permissions',
  field: 'Field Permissions',
  tab: 'Tab Visibility',
  system: 'System Permissions',
};

interface PermissionDifferenceBase {
  /** Unique across categories */
  id: string;
  matchKey: string;
  parentLabel: string;
  parentType: PermissionComparisonParentType;
  /** Permission set id in the target org (the profile-owned permission set for a profile) */
  targetParentId: string;
  /** Profile id in the target org when `parentType === 'Profile'`, used for profile updates and SFDX change tracking */
  targetProfileId?: string | null;
  /** Api name of what the permission is on: object, `Object.Field`, tab, or system permission field */
  itemName: string;
  itemLabel: string;
  sourceDisplay: string;
  targetDisplay: string;
  /** What applying the row does to the target, e.g. `Grant Edit, Delete` */
  changeDisplay: string;
  /** Why the row cannot be applied to the target, or null when it can */
  blockedReason: string | null;
}

export interface ObjectPermissionDifference extends PermissionDifferenceBase {
  category: 'object';
  source: ObjectAccess;
  target: ObjectAccess;
  targetRecordId: string | null;
}

export interface FieldPermissionDifference extends PermissionDifferenceBase {
  category: 'field';
  /** Object the field belongs to */
  sobject: string;
  source: FieldAccess;
  target: FieldAccess;
  targetRecordId: string | null;
}

export interface TabVisibilityDifference extends PermissionDifferenceBase {
  category: 'tab';
  /** null when the profile or permission set has no setting for the tab */
  source: TabVisibility | null;
  target: TabVisibility | null;
  targetRecordId: string | null;
}

export interface SystemPermissionDifference extends PermissionDifferenceBase {
  category: 'system';
  /** null when the org does not have this system permission at all */
  source: boolean | null;
  target: boolean | null;
  /** System permissions on a profile are written to the `Profile` record rather than its permission set */
  targetProfileId: string | null;
}

export type PermissionDifference =
  | ObjectPermissionDifference
  | FieldPermissionDifference
  | TabVisibilityDifference
  | SystemPermissionDifference;

export interface PermissionDifferencesByCategory {
  object: ObjectPermissionDifference[];
  field: FieldPermissionDifference[];
  tab: TabVisibilityDifference[];
  system: SystemPermissionDifference[];
}

export interface PermissionApplyResult {
  rowId: string;
  success: boolean;
  error?: string;
}
