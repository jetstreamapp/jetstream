import { logger } from '@jetstream/shared/client-logger';
import { sobjectOperation, updatePermissionSetRecords } from '@jetstream/shared/data';
import { getErrorMessage, splitArrayToMaxSize } from '@jetstream/shared/utils';
import type { RecordResult, SalesforceOrgUi } from '@jetstream/types';
import {
  FieldPermissionDifference,
  ObjectPermissionDifference,
  PermissionApplyResult,
  PermissionDifference,
  SystemPermissionDifference,
  TabVisibilityDifference,
} from './permission-comparison-types';

const MAX_RECORDS_PER_REQUEST = 200;
/** Object permissions can depend on each other (a detail object needs read on its master), so failures are retried */
const MAX_OBJECT_PERMISSION_ATTEMPTS = 3;
/** System permissions can form multi-step dependency chains split across halves, so failures are retried while making progress */
const MAX_SYSTEM_PERMISSION_ATTEMPTS = 3;

/** Task and Event share their fields, see `isDuplicateValueError` */
const ACTIVITY_SOBJECTS = new Set(['Task', 'Event']);

const DML_OPERATION_ORDER = ['delete', 'update', 'create'] as const;

type PermissionRecordSobject = 'ObjectPermissions' | 'FieldPermissions' | 'PermissionSetTabSetting';

/** One record to write, tied back to the comparison row it came from */
export type PermissionApplyRecord =
  | { rowId: string; operation: 'create' | 'update'; record: Record<string, unknown> }
  | { rowId: string; operation: 'delete'; id: string };

/** System permissions are columns on the profile or permission set, so every change for one parent is one update */
export interface SystemPermissionApplyRecord {
  sobject: 'Profile' | 'PermissionSet';
  recordId: string;
  permissions: { rowId: string; field: string; enabled: boolean }[];
}

export interface PermissionApplyPlan {
  objectPermissions: PermissionApplyRecord[];
  fieldPermissions: PermissionApplyRecord[];
  tabSettings: PermissionApplyRecord[];
  systemPermissions: SystemPermissionApplyRecord[];
}

function getObjectPermissionRecord(row: ObjectPermissionDifference): PermissionApplyRecord {
  const permissions = {
    PermissionsRead: row.source.read,
    PermissionsCreate: row.source.create,
    PermissionsEdit: row.source.edit,
    PermissionsDelete: row.source.delete,
    PermissionsViewAllRecords: row.source.viewAll,
    PermissionsModifyAllRecords: row.source.modifyAll,
    PermissionsViewAllFields: row.source.viewAllFields,
  };
  // Salesforce removes the record on its own once every permission on it is false
  if (row.targetRecordId) {
    return {
      rowId: row.id,
      operation: 'update',
      record: { attributes: { type: 'ObjectPermissions' }, Id: row.targetRecordId, ...permissions },
    };
  }
  return {
    rowId: row.id,
    operation: 'create',
    record: { attributes: { type: 'ObjectPermissions' }, ParentId: row.targetParentId, SobjectType: row.itemName, ...permissions },
  };
}

function getFieldPermissionRecord(row: FieldPermissionDifference): PermissionApplyRecord {
  const permissions = { PermissionsRead: row.source.read, PermissionsEdit: row.source.edit };
  if (row.targetRecordId) {
    return {
      rowId: row.id,
      operation: 'update',
      record: { attributes: { type: 'FieldPermissions' }, Id: row.targetRecordId, ...permissions },
    };
  }
  return {
    rowId: row.id,
    operation: 'create',
    record: {
      attributes: { type: 'FieldPermissions' },
      ParentId: row.targetParentId,
      SobjectType: row.sobject,
      Field: row.itemName,
      ...permissions,
    },
  };
}

