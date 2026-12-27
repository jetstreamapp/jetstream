import { logger } from '@jetstream/shared/client-logger';
import { invalidateDescribeCache, sobjectOperation, updatePermissionSetRecords } from '@jetstream/shared/data';
import { getErrorMessage, splitArrayToMaxSize } from '@jetstream/shared/utils';
import type { RecordResult, SalesforceOrgUi } from '@jetstream/types';
import {
  FieldPermissionDifference,
  isSuccessfulOutcome,
  ObjectPermissionDifference,
  PermissionApplyResult,
  PermissionApplyVerification,
  PermissionDifference,
  SetupEntityAccessDifference,
  SystemPermissionDifference,
  TabVisibilityDifference,
} from './permission-comparison-types';
import { assertPermissionSetsUnchanged } from './permission-set-identity';
import { formatPermissionValue, isSamePermissionValue } from './permission-value-formatters';
import { findChangedSetupEntityRowIds, readTargetPermissionValues, TargetPermissionValue } from './read-target-permission-values';

const MAX_RECORDS_PER_REQUEST = 200;
/** Object permissions can depend on each other (a detail object needs read on its master), so failures are retried */
const MAX_OBJECT_PERMISSION_ATTEMPTS = 3;
/** System permissions can form multi-step dependency chains split across halves, so failures are retried while making progress */
const MAX_SYSTEM_PERMISSION_ATTEMPTS = 3;
/** Isolating a handful of rejected permissions among hundreds fits well within this, isolating hundreds never pays off */
const MAX_SYSTEM_PERMISSION_REQUESTS_PER_PARENT = 60;

const DML_OPERATION_ORDER = ['delete', 'update', 'create'] as const;

/** Rejections that are about the profile or permission set itself, so sending fewer permissions gives the same answer */
const PARENT_ERROR_CODES = new Set([
  'ENTITY_IS_DELETED',
  'INSUFFICIENT_ACCESS',
  'INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY',
  'INSUFFICIENT_ACCESS_OR_READONLY',
  'INVALID_CROSS_REFERENCE_KEY',
  'MALFORMED_ID',
  'REQUEST_LIMIT_EXCEEDED',
  'UNABLE_TO_LOCK_ROW',
]);

/**
 * Rejections that do not say whether the target has the requested access: the record already exists (Salesforce creates the
 * Task and Event permission for a shared activity field together), or is already gone.
 */
const INCONCLUSIVE_ERROR_CODES = new Set(['DUPLICATE_VALUE', 'ENTITY_IS_DELETED']);

type PermissionRecordSobject = 'ObjectPermissions' | 'FieldPermissions' | 'PermissionSetTabSetting' | 'SetupEntityAccess';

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
  setupEntityAccess: PermissionApplyRecord[];
  systemPermissions: SystemPermissionApplyRecord[];
}

/**
 * An update only carries the flags that differ, so a flag someone else changes on the same record in the meantime is not
 * put back. A new record needs every flag. Salesforce removes a record on its own once every permission on it is false.
 */
function getAccessFlags<Key extends string>(
  fieldNameByKey: Record<Key, string>,
  source: Record<Key, boolean>,
  target: Record<Key, boolean>,
  onlyChanged: boolean,
): Record<string, boolean> {
  return Object.fromEntries(
    (Object.keys(fieldNameByKey) as Key[])
      .filter((key) => !onlyChanged || source[key] !== target[key])
      .map((key) => [fieldNameByKey[key], source[key]]),
  );
}

const OBJECT_PERMISSION_FIELDS = {
  read: 'PermissionsRead',
  create: 'PermissionsCreate',
  edit: 'PermissionsEdit',
  delete: 'PermissionsDelete',
  viewAll: 'PermissionsViewAllRecords',
  modifyAll: 'PermissionsModifyAllRecords',
  viewAllFields: 'PermissionsViewAllFields',
} as const;

const FIELD_PERMISSION_FIELDS = { read: 'PermissionsRead', edit: 'PermissionsEdit' } as const;

function getObjectPermissionRecord(row: ObjectPermissionDifference): PermissionApplyRecord {
  const permissions = getAccessFlags(OBJECT_PERMISSION_FIELDS, row.source, row.target, !!row.targetRecordId);
  const attributes = { type: 'ObjectPermissions' };
  return row.targetRecordId
    ? { rowId: row.id, operation: 'update', record: { attributes, Id: row.targetRecordId, ...permissions } }
    : {
        rowId: row.id,
        operation: 'create',
        record: { attributes, ParentId: row.targetParentId, SobjectType: row.itemName, ...permissions },
      };
}

