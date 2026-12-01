import type { DescribeSObjectResult, Field } from '@jetstream/types';

/** Hard limits keep the whole migration comfortably inside one browser tab */
export const MIGRATION_MAX_ROOT_RECORDS = 500;
export const MIGRATION_MAX_TOTAL_RECORDS = 2000;
export const ROOT_NODE_ID = 'root';

export type MigrationObjectKind = 'root' | 'parent' | 'child';

/**
 * One object in the tree of related records the user chose to bring along. Every node other than the root is
 * reached from another node, which is what allows grandchildren and parents-of-children to be included.
 */
export interface MigrationSelectionNode {
  id: string;
  sobject: string;
  kind: Exclude<MigrationObjectKind, 'root'>;
  /**
   * parent: the lookup field on the `relativeToNodeId` object that points at this object.
   * child: the lookup field on THIS object that points at the `relativeToNodeId` object.
   */
  viaField: string;
  relativeToNodeId: string;
}

/** The records being migrated for one object, along with the metadata for both ends */
export interface MigrationObjectData {
  sobject: string;
  kind: MigrationObjectKind;
  sourceDescribe: DescribeSObjectResult;
  targetDescribe: DescribeSObjectResult;
  records: Record<string, any>[];
}

export type MigrationFieldRole = 'value' | 'lookup' | 'user' | 'recordType';

export interface MigrationFieldPlan {
  /** Field metadata from the SOURCE org */
  field: Field;
  role: MigrationFieldRole;
  /** False when the target field can be set on create but not changed afterwards (e.g. a master-detail) */
  updateable: boolean;
}

export interface MigrationSkippedField {
  fieldName: string;
  label: string;
  reason: string;
}

export interface MigrationFieldMapping {
  copy: MigrationFieldPlan[];
  skipped: MigrationSkippedField[];
}

/**
 * Records that the migrated records look up to, but that are not being migrated themselves. Their Ids mean nothing
 * in the target org, so the equivalent target record is found by comparing a field such as the name.
 */
export interface MigrationReferenceGroup {
  sobject: string;
  label: string;
  /** False when the object does not exist (or is not visible) in the target org, so nothing can be matched */
  existsInTarget: boolean;
  nameField: string | null;
  /** Fields that exist in both orgs and can identify a record */
  matchFieldOptions: Field[];
  /** The referenced source records, holding the name and every match field option */
  records: Record<string, any>[];
  usedBy: { sobject: string; fieldName: string; recordCount: number }[];
}

export interface MigrationUserMaps {
  /** Source user Id -> target user Id */
  matches: Record<string, string>;
  /** Used when a source owner has no match in the target org */
  fallbackUserId: string;
}

export interface MigrationUserRecord {
  Id: string;
  Username?: string | null;
  Email?: string | null;
}

/** Everything read from the two orgs before the user decides how it is mapped */
export interface MigrationData {
  objects: MigrationObjectData[];
  referenceGroups: MigrationReferenceGroup[];
  userMaps: MigrationUserMaps;
  totalRecords: number;
}

export type MigrationOnMatch = 'update' | 'useExisting';

export interface MigrationObjectSettings {
  /** Source fields the user chose NOT to copy. Storing the exclusions means new fields are copied by default. */
  excludedFields: string[];
  /** Field compared to find a record that already exists in the target. null = always create a new record. */
  matchField: string | null;
  /** update: copy the field values onto the existing record. useExisting: leave it untouched and only link to it. */
  onMatch: MigrationOnMatch;
}

/** A decision made by the user for one source record, which always wins over automatic matching */
export type MigrationRecordResolution = { type: 'target'; targetId: string } | { type: 'create' } | { type: 'skip' };

export interface MigrationSettings {
  /** Keyed by sobject */
  objects: Record<string, MigrationObjectSettings>;
  /** Referenced sobject -> field used to find the equivalent target record. null = leave those lookups empty. */
  referenceMatchFields: Record<string, string | null>;
  /** Keyed by source record Id */
  resolutions: Record<string, MigrationRecordResolution>;
}

export interface MigrationMatches {
  /** Source record Id -> every target record with the same match value. More than one means the match is ambiguous. */
  targetIdsBySourceId: Record<string, string[]>;
}

/**
 * create: inserted as a new record.
 * update: an existing target record receives the field values.
 * useExisting: an existing target record is linked to, but not changed.
 * skip: the user chose to leave this record out.
 * unresolved: several target records matched, or several source records matched one target, so nothing is done until
 * the user decides.
 */
export type MigrationRecordAction = 'create' | 'update' | 'useExisting' | 'skip' | 'unresolved';

export interface MigrationRecordPlan {
  sobject: string;
  sourceId: string;
  name: string;
  action: MigrationRecordAction;
  /** Known up front for update and useExisting. For create it is only known after the load. */
  targetId: string | null;
  candidateTargetIds: string[];
  /** Several targets match, or the matched target would also be updated by another record, so the user has to choose */
  needsDecision: boolean;
  /** Set for records that are sent to the target (create and update) */
  refId: string | null;
  /** The values that will be written, with references to new records shown by name */
  values: Record<string, unknown>;
}

export interface MigrationReferencePlan {
  sobject: string;
  sourceId: string;
  name: string;
  targetId: string | null;
  candidateTargetIds: string[];
}

export type MigrationWarningCode =
  | 'LOOKUP_DROPPED'
  | 'REQUIRED_LOOKUP_UNRESOLVED'
  | 'CYCLE_BROKEN'
  | 'USER_FALLBACK'
  | 'RECORD_TYPE_UNMATCHED'
  | 'VALUE_LOOKS_LIKE_REFERENCE'
  | 'AMBIGUOUS_MATCH'
  | 'SHARED_TARGET';

export interface MigrationWarning {
  code: MigrationWarningCode;
  sobject: string;
  fieldName?: string;
  /** How many records the warning applies to */
  count: number;
  message: string;
}

export interface MigrationObjectSummary {
  sobject: string;
  kind: MigrationObjectKind;
  recordCount: number;
  actionCounts: Record<MigrationRecordAction, number>;
  copiedFieldCount: number;
  skippedFields: MigrationSkippedField[];
}