function getTabSettingRecord(row: TabVisibilityDifference): PermissionApplyRecord | null {
  if (!row.source) {
    // A tab with no setting is hidden, which is expressed by removing the target's record
    return row.targetRecordId ? { rowId: row.id, operation: 'delete', id: row.targetRecordId } : null;
  }
  if (row.targetRecordId) {
    return {
      rowId: row.id,
      operation: 'update',
      record: { attributes: { type: 'PermissionSetTabSetting' }, Id: row.targetRecordId, Visibility: row.source },
    };
  }
  return {
    rowId: row.id,
    operation: 'create',
    record: { attributes: { type: 'PermissionSetTabSetting' }, ParentId: row.targetParentId, Name: row.itemName, Visibility: row.source },
  };
}

function getSystemPermissionRecords(rows: SystemPermissionDifference[]): SystemPermissionApplyRecord[] {
  const byRecordId = new Map<string, SystemPermissionApplyRecord>();
  rows.forEach((row) => {
    if (row.source === null) {
      return;
    }
    // Profile-owned permission sets cannot be updated directly, the change has to be made on the profile
    const recordId = row.targetProfileId || row.targetParentId;
    let applyRecord = byRecordId.get(recordId);
    if (!applyRecord) {
      applyRecord = { sobject: row.targetProfileId ? 'Profile' : 'PermissionSet', recordId, permissions: [] };
      byRecordId.set(recordId, applyRecord);
    }
    applyRecord.permissions.push({ rowId: row.id, field: row.itemName, enabled: row.source });
  });
  return Array.from(byRecordId.values());
}

/**
 * Turns the chosen differences into the records that make the target match the source. Rows that cannot be applied
 * (`blockedReason`) are left out.
 */
export function buildPermissionApplyPlan(rows: PermissionDifference[]): PermissionApplyPlan {
  const applicableRows = rows.filter(({ blockedReason }) => !blockedReason);
  return {
    objectPermissions: applicableRows
      .filter((row): row is ObjectPermissionDifference => row.category === 'object')
      .map(getObjectPermissionRecord),
    fieldPermissions: applicableRows
      .filter((row): row is FieldPermissionDifference => row.category === 'field')
      .map(getFieldPermissionRecord),
    tabSettings: applicableRows
      .filter((row): row is TabVisibilityDifference => row.category === 'tab')
      .map(getTabSettingRecord)
      .filter((record): record is PermissionApplyRecord => !!record),
    systemPermissions: getSystemPermissionRecords(
      applicableRows.filter((row): row is SystemPermissionDifference => row.category === 'system'),
    ),
  };
}

export function getPermissionApplyPlanSize(plan: PermissionApplyPlan): number {
  return (
    plan.objectPermissions.length +
    plan.fieldPermissions.length +
    plan.tabSettings.length +
    plan.systemPermissions.reduce((total, { permissions }) => total + permissions.length, 0)
  );
}

function getResultErrorMessage(result: RecordResult | undefined): string {
  if (!result) {
    return 'No response from Salesforce';
  }
  if (result.success) {
    return '';
  }
  return result.errors.map(({ message }) => message).join(' ') || 'Unknown error';
}

/**
 * Activity fields (e.g. `Task.Description`) are shared with Event, so Salesforce creates both when one is inserted
 * and rejects the second as a duplicate - the permission was still applied.
 */
function isDuplicateValueError(result: RecordResult | undefined): boolean {
  return (
    !!result && !result.success && result.errors.length > 0 && result.errors.every(({ statusCode }) => statusCode === 'DUPLICATE_VALUE')
  );
}

/**
 * Revoking an object permission causes Salesforce to automatically delete the object's FieldPermissions records, so
 * a subsequent update revoking those field permissions (or deleting an already-removed tab setting) returns
 * `ENTITY_IS_DELETED` — which means the target already has no access, matching the desired state.
 */
function isEntityDeletedError(result: RecordResult | undefined): boolean {
  return (
    !!result && !result.success && result.errors.length > 0 && result.errors.every(({ statusCode }) => statusCode === 'ENTITY_IS_DELETED')
  );
}