function getFieldPermissionRecord(row: FieldPermissionDifference): PermissionApplyRecord {
  const permissions = getAccessFlags(FIELD_PERMISSION_FIELDS, row.source, row.target, !!row.targetRecordId);
  const attributes = { type: 'FieldPermissions' };
  return row.targetRecordId
    ? { rowId: row.id, operation: 'update', record: { attributes, Id: row.targetRecordId, ...permissions } }
    : {
        rowId: row.id,
        operation: 'create',
        record: { attributes, ParentId: row.targetParentId, SobjectType: row.sobject, Field: row.itemName, ...permissions },
      };
}

function getTabSettingRecord(row: TabVisibilityDifference): PermissionApplyRecord | null {
  if (!row.source) {
    // A tab with no setting is hidden, which is expressed by removing the target's record
    return row.targetRecordId ? { rowId: row.id, operation: 'delete', id: row.targetRecordId } : null;
  }
  const attributes = { type: 'PermissionSetTabSetting' };
  return row.targetRecordId
    ? { rowId: row.id, operation: 'update', record: { attributes, Id: row.targetRecordId, Visibility: row.source } }
    : {
        rowId: row.id,
        operation: 'create',
        record: { attributes, ParentId: row.targetParentId, Name: row.itemName, Visibility: row.source },
      };
}

/** The record is the access, so it is created to grant and deleted to revoke */
function getSetupEntityAccessRecord(row: SetupEntityAccessDifference): PermissionApplyRecord | null {
  if (!row.source) {
    return row.targetRecordId ? { rowId: row.id, operation: 'delete', id: row.targetRecordId } : null;
  }
  return row.targetSetupEntityId
    ? {
        rowId: row.id,
        operation: 'create',
        record: { attributes: { type: 'SetupEntityAccess' }, ParentId: row.targetParentId, SetupEntityId: row.targetSetupEntityId },
      }
    : null;
}

/** The few system permissions that have another field name on `Profile` than on `PermissionSet`, which is what is compared */
const PROFILE_FIELD_BY_PERMISSION: Record<string, string> = {
  PermissionsCreatePackaging: 'PermissionsCreateMultiforce',
  PermissionsInstallPackaging: 'PermissionsInstallMultiforce',
  PermissionsPublishPackaging: 'PermissionsPublishMultiforce',
};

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
    const field = (row.targetProfileId && PROFILE_FIELD_BY_PERMISSION[row.itemName]) || row.itemName;
    applyRecord.permissions.push({ rowId: row.id, field, enabled: row.source });
  });
  return Array.from(byRecordId.values());
}

function isApplyRecord(record: PermissionApplyRecord | null): record is PermissionApplyRecord {
  return !!record;
}

/**
 * Turns the chosen differences into the records that make the target match the source. Rows that cannot be applied
 * (`blockedReason`) are left out.
 */
export function buildPermissionApplyPlan(rows: PermissionDifference[]): PermissionApplyPlan {
  const applicableRows = rows.filter(({ blockedReason }) => !blockedReason);
  return {
    objectPermissions: applicableRows.filter((row) => row.category === 'object').map(getObjectPermissionRecord),
    fieldPermissions: applicableRows.filter((row) => row.category === 'field').map(getFieldPermissionRecord),
    tabSettings: applicableRows
      .filter((row) => row.category === 'tab')
      .map(getTabSettingRecord)
      .filter(isApplyRecord),
    setupEntityAccess: applicableRows
      .filter((row) => row.category === 'setup')
      .map(getSetupEntityAccessRecord)
      .filter(isApplyRecord),
    systemPermissions: getSystemPermissionRecords(applicableRows.filter((row) => row.category === 'system')),
  };
}

function hasOnlyErrorCodes(result: RecordResult | undefined, errorCodes: ReadonlySet<string>): boolean {
  return !!result && !result.success && result.errors.length > 0 && result.errors.every(({ statusCode }) => errorCodes.has(statusCode));
}

function getResultErrorMessage(result: RecordResult | undefined): string {
  if (!result || result.success) {
    return 'No response from Salesforce';
  }
  return result.errors.map(({ message }) => message).join(' ') || 'Unknown error';
}

