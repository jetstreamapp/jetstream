import { HIGH_RISK_SYSTEM_PERMISSIONS } from '@jetstream/shared/constants';
import { composeQuery, getField, WhereClause } from '@jetstreamapp/soql-parser-js';

/** Salesforce key prefix for MutingPermissionSet ids, the only way to tell a muting group component from a regular member */
export const MUTING_PERMISSION_SET_ID_PREFIX = '0QM';

export function isMutingPermissionSetId(id: string): boolean {
  return id.startsWith(MUTING_PERMISSION_SET_ID_PREFIX);
}

function whereSobjectTypeIn(objectTypes?: string[]): WhereClause | undefined {
  if (!objectTypes || objectTypes.length === 0) {
    return undefined;
  }
  return {
    left: {
      field: 'SobjectType',
      operator: 'IN',
      value: objectTypes,
      literalType: 'STRING',
    },
  };
}

/**
 * Optional `PermissionSet` columns that identify a permission set as NOT an admin-deletable custom one
 * (managed package, Salesforce-standard, or the set backing a group / session activation). Read by
 * `buildPermissionExportFindings` to keep `PERMSET_NO_ASSIGNMENTS` from advising deletion of something
 * that cannot be deleted. Optional because availability varies by API version, so they go through the
 * same describe intersection as the system permission columns.
 */
export const OPTIONAL_PERMISSION_SET_METADATA_FIELDS: readonly string[] = ['NamespacePrefix', 'IsCustom', 'Type'];

/**
 * @param systemPermissionFields `PermissionSet.Permissions*` columns to SELECT. Defaults to the full
 *   {@link HIGH_RISK_SYSTEM_PERMISSIONS} catalog; callers should pass the subset that actually exists in
 *   the target org (many `Permissions*` columns are edition/license/feature dependent and selecting a
 *   missing one fails the whole query with INVALID_FIELD).
 * @param metadataFields Subset of {@link OPTIONAL_PERMISSION_SET_METADATA_FIELDS} present in the org.
 */
export function buildPermissionSetByIdSoql(
  ids: string[],
  systemPermissionFields?: readonly string[],
  metadataFields: readonly string[] = OPTIONAL_PERMISSION_SET_METADATA_FIELDS,
): string {
  const permissionFields = systemPermissionFields ?? HIGH_RISK_SYSTEM_PERMISSIONS.map((perm) => perm.field);
  return composeQuery({
    fields: [
      getField('Id'),
      getField('Name'),
      getField('Label'),
      getField('Description'),
      getField('IsOwnedByProfile'),
      getField('ProfileId'),
      getField('Profile.Name'),
      getField('CreatedDate'),
      getField('LastModifiedDate'),
      getField('CreatedBy.Name'),
      getField('LastModifiedBy.Name'),
      // Identify non-deletable permission sets (managed / standard / group / session backed).
      ...metadataFields.map((field) => getField(field)),
      // High-risk system permissions, surfaced as findings (Modify All Data, View All Data, etc.).
      ...permissionFields.map((field) => getField(field)),
    ],
    sObject: 'PermissionSet',
    where: {
      left: {
        field: 'Id',
        operator: 'IN',
        value: ids,
        literalType: 'STRING',
      },
    },
  });
}

export function buildObjectPermissionsByParentSoql(parentIds: string[], objectTypes?: string[]): string {
  const objectTypeWhere = whereSobjectTypeIn(objectTypes);
  return composeQuery({
    fields: [
      getField('Id'),
      getField('ParentId'),
      getField('SobjectType'),
      getField('PermissionsRead'),
      getField('PermissionsCreate'),
      getField('PermissionsEdit'),
      getField('PermissionsDelete'),
      getField('PermissionsViewAllRecords'),
      getField('PermissionsModifyAllRecords'),
      getField('PermissionsViewAllFields'),
    ],
    sObject: 'ObjectPermissions',
    where: {
      left: {
        field: 'ParentId',
        operator: 'IN',
        value: parentIds,
        literalType: 'STRING',
      },
      ...(objectTypeWhere
        ? {
            operator: 'AND',
            right: objectTypeWhere,
          }
        : {}),
    },
  });
}

/** `a IN (...) AND b IN (...) AND ...` for every non-empty list */
function whereAllIn([{ field, values }, ...rest]: [
  { field: string; values: string[] },
  ...{ field: string; values: string[] }[],
]): WhereClause {
  const left = { field, operator: 'IN' as const, value: values, literalType: 'STRING' as const };
  const [next, ...remaining] = rest.filter((condition) => condition.values.length > 0);
  return next ? { left, operator: 'AND', right: whereAllIn([next, ...remaining]) } : { left };
}

/**
 * @param fields Optional `Object.Field` names to limit the result to; without it every field on the
 *   given objects is returned, which can be tens of thousands of rows on a large object.
 */
export function buildFieldPermissionsByParentSoql(parentIds: string[], objectTypes?: string[], fields?: string[]): string {
  return composeQuery({
    fields: [
      getField('Id'),
      getField('ParentId'),
      getField('SobjectType'),
      getField('Field'),
      getField('PermissionsRead'),
      getField('PermissionsEdit'),
    ],
    sObject: 'FieldPermissions',
    where: whereAllIn([
      { field: 'ParentId', values: parentIds },
      { field: 'SobjectType', values: objectTypes ?? [] },
      { field: 'Field', values: fields ?? [] },
    ]),
  });
}