function isRevokingToNoAccess(sobject: PermissionRecordSobject, applyRecord: PermissionApplyRecord): boolean {
  if (applyRecord.operation === 'delete') {
    return true;
  }
  if (applyRecord.operation !== 'update') {
    return false;
  }
  if (sobject === 'FieldPermissions') {
    return applyRecord.record.PermissionsRead === false && applyRecord.record.PermissionsEdit === false;
  }
  if (sobject === 'ObjectPermissions') {
    return (
      applyRecord.record.PermissionsRead === false &&
      applyRecord.record.PermissionsCreate === false &&
      applyRecord.record.PermissionsEdit === false &&
      applyRecord.record.PermissionsDelete === false &&
      applyRecord.record.PermissionsViewAllRecords === false &&
      applyRecord.record.PermissionsModifyAllRecords === false &&
      applyRecord.record.PermissionsViewAllFields === false
    );
  }
  return false;
}

/**
 * Requests run one at a time. Every record of a profile or permission set locks the same parent, and parallel
 * requests against one parent fail with UNABLE_TO_LOCK_ROW.
 */
async function writeRecords(
  org: SalesforceOrgUi,
  sobject: PermissionRecordSobject,
  applyRecords: PermissionApplyRecord[],
  onRecordsProcessed: (count: number) => void,
): Promise<PermissionApplyResult[]> {
  const results: PermissionApplyResult[] = [];
  for (const operation of DML_OPERATION_ORDER) {
    const recordsForOperation = applyRecords.filter((applyRecord) => applyRecord.operation === operation);
    if (!recordsForOperation.length) {
      continue;
    }
    for (const chunk of splitArrayToMaxSize(recordsForOperation, MAX_RECORDS_PER_REQUEST)) {
      try {
        const body =
          operation === 'delete'
            ? { ids: chunk.flatMap((applyRecord) => (applyRecord.operation === 'delete' ? [applyRecord.id] : [])) }
            : { records: chunk.flatMap((applyRecord) => (applyRecord.operation === 'delete' ? [] : [applyRecord.record])) };
        const response = (await sobjectOperation(org, sobject, operation, body, { allOrNone: false })) as RecordResult[];
        chunk.forEach((applyRecord, i) => {
          const result = response[i];
          const isSharedActivityField =
            sobject === 'FieldPermissions' &&
            applyRecord.operation === 'create' &&
            ACTIVITY_SOBJECTS.has(String(applyRecord.record.SobjectType));
          const alreadyRemoved = isRevokingToNoAccess(sobject, applyRecord) && isEntityDeletedError(result);
          const success = !!result?.success || (isSharedActivityField && isDuplicateValueError(result)) || alreadyRemoved;
          const { rowId } = applyRecord;
          results.push(success ? { rowId, success } : { rowId, success, error: getResultErrorMessage(result) });
        });
      } catch (ex) {
        // A failed request should not lose the results of the other requests
        logger.warn('[PERMISSION COMPARISON] request failed', ex);
        chunk.forEach(({ rowId }) => results.push({ rowId, success: false, error: getErrorMessage(ex) || 'Request failed' }));
      }
      onRecordsProcessed(chunk.length);
    }
  }
  return results;
}

/** Retries failed object permissions while each pass makes progress, so a dependency applied in the same run is picked up */
async function writeObjectPermissions(
  org: SalesforceOrgUi,
  applyRecords: PermissionApplyRecord[],
  onRecordsProcessed: (count: number) => void,
): Promise<PermissionApplyResult[]> {
  const resultsByRowId = new Map<string, PermissionApplyResult>();
  let pending = applyRecords;
  for (let attempt = 0; attempt < MAX_OBJECT_PERMISSION_ATTEMPTS && pending.length; attempt++) {
    // Only the first pass counts toward progress, a retry re-sends records that were already counted
    const results = await writeRecords(org, 'ObjectPermissions', pending, attempt === 0 ? onRecordsProcessed : () => undefined);
    results.forEach((result) => resultsByRowId.set(result.rowId, result));
    const failedRowIds = new Set(results.filter(({ success }) => !success).map(({ rowId }) => rowId));
    const madeProgress = failedRowIds.size < pending.length;
    pending = pending.filter(({ rowId }) => failedRowIds.has(rowId));
    if (!madeProgress) {
      break;
    }
  }
  return Array.from(resultsByRowId.values());
}