function getWriteResult(rowId: string, result: RecordResult | undefined): PermissionApplyResult {
  if (result?.success) {
    return { rowId, outcome: 'applied' };
  }
  const outcome = !result || hasOnlyErrorCodes(result, INCONCLUSIVE_ERROR_CODES) ? 'unknown' : 'failed';
  return { rowId, outcome, message: getResultErrorMessage(result) };
}

export interface ApplyPermissionDifferencesProgress {
  /** Stopping only has an effect until everything was sent, which is when `verifying` starts */
  phase: 'checking' | 'writing' | 'verifying';
  label: string;
  processed: number;
  total: number;
}

export interface ApplyPermissionDifferencesOptions {
  onProgress?: (progress: ApplyPermissionDifferencesProgress) => void;
  /** Checked between requests. What was already sent stays, and the rest is reported as `skipped`. */
  shouldStop?: () => boolean;
}

export interface ApplyPermissionDifferencesResult {
  results: Map<string, PermissionApplyResult>;
  /** The rows as they were sent, with the target's access read right before the change */
  rows: PermissionDifference[];
  verification: PermissionApplyVerification;
}

/** Thrown when the checks before the first write fail, which guarantees the target was not changed */
export class PermissionApplyNotStartedError extends Error {}

interface WriteContext {
  org: SalesforceOrgUi;
  shouldStop: () => boolean;
  /** Called with the number of rows that have an answer. Retries do not report, their rows were already counted. */
  onProcessed: (count: number) => void;
}

/**
 * Requests run one at a time. Every record of a profile or permission set locks the same parent, and parallel
 * requests against one parent fail with UNABLE_TO_LOCK_ROW.
 */
async function writeRecords(
  { org, shouldStop, onProcessed }: WriteContext,
  sobject: PermissionRecordSobject,
  applyRecords: PermissionApplyRecord[],
): Promise<PermissionApplyResult[]> {
  const results: PermissionApplyResult[] = [];
  for (const operation of DML_OPERATION_ORDER) {
    const recordsForOperation = applyRecords.filter((applyRecord) => applyRecord.operation === operation);
    for (const chunk of splitArrayToMaxSize(recordsForOperation, MAX_RECORDS_PER_REQUEST)) {
      if (!chunk.length) {
        continue;
      }
      if (shouldStop()) {
        return results;
      }
      try {
        const body =
          operation === 'delete'
            ? { ids: chunk.flatMap((applyRecord) => (applyRecord.operation === 'delete' ? [applyRecord.id] : [])) }
            : { records: chunk.flatMap((applyRecord) => (applyRecord.operation === 'delete' ? [] : [applyRecord.record])) };
        const response = (await sobjectOperation(org, sobject, operation, body, { allOrNone: false })) as RecordResult[];
        chunk.forEach(({ rowId }, i) => results.push(getWriteResult(rowId, response[i])));
      } catch (ex) {
        // A failed request should not lose the results of the others. Salesforce may have made the changes even though the
        // response never arrived, so the outcome is unknown until the target is read again.
        logger.warn('[PERMISSION COMPARISON] request failed', ex);
        chunk.forEach(({ rowId }) => results.push({ rowId, outcome: 'unknown', message: getErrorMessage(ex) || 'Request failed' }));
      }
      onProcessed(chunk.length);
    }
  }
  return results;
}

