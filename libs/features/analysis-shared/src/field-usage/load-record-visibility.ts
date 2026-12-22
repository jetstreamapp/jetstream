import { logger } from '@jetstream/shared/client-logger';
import { queryAll } from '@jetstream/shared/data';
import { splitArrayToMaxSize } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { composeQuery, getField } from '@jetstreamapp/soql-parser-js';

const IN_CLAUSE_CHUNK_SIZE = 100;

interface UserPermissionAccessRecord {
  PermissionsViewAllData: boolean;
  PermissionsModifyAllData: boolean;
}

interface UserAssignmentRecord {
  PermissionSetId: string;
  ExpirationDate: string | null;
  PermissionSet: { HasActivationRequired: boolean } | null;
  PermissionSetGroup: { HasActivationRequired: boolean } | null;
}

/** Session-activated and expired assignments may not apply right now, so they are never counted as proof of access */
function isAssignmentAlwaysActive({ ExpirationDate, PermissionSet, PermissionSetGroup }: UserAssignmentRecord): boolean {
  return (
    !PermissionSet?.HasActivationRequired &&
    !PermissionSetGroup?.HasActivationRequired &&
    (!ExpirationDate || new Date(ExpirationDate).getTime() > Date.now())
  );
}

async function loadObjectsWithViewAllRecords(org: SalesforceOrgUi, objectApiNames: string[]): Promise<Set<string>> {
  const { queryResults: assignmentResults } = await queryAll<UserAssignmentRecord>(
    org,
    composeQuery({
      fields: ['PermissionSetId', 'ExpirationDate', 'PermissionSet.HasActivationRequired', 'PermissionSetGroup.HasActivationRequired'].map(
        (field) => getField(field),
      ),
      sObject: 'PermissionSetAssignment',
      where: { left: { field: 'AssigneeId', operator: '=', value: org.userId, literalType: 'STRING' } },
    }),
  );
  // A group assignment points at the group's generated permission set, which already has muting applied
  const permissionSetIds = new Set(
    assignmentResults.records.filter(isAssignmentAlwaysActive).map(({ PermissionSetId }) => PermissionSetId),
  );

  const visibleObjects = new Set<string>();
  if (permissionSetIds.size === 0) {
    return visibleObjects;
  }
  for (const objectApiNameChunk of splitArrayToMaxSize(objectApiNames, IN_CLAUSE_CHUNK_SIZE)) {
    const { queryResults } = await queryAll<{ ParentId: string; SobjectType: string }>(
      org,
      composeQuery({
        fields: [getField('ParentId'), getField('SobjectType')],
        sObject: 'ObjectPermissions',
        where: {
          left: { field: 'PermissionsViewAllRecords', operator: '=', value: 'TRUE', literalType: 'BOOLEAN' },
          operator: 'AND',
          right: { left: { field: 'SobjectType', operator: 'IN', value: objectApiNameChunk, literalType: 'STRING' } },
        },
      }),
    );
    queryResults.records
      .filter(({ ParentId }) => permissionSetIds.has(ParentId))
      .forEach(({ SobjectType }) => visibleObjects.add(SobjectType));
  }
  return visibleObjects;
}

/**
 * Objects for which the connected user is confirmed to see every record, through View All Data, Modify All Data or
 * object-level View All. SOQL silently omits records hidden by sharing, so without this a count of 0 does not prove
 * that a field is empty.
 *
 * Never throws: an object is left out whenever full visibility could not be confirmed.
 */
export async function loadObjectsWithFullRecordVisibility(org: SalesforceOrgUi, objectApiNames: string[]): Promise<Set<string>> {
  try {
    const { queryResults } = await queryAll<UserPermissionAccessRecord>(
      org,
      'SELECT PermissionsViewAllData, PermissionsModifyAllData FROM UserPermissionAccess',
    );
    const userPermissions = queryResults.records[0];
    if (userPermissions?.PermissionsViewAllData || userPermissions?.PermissionsModifyAllData) {
      return new Set(objectApiNames);
    }
  } catch (ex) {
    logger.warn('[FIELD_USAGE] Could not determine whether the user can view all data', ex);
  }
  try {
    return await loadObjectsWithViewAllRecords(org, objectApiNames);
  } catch (ex) {
    logger.warn('[FIELD_USAGE] Could not determine object-level record visibility', ex);
    return new Set();
  }
}