/**
 * System permissions for one profile or permission set are written in one update, which Salesforce rejects entirely
 * if any single permission is not allowed (a missing dependency, or one the license does not include). When that
 * happens the permissions are split in half until only the rejected ones are left, so everything else still applies.
 */
async function writeSystemPermissions(
  org: SalesforceOrgUi,
  { sobject, recordId, permissions }: SystemPermissionApplyRecord,
): Promise<PermissionApplyResult[]> {
  type Permission = SystemPermissionApplyRecord['permissions'][number];

  /** `requestFailed` is a network or session failure rather than Salesforce rejecting a permission */
  const update = async (permissionsToApply: Permission[]): Promise<{ result?: RecordResult; requestFailed: boolean }> => {
    const record: Record<string, unknown> = { attributes: { type: sobject }, Id: recordId };
    permissionsToApply.forEach(({ field, enabled }) => (record[field] = enabled));
    try {
      const [result] = (await sobjectOperation(org, sobject, 'update', { records: [record] }, { allOrNone: false })) as RecordResult[];
      return { result, requestFailed: false };
    } catch (ex) {
      logger.warn('[PERMISSION COMPARISON] system permission update failed', ex);
      const message = getErrorMessage(ex) || 'Request failed';
      return { result: { success: false, errors: [{ fields: [], message, statusCode: 'UNKNOWN' }] }, requestFailed: true };
    }
  };

  const apply = async (permissionsToApply: Permission[]): Promise<PermissionApplyResult[]> => {
    if (!permissionsToApply.length) {
      return [];
    }
    const { result, requestFailed } = await update(permissionsToApply);
    if (result?.success) {
      return permissionsToApply.map(({ rowId }) => ({ rowId, success: true }));
    }
    // Splitting only helps find a permission Salesforce rejected, a failed request would fail the same way every time
    if (permissionsToApply.length === 1 || requestFailed) {
      return permissionsToApply.map(({ rowId }) => ({ rowId, success: false, error: getResultErrorMessage(result) }));
    }
    const midpoint = Math.ceil(permissionsToApply.length / 2);
    const firstHalf = await apply(permissionsToApply.slice(0, midpoint));
    const secondHalf = await apply(permissionsToApply.slice(midpoint));
    return [...firstHalf, ...secondHalf];
  };

  const resultsByRowId = new Map<string, PermissionApplyResult>();
  let pending = permissions;
  // A permission can depend on one in the half applied after it, so rejected ones are retried while passes make progress
  for (let attempt = 0; attempt < MAX_SYSTEM_PERMISSION_ATTEMPTS && pending.length; attempt++) {
    const attemptResults = await apply(pending);
    attemptResults.forEach((result) => resultsByRowId.set(result.rowId, result));
    const failedRowIds = new Set(attemptResults.filter(({ success }) => !success).map(({ rowId }) => rowId));
    const madeProgress = failedRowIds.size < pending.length;
    pending = pending.filter(({ rowId }) => failedRowIds.has(rowId));
    if (!madeProgress) {
      break;
    }
  }
  return Array.from(resultsByRowId.values());
}

export interface ApplyPermissionDifferencesProgress {
  label: string;
  processed: number;
  total: number;
}

