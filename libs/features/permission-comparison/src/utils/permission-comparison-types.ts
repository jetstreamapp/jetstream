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
  /**
   * Set when only the system permissions of the target cannot be changed. Salesforce rejects any system permission change
   * on a standard profile, but accepts object, field, tab and setup entity changes.
   */
  targetSystemPermissionsReadOnlyReason: string | null;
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
  /**
   * Profiles whose name is used more than once in either org (e.g. two `Authenticated Website` profiles for different
   * licenses). Nothing identifies which one belongs to which, so they are never paired.
   */
  ambiguous: AmbiguousPermissionSet[];
}

export interface AmbiguousPermissionSet {
  key: string;
  type: PermissionComparisonParentType;
  label: string;
  sourceCount: number;
  targetCount: number;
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

/**
 * Setup entities whose access is compared. Apps are left out on purpose: many of the app ids on `SetupEntityAccess` cannot
 * be resolved to a name through any API, and an id means nothing in the other org.
 */
export const SETUP_ENTITY_TYPES = ['ApexClass', 'ApexPage', 'CustomPermission'] as const;
export type SetupEntityType = (typeof SETUP_ENTITY_TYPES)[number];

export const SETUP_ENTITY_TYPE_LABELS: Record<SetupEntityType, string> = {
  ApexClass: 'Apex Class',
  ApexPage: 'Visualforce Page',
  CustomPermission: 'Custom Permission',
};

export interface SetupEntityAccessSnapshotRow {
  id: string;
  parentId: string;
  entityType: SetupEntityType;
  /** Api name including the namespace, which is what identifies the entity across orgs */
  name: string;
}

export interface SetupEntityCatalogItem {
  id: string;
  name: string;
  label: string;
}

export interface SystemPermissionField {
  name: string;
  label: string;
  /** False when the connected user cannot change the permission, which only matters in the target org */
  updateable: boolean;
}

/**
 * What exists in an org, used to tell "this org grants no access" apart from "this org has nothing to grant access
 * to". A `null` catalog means it could not be read. Access the source grants is then still applied, and Salesforce's own
 * error is reported if it is rejected, but access is never revoked in the target on the word of an unread source catalog.
 */
export interface PermissionCatalog {
  /** Objects that accept an `ObjectPermissions` record */
  objects: Set<string> | null;
  /** `Object.Field` for every field that accepts a `FieldPermissions` record */
  fields: Set<string> | null;
  /** Tab api name => label */
  tabs: Map<string, string> | null;
  /** Entities by api name. A type that could not be read is `null`, and is not compared at all. */
  setupEntities: Record<SetupEntityType, Map<string, SetupEntityCatalogItem> | null>;
}

/** Everything read from one org for the selected profiles and permission sets */
export interface PermissionSnapshot {
  objectPermissions: ObjectPermissionSnapshotRow[];
  fieldPermissions: FieldPermissionSnapshotRow[];
  tabSettings: TabSettingSnapshotRow[];
  setupEntityAccess: SetupEntityAccessSnapshotRow[];
  systemPermissionFields: SystemPermissionField[];
  /** Permission set id => system permission field => enabled */
  systemPermissionsByParentId: Record<string, Record<string, boolean>>;
  catalog: PermissionCatalog;
  /** Class, page and custom permission access left out because the connected user cannot see what it refers to */
  unresolvedSetupEntityCount: number;
  /** Anything that could not be read or confirmed, worded for the user */
  warnings: string[];
}

export type PermissionDifferenceCategory = 'object' | 'field' | 'tab' | 'setup' | 'system';

export const PERMISSION_DIFFERENCE_CATEGORIES: PermissionDifferenceCategory[] = ['object', 'field', 'tab', 'setup', 'system'];

export const PERMISSION_DIFFERENCE_CATEGORY_LABELS: Record<PermissionDifferenceCategory, string> = {
  object: 'Object Permissions',
  field: 'Field Permissions',
  tab: 'Tab Visibility',
  setup: 'Class, Page and Custom Permission Access',
  system: 'System Permissions',
};

/** Used wherever space is limited. No longer than the 31 characters Excel allows for a sheet name. */
export const PERMISSION_DIFFERENCE_CATEGORY_SHORT_LABELS: Record<PermissionDifferenceCategory, string> = {
  object: 'Objects',
  field: 'Fields',
  tab: 'Tabs',
  setup: 'Classes, Pages & Custom Perms',
  system: 'System Permissions',
};

/** The objects a comparison is limited to have no effect on the other categories */
const CATEGORIES_LIMITED_BY_OBJECT: PermissionDifferenceCategory[] = ['object', 'field', 'tab'];

export function hasCategoryLimitedByObject(categories: readonly PermissionDifferenceCategory[]): boolean {
  return categories.some((category) => CATEGORIES_LIMITED_BY_OBJECT.includes(category));
}

/**
 * How much of a category could be compared. `none` and `partial` mean access that was asked for went unchecked, so finding
 * no differences does not mean that there are none.
 */
export type PermissionComparisonCoverage = 'complete' | 'partial' | 'none';

/** `mixed` both grants and revokes, e.g. `Grant Edit · Revoke View All` */
export type PermissionChangeDirection = 'grant' | 'revoke' | 'mixed';

interface PermissionDifferenceBase {
  /** Unique across categories */
  id: string;
  matchKey: string;
  /** Label in the source org */
  parentLabel: string;
  /** Api name of the permission set, or the profile name. Labels are not unique, this is. */
  parentName: string;
  /** Label in the target org, which can differ for the same api name */
  targetParentLabel: string;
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
  /** null when there is nothing in the source to align to */
  direction: PermissionChangeDirection | null;
  /** Why the row cannot be applied to the target, or null when it can */
  blockedReason: string | null;
  /** Something worth knowing about a row that can be applied */
  note?: string | null;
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

export interface SetupEntityAccessDifference extends PermissionDifferenceBase {
  category: 'setup';
  entityType: SetupEntityType;
  source: boolean;
  target: boolean;
  /** Id of the class, page or custom permission in the target org, null when it does not exist there */
  targetSetupEntityId: string | null;
  targetRecordId: string | null;
}

export type PermissionDifference =
  | ObjectPermissionDifference
  | FieldPermissionDifference
  | TabVisibilityDifference
  | SetupEntityAccessDifference
  | SystemPermissionDifference;

export interface PermissionDifferencesByCategory {
  object: ObjectPermissionDifference[];
  field: FieldPermissionDifference[];
  tab: TabVisibilityDifference[];
  setup: SetupEntityAccessDifference[];
  system: SystemPermissionDifference[];
}

/**
 * - `applied`: the target has the requested access
 * - `unchanged`: the target already had the requested access, so nothing was sent
 * - `conflict`: someone changed the target after the comparison was made, so nothing was sent
 * - `failed`: Salesforce rejected the change, or the target does not have the requested access afterwards
 * - `skipped`: the user stopped before the change was sent
 * - `unknown`: the change was sent, but neither the response nor a later read says whether it was made
 */
export type PermissionApplyOutcome = 'applied' | 'unchanged' | 'conflict' | 'failed' | 'skipped' | 'unknown';

export const PERMISSION_APPLY_OUTCOME_LABELS: Record<PermissionApplyOutcome, string> = {
  applied: 'Applied',
  unchanged: 'Already Matched',
  conflict: 'Skipped - Target Changed',
  failed: 'Failed',
  skipped: 'Skipped - Stopped',
  unknown: 'Not Confirmed',
};

export interface PermissionApplyResult {
  rowId: string;
  outcome: PermissionApplyOutcome;
  /** Why the row does not have the requested access, set for every outcome other than `applied` and `unchanged` */
  message?: string;
  /** What the target had after the changes were sent, when it could be read */
  observedDisplay?: string;
}

/**
 * - `verified`: the target was read again after the changes were sent
 * - `failed`: the target could not be read afterwards, so outcomes rely on what Salesforce responded
 * - `notNeeded`: nothing was sent
 */
export type PermissionApplyVerification = 'verified' | 'failed' | 'notNeeded';

/** Everything about one apply, kept so it can be reviewed and downloaded after the comparison is refreshed */
export interface PermissionApplyReport {
  startedAt: Date;
  finishedAt: Date;
  /** The rows as they were sent, with the target's access before the change */
  rows: PermissionDifference[];
  results: Map<string, PermissionApplyResult>;
  verification: PermissionApplyVerification;
  /** Set when something unexpected ended the run early */
  fatalError: string | null;
}

export function isSuccessfulOutcome(outcome: PermissionApplyOutcome): boolean {
  return outcome === 'applied' || outcome === 'unchanged';
}