/** Returns `ParentId` and `rowCount` for every parent that has field permissions, to size a read before starting it */
export function buildFieldPermissionCountsByParentSoql(parentIds: string[], objectTypes?: string[]): string {
  return composeQuery({
    fields: [getField('ParentId'), getField({ functionName: 'COUNT', parameters: 'Id', alias: 'rowCount' })],
    sObject: 'FieldPermissions',
    where: whereAllIn([
      { field: 'ParentId', values: parentIds },
      { field: 'SobjectType', values: objectTypes ?? [] },
    ]),
    groupBy: [{ field: 'ParentId' }],
  });
}

/** @param tabNames Optional tab api names to limit the result to */
export function buildTabSettingsByParentSoql(parentIds: string[], tabNames?: string[]): string {
  return composeQuery({
    fields: [getField('Id'), getField('ParentId'), getField('Name'), getField('Visibility')],
    sObject: 'PermissionSetTabSetting',
    where: whereAllIn([
      { field: 'ParentId', values: parentIds },
      { field: 'Name', values: tabNames ?? [] },
    ]),
  });
}

export function buildSetupEntityAccessByParentSoql(
  parentIds: string[],
  setupEntityTypes: readonly string[],
  setupEntityIds?: string[],
): string {
  return composeQuery({
    fields: [getField('Id'), getField('ParentId'), getField('SetupEntityId'), getField('SetupEntityType')],
    sObject: 'SetupEntityAccess',
    where: whereAllIn([
      { field: 'ParentId', values: parentIds },
      { field: 'SetupEntityType', values: [...setupEntityTypes] },
      { field: 'SetupEntityId', values: setupEntityIds ?? [] },
    ]),
  });
}

const PERMISSION_SET_ASSIGNMENT_FIELDS = ['Id', 'PermissionSetId', 'PermissionSetGroupId', 'AssigneeId'];

export function buildPermissionSetAssignmentsByPermissionSetSoql(permissionSetIds: string[]): string {
  return composeQuery({
    fields: PERMISSION_SET_ASSIGNMENT_FIELDS.map((field) => getField(field)),
    sObject: 'PermissionSetAssignment',
    where: {
      left: {
        field: 'PermissionSetId',
        operator: 'IN',
        value: permissionSetIds,
        literalType: 'STRING',
      },
    },
  });
}

/**
 * Users assigned to the groups. A group assignment points at the permission set that Salesforce maintains for the
 * group, not at the group's members, so these are not found by querying the members' assignments.
 */
export function buildPermissionSetAssignmentsByGroupSoql(groupIds: string[]): string {
  return composeQuery({
    fields: PERMISSION_SET_ASSIGNMENT_FIELDS.map((field) => getField(field)),
    sObject: 'PermissionSetAssignment',
    where: {
      left: {
        field: 'PermissionSetGroupId',
        operator: 'IN',
        value: groupIds,
        literalType: 'STRING',
      },
    },
  });
}

export function buildPermissionSetGroupComponentsByPermissionSetSoql(permissionSetIds: string[]): string {
  return composeQuery({
    fields: [getField('Id'), getField('PermissionSetGroupId'), getField('PermissionSetId')],
    sObject: 'PermissionSetGroupComponent',
    where: {
      left: {
        field: 'PermissionSetId',
        operator: 'IN',
        value: permissionSetIds,
        literalType: 'STRING',
      },
    },
  });
}

export function buildPermissionSetGroupByIdSoql(groupIds: string[]): string {
  return composeQuery({
    fields: [getField('Id'), getField('DeveloperName'), getField('MasterLabel')],
    sObject: 'PermissionSetGroup',
    where: {
      left: {
        field: 'Id',
        operator: 'IN',
        value: groupIds,
        literalType: 'STRING',
      },
    },
  });
}

/**
 * All components of the given groups (not just the selected permission sets). This is how muting
 * permission sets are discovered: `MutingPermissionSet` has no group column in any API, the only
 * link is a `PermissionSetGroupComponent` row whose `PermissionSetId` holds the muting set's id
 * (key prefix `0QM`).
 */
export function buildPermissionSetGroupComponentsByGroupSoql(groupIds: string[]): string {
  return composeQuery({
    fields: [getField('Id'), getField('PermissionSetGroupId'), getField('PermissionSetId')],
    sObject: 'PermissionSetGroupComponent',
    where: {
      left: {
        field: 'PermissionSetGroupId',
        operator: 'IN',
        value: groupIds,
        literalType: 'STRING',
      },
    },
  });
}

export function buildMutingPermissionSetsByIdSoql(mutingPermissionSetIds: string[]): string {
  return composeQuery({
    fields: [getField('Id'), getField('DeveloperName'), getField('MasterLabel')],
    sObject: 'MutingPermissionSet',
    where: {
      left: {
        field: 'Id',
        operator: 'IN',
        value: mutingPermissionSetIds,
        literalType: 'STRING',
      },
    },
  });
}