/**
 * Makes the target org match the source for the chosen differences and reports the outcome of every row.
 *
 * Order matters: field permissions require read access on the object, and many system permissions require object
 * permissions, so object permissions go first and system permissions last.
 */
export async function applyPermissionDifferences(
  targetOrg: SalesforceOrgUi,
  rows: PermissionDifference[],
  onProgress?: (progress: ApplyPermissionDifferencesProgress) => void,
): Promise<Map<string, PermissionApplyResult>> {
  const plan = buildPermissionApplyPlan(rows);
  const total = getPermissionApplyPlanSize(plan);
  const resultsByRowId = new Map<string, PermissionApplyResult>();
  let processed = 0;
  let label = '';

  const collect = (results: PermissionApplyResult[]) => results.forEach((result) => resultsByRowId.set(result.rowId, result));
  const emit = (nextLabel: string) => {
    label = nextLabel;
    onProgress?.({ label, processed, total });
  };
  const handleRecordsProcessed = (count: number) => {
    processed += count;
    onProgress?.({ label, processed, total });
  };

  if (plan.objectPermissions.length) {
    emit('Applying object permissions');
    collect(await writeObjectPermissions(targetOrg, plan.objectPermissions, handleRecordsProcessed));
  }
  if (plan.fieldPermissions.length) {
    emit('Applying field permissions');
    collect(await writeRecords(targetOrg, 'FieldPermissions', plan.fieldPermissions, handleRecordsProcessed));
  }
  if (plan.tabSettings.length) {
    emit('Applying tab visibility');
    collect(await writeRecords(targetOrg, 'PermissionSetTabSetting', plan.tabSettings, handleRecordsProcessed));
  }
  if (plan.systemPermissions.length) {
    emit('Applying system permissions');
    for (const systemPermissionRecord of plan.systemPermissions) {
      collect(await writeSystemPermissions(targetOrg, systemPermissionRecord));
      handleRecordsProcessed(systemPermissionRecord.permissions.length);
    }
  }

  // Revoking an object permission can be rejected while a system permission that implied it was still enabled
  const failedObjectPermissions = plan.objectPermissions.filter(({ rowId }) => resultsByRowId.get(rowId)?.success === false);
  let objectRetrySucceeded = false;
  if (failedObjectPermissions.length && plan.systemPermissions.length) {
    emit('Retrying object permissions');
    const retryResults = await writeObjectPermissions(targetOrg, failedObjectPermissions, () => undefined);
    objectRetrySucceeded = retryResults.some(({ success }) => success);
    collect(retryResults);
  }

  // Field permission revocations can fail while View All Fields (object) or View All Data (system) was still enabled
  const failedFieldPermissions = plan.fieldPermissions.filter(({ rowId }) => resultsByRowId.get(rowId)?.success === false);
  if (failedFieldPermissions.length && (objectRetrySucceeded || plan.systemPermissions.length)) {
    emit('Retrying field permissions');
    collect(await writeRecords(targetOrg, 'FieldPermissions', failedFieldPermissions, () => undefined));
  }

  // Touch modified profiles and permission sets so SFDX source tracking picks up object/field/tab changes
  const profileIds = new Set<string>();
  const permissionSetIds = new Set<string>();
  rows.forEach((row) => {
    if (row.category === 'system' || resultsByRowId.get(row.id)?.success !== true) {
      return;
    }
    if (row.parentType === 'Profile' && row.targetProfileId) {
      profileIds.add(row.targetProfileId);
    } else if (row.parentType === 'PermissionSet') {
      permissionSetIds.add(row.targetParentId);
    }
  });
  if (profileIds.size || permissionSetIds.size) {
    try {
      await updatePermissionSetRecords(targetOrg, {
        profileIds: Array.from(profileIds),
        permissionSetIds: Array.from(permissionSetIds),
      });
    } catch (ex) {
      logger.warn('[PERMISSION COMPARISON] Error flagging permission sets as updated', ex);
    }
  }

  return resultsByRowId;
}