/** Runs `write` again for the rejected items while each pass makes progress, so a dependency applied in the same run is picked up */
async function writeWithRetries<Item extends { rowId: string }>(
  context: WriteContext,
  items: Item[],
  maxAttempts: number,
  write: (context: WriteContext, items: Item[]) => Promise<PermissionApplyResult[]>,
): Promise<PermissionApplyResult[]> {
  const resultsByRowId = new Map<string, PermissionApplyResult>();
  let pending = items;
  for (let attempt = 0; attempt < maxAttempts && pending.length && !context.shouldStop(); attempt++) {
    const results = await write(attempt === 0 ? context : { ...context, onProcessed: () => undefined }, pending);
    results.forEach((result) => resultsByRowId.set(result.rowId, result));
    const rejectedRowIds = new Set(results.filter(({ outcome }) => outcome === 'failed').map(({ rowId }) => rowId));
    const madeProgress = rejectedRowIds.size < pending.length;
    pending = pending.filter(({ rowId }) => rejectedRowIds.has(rowId));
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
  context: WriteContext,
  { sobject, recordId, permissions }: SystemPermissionApplyRecord,
): Promise<PermissionApplyResult[]> {
  type Permission = SystemPermissionApplyRecord['permissions'][number];
  let requestCount = 0;

  /** `canIsolate` is false when sending fewer permissions would get the same answer */
  const update = async (permissionsToApply: Permission[]): Promise<{ result: PermissionApplyResult; canIsolate: boolean }> => {
    const record: Record<string, unknown> = { attributes: { type: sobject }, Id: recordId };
    permissionsToApply.forEach(({ field, enabled }) => (record[field] = enabled));
    const [{ rowId }] = permissionsToApply;
    requestCount++;
    try {
      const [result] = (await sobjectOperation(
        context.org,
        sobject,
        'update',
        { records: [record] },
        { allOrNone: false },
      )) as RecordResult[];
      return { result: getWriteResult(rowId, result), canIsolate: !!result && !hasOnlyErrorCodes(result, PARENT_ERROR_CODES) };
    } catch (ex) {
      logger.warn('[PERMISSION COMPARISON] system permission update failed', ex);
      return { result: { rowId, outcome: 'unknown', message: getErrorMessage(ex) || 'Request failed' }, canIsolate: false };
    }
  };

  const apply = async (passContext: WriteContext, permissionsToApply: Permission[]): Promise<PermissionApplyResult[]> => {
    if (!permissionsToApply.length || passContext.shouldStop()) {
      return [];
    }
    const { result, canIsolate } = await update(permissionsToApply);
    const isLastRequest = requestCount >= MAX_SYSTEM_PERMISSION_REQUESTS_PER_PARENT;
    if (isSuccessfulOutcome(result.outcome) || permissionsToApply.length === 1 || !canIsolate || isLastRequest) {
      passContext.onProcessed(permissionsToApply.length);
      return permissionsToApply.map(({ rowId }) => ({ ...result, rowId }));
    }
    const midpoint = Math.ceil(permissionsToApply.length / 2);
    const firstHalf = await apply(passContext, permissionsToApply.slice(0, midpoint));
    const secondHalf = await apply(passContext, permissionsToApply.slice(midpoint));
    return [...firstHalf, ...secondHalf];
  };

  // A permission can depend on one in the half applied after it, so rejected ones are retried while passes make progress
  const results = await writeWithRetries(
    { ...context, shouldStop: () => context.shouldStop() || requestCount >= MAX_SYSTEM_PERMISSION_REQUESTS_PER_PARENT },
    permissions,
    MAX_SYSTEM_PERMISSION_ATTEMPTS,
    apply,
  );
  if (requestCount < MAX_SYSTEM_PERMISSION_REQUESTS_PER_PARENT || context.shouldStop()) {
    return results;
  }
  // Out of requests, as opposed to stopped by the user, which is reported as skipped
  const answeredRowIds = new Set(results.map(({ rowId }) => rowId));
  const unanswered = permissions.filter(({ rowId }) => !answeredRowIds.has(rowId));
  context.onProcessed(unanswered.length);
  return [
    ...results,
    ...unanswered.map(({ rowId }): PermissionApplyResult => ({
      rowId,
      outcome: 'failed',
      message:
        'Not sent, because Salesforce rejected too many other system permissions in the same update. Fix or deselect those, then apply this one again.',
    })),
  ];
}

/** Splits the rows into what still has to be sent and what the target's current access already decides */
function getRowsToWrite(
  rows: PermissionDifference[],
  currentValues: Map<string, TargetPermissionValue>,
  changedSetupEntityRowIds: ReadonlySet<string>,
): { rowsToWrite: PermissionDifference[]; results: PermissionApplyResult[] } {
  const rowsToWrite: PermissionDifference[] = [];
  const results: PermissionApplyResult[] = [];
  rows.forEach((row) => {
    if (changedSetupEntityRowIds.has(row.id)) {
      results.push({
        rowId: row.id,
        outcome: 'conflict',
        message: `${row.itemName} was renamed or removed in the target org since the comparison. Refresh the comparison, then review it again.`,
      });
      return;
    }
    const current = currentValues.get(row.id);
    if (!current) {
      results.push({ rowId: row.id, outcome: 'failed', message: 'The current access in the target org could not be read' });
      return;
    }
    const observedDisplay = formatPermissionValue({ category: row.category, source: current.value });
    if (isSamePermissionValue(current.value, row.source)) {
      results.push({ rowId: row.id, outcome: 'unchanged', observedDisplay });
    } else if (!isSamePermissionValue(current.value, row.target)) {
      results.push({
        rowId: row.id,
        outcome: 'conflict',
        message: `The target changed since the comparison and now has: ${observedDisplay}. Review the difference again before applying it.`,
        observedDisplay,
      });
    } else {
      // The record can have been replaced by another one with the same access
      rowsToWrite.push(row.category === 'system' ? row : { ...row, targetRecordId: current.recordId });
    }
  });
  return { rowsToWrite, results };
}

/** Replaces what the responses said with what the target actually has */
function getVerifiedResult(
  row: PermissionDifference,
  result: PermissionApplyResult,
  observed: TargetPermissionValue | undefined,
): PermissionApplyResult {
  if (!observed) {
    return result;
  }
  const observedDisplay = formatPermissionValue({ category: row.category, source: observed.value });
  if (isSamePermissionValue(observed.value, row.source)) {
    return { rowId: row.id, outcome: 'applied', observedDisplay };
  }
  return {
    rowId: row.id,
    outcome: 'failed',
    message: result.message || `Salesforce accepted the change, but the target now has: ${observedDisplay}`,
    observedDisplay,
  };
}

/**
 * Makes the target org match the source for the chosen differences and reports the outcome of every row.
 *
 * The target is read right before writing, so a row someone else changed in the meantime is reported instead of
 * overwritten, and again afterwards, so the outcome is what the target has rather than what each response claimed.
 *
 * Order matters: many system permissions require object permissions, so object permissions go first and system
 * permissions last.
 */
export async function applyPermissionDifferences(
  targetOrg: SalesforceOrgUi,
  selectedRows: PermissionDifference[],
  { onProgress, shouldStop = () => false }: ApplyPermissionDifferencesOptions = {},
): Promise<ApplyPermissionDifferencesResult> {
  const rows = selectedRows.filter(({ blockedReason }) => !blockedReason);
  const resultsByRowId = new Map<string, PermissionApplyResult>();
  const total = rows.length;
  let processed = 0;
  let label = '';
  let phase: ApplyPermissionDifferencesProgress['phase'] = 'checking';

  const collect = (results: PermissionApplyResult[]) => results.forEach((result) => resultsByRowId.set(result.rowId, result));
  const emit = (nextLabel: string) => {
    label = nextLabel;
    onProgress?.({ phase, label, processed, total });
  };
  const context: WriteContext = {
    org: targetOrg,
    shouldStop,
    onProcessed: (count) => {
      processed += count;
      onProgress?.({ phase, label, processed, total });
    },
  };
  const retryContext: WriteContext = { ...context, onProcessed: () => undefined };

  emit('Checking the target org for changes');
  let rowsToWrite: PermissionDifference[];
  try {
    const expectedParents = new Map(
      rows.map(({ targetParentId, matchKey, targetParentLabel }) => [
        targetParentId,
        { id: targetParentId, key: matchKey, label: targetParentLabel },
      ]),
    );
    await assertPermissionSetsUnchanged(targetOrg, Array.from(expectedParents.values()));
    const changedSetupEntityRowIds = await findChangedSetupEntityRowIds(targetOrg, rows);
    const checked = getRowsToWrite(rows, await readTargetPermissionValues(targetOrg, rows), changedSetupEntityRowIds);
    rowsToWrite = checked.rowsToWrite;
    collect(checked.results);
    processed = checked.results.length;
  } catch (ex) {
    logger.warn('[PERMISSION COMPARISON] unable to check the target before applying', ex);
    throw new PermissionApplyNotStartedError(getErrorMessage(ex) || 'The target org could not be read');
  }

  phase = 'writing';
  const plan = buildPermissionApplyPlan(rowsToWrite);
  const writeObjectPermissions = (writeContext: WriteContext, records: PermissionApplyRecord[]) =>
    writeWithRetries(writeContext, records, MAX_OBJECT_PERMISSION_ATTEMPTS, (passContext, pending) =>
      writeRecords(passContext, 'ObjectPermissions', pending),
    );
  // A change without a clear answer may have been made already, so it is left for the read afterwards instead of sent twice
  const getRejected = (records: PermissionApplyRecord[]) => records.filter(({ rowId }) => resultsByRowId.get(rowId)?.outcome === 'failed');

  if (plan.objectPermissions.length) {
    emit('Applying object permissions');
    collect(await writeObjectPermissions(context, plan.objectPermissions));
  }
  if (plan.fieldPermissions.length) {
    emit('Applying field permissions');
    collect(await writeRecords(context, 'FieldPermissions', plan.fieldPermissions));
  }
  if (plan.tabSettings.length) {
    emit('Applying tab visibility');
    collect(await writeRecords(context, 'PermissionSetTabSetting', plan.tabSettings));
  }
  if (plan.setupEntityAccess.length) {
    emit('Applying class, page and custom permission access');
    collect(await writeRecords(context, 'SetupEntityAccess', plan.setupEntityAccess));
  }
  if (plan.systemPermissions.length) {
    emit('Applying system permissions');
    for (const systemPermissionRecord of plan.systemPermissions) {
      collect(await writeSystemPermissions(context, systemPermissionRecord));
    }

    // Revoking object or field access can be rejected while a system permission that implied it was still enabled
    const rejectedObjectPermissions = getRejected(plan.objectPermissions);
    if (rejectedObjectPermissions.length) {
      emit('Retrying object permissions');
      collect(await writeObjectPermissions(retryContext, rejectedObjectPermissions));
    }
    const rejectedFieldPermissions = getRejected(plan.fieldPermissions);
    if (rejectedFieldPermissions.length) {
      emit('Retrying field permissions');
      collect(await writeRecords(retryContext, 'FieldPermissions', rejectedFieldPermissions));
    }
  }

  const sentRows = rowsToWrite.filter(({ id }) => resultsByRowId.has(id));
  rowsToWrite.forEach(({ id }) => {
    if (!resultsByRowId.has(id)) {
      resultsByRowId.set(id, { rowId: id, outcome: 'skipped', message: 'Stopped before this change was sent' });
    }
  });

  let verification: PermissionApplyVerification = 'notNeeded';
  if (sentRows.length) {
    phase = 'verifying';
    emit('Verifying the changes');
    try {
      const observedValues = await readTargetPermissionValues(targetOrg, sentRows);
      sentRows.forEach((row) => {
        const result = resultsByRowId.get(row.id);
        if (result) {
          resultsByRowId.set(row.id, getVerifiedResult(row, result, observedValues.get(row.id)));
        }
      });
      verification = 'verified';
    } catch (ex) {
      logger.warn('[PERMISSION COMPARISON] unable to verify the applied changes', ex);
      verification = 'failed';
    }
  }

  if (sentRows.length) {
    await flagParentsAsModified(
      targetOrg,
      sentRows.filter(({ id }) => resultsByRowId.get(id)?.outcome === 'applied'),
    );
    await invalidateTargetDescribes(targetOrg);
  }

  return { results: resultsByRowId, rows, verification };
}

/** What the connected user can see in the target can have changed, which other tools would otherwise not notice */
async function invalidateTargetDescribes(targetOrg: SalesforceOrgUi) {
  try {
    await invalidateDescribeCache(targetOrg);
  } catch (ex) {
    logger.warn('[PERMISSION COMPARISON] unable to clear the cached describes of the target', ex);
  }
}

/** Touches the changed profiles and permission sets so SFDX source tracking picks up changes to their child records */
async function flagParentsAsModified(targetOrg: SalesforceOrgUi, appliedRows: PermissionDifference[]) {
  const profileIds = new Set<string>();
  const permissionSetIds = new Set<string>();
  appliedRows.forEach((row) => {
    if (row.category === 'system') {
      return;
    }
    if (row.parentType === 'PermissionSet') {
      permissionSetIds.add(row.targetParentId);
    } else if (row.targetProfileId) {
      profileIds.add(row.targetProfileId);
    }
  });
  if (!profileIds.size && !permissionSetIds.size) {
    return;
  }
  try {
    await updatePermissionSetRecords(targetOrg, {
      profileIds: Array.from(profileIds),
      permissionSetIds: Array.from(permissionSetIds),
    });
  } catch (ex) {
    logger.warn('[PERMISSION COMPARISON] Error flagging permission sets as updated', ex);
  }
}
