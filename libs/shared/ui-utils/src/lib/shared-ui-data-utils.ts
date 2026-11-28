import { logger } from '@jetstream/shared/client-logger';
import { describeSObject, genericRequest, query } from '@jetstream/shared/data';
import { REGEX, flattenRecords, getErrorMessage, groupByFlat, splitArrayToMaxSize } from '@jetstream/shared/utils';
import type {
  CompositeRequestBody,
  CompositeResponse,
  CopyAsDataType,
  DebugLevel,
  DebugLevelCategory,
  DebugLevelCategoryLevels,
  DebugLevelLogLevel,
  DescribeSObjectResult,
  DescribeSObjectResultWithExtendedField,
  Field,
  FieldWithExtendedType,
  FieldWrapper,
  Maybe,
  QueryFields,
  SalesforceOrgUi,
  TraceFlagLogType,
  TraceFlagRecord,
  UserTrace,
} from '@jetstream/types';
import copyToClipboard from 'copy-to-clipboard';
import { addHours } from 'date-fns/addHours';
import { addMinutes } from 'date-fns/addMinutes';
import { formatISO } from 'date-fns/formatISO';
import { unparse } from 'papaparse';
import { getTraceFlagForEntityQuery } from './shared-ui-query-utils';
import {
  isRelationshipField,
  polyfillFieldDefinition,
  sortQueryFields,
  transformTabularDataToExcelStr,
  transformTabularDataToHtml,
} from './shared-ui-utils';

export function getFieldKey(parentKey: string, field: Field) {
  return `${parentKey}${field.relationshipName}.`;
}

/**
 * Describe SObject with user-friendly type added in typeLabel property
 *
 * @param org
 * @param sobject
 */
export async function describeSObjectWithExtendedTypes(
  org: SalesforceOrgUi,
  sobject: string,
  isTooling = false,
): Promise<DescribeSObjectResultWithExtendedField> {
  const { data: describeResults } = await describeSObject(org, sobject, isTooling);
  return convertDescribeToDescribeSObjectWithExtendedTypes(describeResults);
}

export function convertDescribeToDescribeSObjectWithExtendedTypes(
  describeResults: DescribeSObjectResult,
): DescribeSObjectResultWithExtendedField {
  const isCustomMetadata = describeResults.name.endsWith('__mdt');
  const fields: FieldWithExtendedType[] = sortQueryFields(describeResults.fields).map((field: Field) => {
    const output = {
      ...field,
      typeLabel: polyfillFieldDefinition(field),
    };
    // Polyfill custom metadata relationship
    if (isCustomMetadata && field.extraTypeInfo === 'externallookup') {
      output.type = 'reference';
      output.referenceTo = ['EntityDefinition'];
      output.relationshipName = field.name.replace('__c', '__r');
    }
    return output;
  });
  return { ...describeResults, fields };
}

/**
 * Fetch fields and add to queryFields
 */
export async function fetchFields(
  org: SalesforceOrgUi,
  queryFields: QueryFields,
  parentKey: string,
  isTooling = false,
): Promise<QueryFields> {
  const describeResults = await describeSObjectWithExtendedTypes(org, queryFields.sobject, isTooling);
  return fetchFieldsProcessResults(describeResults, queryFields, parentKey);
}

export function fetchFieldsProcessResults(
  describeResults: DescribeSObjectResultWithExtendedField,
  queryFields: QueryFields,
  parentKey: string,
): QueryFields {
  const { sobject } = queryFields;

  const childRelationships = describeResults.childRelationships.filter((relationship) => !!relationship.relationshipName);
  const fields: Record<string, FieldWrapper> = groupByFlat(
    describeResults.fields.map((field: Field & { typeLabel: string }) => {
      const type = field.typeLabel;

      const filterText = `${field.name || ''}${field.label || ''}${type}${type.replace(REGEX.NOT_ALPHA, '')}`.toLowerCase();
      let relatedSobject: string | string[] | undefined = undefined;
      if (isRelationshipField(field) && field?.referenceTo?.length) {
        if (field.referenceTo.length === 1) {
          relatedSobject = field.referenceTo[0];
        } else {
          // if only two polymorphic fields exist and the second is user, reverse the order so that User is first as it is most commonly used
          if (field.referenceTo.length === 2 && field.referenceTo[1] === 'User') {
            relatedSobject = field.referenceTo.reverse();
          } else {
            relatedSobject = field.referenceTo;
          }
        }
      }

      return {
        name: field.name,
        label: field.label,
        type,
        sobject,
        relatedSobject,
        filterText,
        metadata: field,
        relationshipKey: isRelationshipField(field) ? getFieldKey(parentKey, field) : undefined,
      };
    }),
    'name',
  );

  return { ...queryFields, fields, visibleFields: new Set(Object.keys(fields)), childRelationships, metadata: describeResults };
}

/**
 * For the provided ids, fetch each record using the composite API
 * These are automatically split into sets of up to 25 records
 *
 * The referenceId is set to the recordId
 *
 * @param selectedOrg
 * @param metadataType
 * @param recordIds
 * @param fields
 * @param apiVersion
 */
export async function getToolingRecords<T>(
  selectedOrg: SalesforceOrgUi,
  metadataType: string,
  recordIds: string[],
  apiVersion: string,
  fields: string[] = ['Id', 'FullName', 'Metadata'],
): Promise<CompositeResponse<T>> {
  const compositeRequests = recordIds.map((id): CompositeRequestBody => ({
    method: 'GET',
    url: `/services/data/${apiVersion}/tooling/sobjects/${metadataType}/${id}?fields=${fields.join(',')}`,
    referenceId: id,
  }));
  return await makeToolingRequests<T>(selectedOrg, compositeRequests, apiVersion, false);
}

/**
 * Submit tooling requests using the composite API which allows 25 records to be processed at once
 * Requests are automatically split into sets of 25 records
 *
 * @param selectedOrg
 * @param compositeRequests
 * @param apiVersion
 * @param allOrNone
 */
export async function makeToolingRequests<T>(
  selectedOrg: SalesforceOrgUi,
  compositeRequests: CompositeRequestBody[],
  apiVersion: string,
  allOrNone = false,
): Promise<CompositeResponse<T>> {
  const compositeRequestSets = splitArrayToMaxSize(compositeRequests, 25);
  const results: CompositeResponse<T> = { compositeResponse: [] };
  for (const compositeRequest of compositeRequestSets) {
    const response = await genericRequest<CompositeResponse<T>>(selectedOrg, {
      isTooling: true,
      method: 'POST',
      url: `/services/data/${apiVersion}/tooling/composite`,
      body: { allOrNone, compositeRequest },
    });
    // A truncated/empty network response resolves without a body — fail with a clear, retryable
    // message instead of a TypeError on the concat below.
    if (!response?.compositeResponse) {
      throw new Error('Salesforce returned an invalid response, please try again.');
    }
    results.compositeResponse = results.compositeResponse.concat(response.compositeResponse);
  }
  return results;
}

/**
 * Create or extend trace flag
 * @param org
 * @param DebugLevelId
 * @param trace
 * @returns
 */
export async function createOrExtendDebugTrace(
  org: SalesforceOrgUi,
  numHours: number,
  DebugLevelId: string,
  trace?: UserTrace,
): Promise<{
  trace: UserTrace;
  expirationDate: Date;
}> {
  const newExpDate = addHours(new Date(), numHours);
  if (trace?.Id) {
    // update existing trace
    await genericRequest(org, {
      isTooling: true,
      method: 'PATCH',
      url: `/tooling/sobjects/TraceFlag/${trace.Id}`,
      body: {
        StartDate: null,
        ExpirationDate: formatISO(newExpDate),
        DebugLevelId,
      },
    });
  } else {
    // create new trace
    const results = await genericRequest<UserTrace>(org, {
      isTooling: true,
      method: 'POST',
      url: `/tooling/sobjects/TraceFlag`,
      body: {
        TracedEntityId: org.userId,
        LogType: 'DEVELOPER_LOG',
        StartDate: null,
        ExpirationDate: formatISO(newExpDate),
        DebugLevelId,
      },
    });
    return {
      trace: results,
      expirationDate: newExpDate,
    };
  }
  return {
    trace: { ...trace, ExpirationDate: formatISO(newExpDate) },
    expirationDate: newExpDate,
  };
}

/** Salesforce rejects trace flags that last longer than 24 hours */
export const MAX_TRACE_FLAG_DURATION_MINUTES = 24 * 60;

/** Levels offered for every DebugLevel category (INTERNAL is accepted by the API but intentionally not offered) */
export const DEBUG_LEVEL_LOG_LEVELS: DebugLevelLogLevel[] = ['NONE', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'FINE', 'FINER', 'FINEST'];

export const DEBUG_LEVEL_CATEGORIES: { category: DebugLevelCategory; label: string; shortLabel: string }[] = [
  { category: 'ApexCode', label: 'Apex Code', shortLabel: 'Apex' },
  { category: 'ApexProfiling', label: 'Apex Profiling', shortLabel: 'Profiling' },
  { category: 'Callout', label: 'Callout', shortLabel: 'Callout' },
  { category: 'Database', label: 'Database', shortLabel: 'DB' },
  { category: 'System', label: 'System', shortLabel: 'System' },
  { category: 'Validation', label: 'Validation', shortLabel: 'Validation' },
  { category: 'Visualforce', label: 'Visualforce', shortLabel: 'VF' },
  { category: 'Workflow', label: 'Workflow', shortLabel: 'Workflow' },
  { category: 'Wave', label: 'Wave', shortLabel: 'Wave' },
  { category: 'Nba', label: 'Next Best Action', shortLabel: 'NBA' },
  { category: 'DataAccess', label: 'Data Access', shortLabel: 'Data Access' },
];

/** Category levels used by `createDebugLevel()` when no levels are provided (DataAccess is left to the Salesforce default) */
const DEFAULT_DEBUG_LEVEL_CATEGORY_LEVELS: Partial<DebugLevelCategoryLevels> = {
  ApexCode: 'FINEST',
  ApexProfiling: 'FINEST',
  Callout: 'FINEST',
  Database: 'FINEST',
  Nba: 'FINEST',
  System: 'FINEST',
  Validation: 'FINEST',
  Visualforce: 'FINEST',
  Wave: 'FINEST',
  Workflow: 'FINEST',
};

export interface CreateDebugLevelOptions {
  developerName?: string;
  masterLabel?: string;
  /** Merged over the default (all FINEST) levels */
  levels?: Partial<DebugLevelCategoryLevels>;
}

export type DebugLevelUpdateFields = Partial<Pick<DebugLevel, 'DeveloperName' | 'MasterLabel'> & DebugLevelCategoryLevels>;

/**
 * Trace flags for anyone other than the current user must be USER_DEBUG, DEVELOPER_LOG is only meaningful for the
 * user that is running the Developer Console / Jetstream session.
 */
export function resolveTraceFlagLogType(
  org: SalesforceOrgUi,
  tracedEntityId: string,
  requestedLogType?: TraceFlagLogType,
): TraceFlagLogType {
  if (tracedEntityId !== org.userId) {
    return 'USER_DEBUG';
  }
  return requestedLogType ?? 'DEVELOPER_LOG';
}

export function clampTraceFlagDurationMinutes(durationMinutes: number) {
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
    return 1;
  }
  return Math.min(Math.round(durationMinutes), MAX_TRACE_FLAG_DURATION_MINUTES);
}

/** StartDate is always "now" so an expired flag is restarted and the 24h limit is measured from a known point */
export function getTraceFlagDates(durationMinutes: number, now = new Date()) {
  const startDate = now;
  const expirationDate = addMinutes(startDate, clampTraceFlagDurationMinutes(durationMinutes));
  return { startDate, expirationDate };
}

export function isUserTraceFlag(traceFlag: TraceFlagRecord) {
  return (
    (traceFlag.LogType === 'USER_DEBUG' || traceFlag.LogType === 'DEVELOPER_LOG') && (traceFlag.TracedEntity?.Type ?? 'User') === 'User'
  );
}

export interface UpsertTraceFlagOptions {
  tracedEntityId: string;
  /** Forced to USER_DEBUG when tracing anyone other than the current user */
  logType?: TraceFlagLogType;
  debugLevelId: string;
  durationMinutes: number;
  /** When omitted, an existing flag for the same entity + log type is looked up and updated to avoid Salesforce's overlap error */
  existingTraceFlagId?: string | null;
}

/**
 * Create or update a trace flag for any user.
 * Salesforce rejects a new trace flag that overlaps an existing one for the same entity + log type, so an existing flag
 * (active or expired) is always updated in place instead of inserting a duplicate.
 */
export async function upsertTraceFlag(
  org: SalesforceOrgUi,
  { tracedEntityId, logType: requestedLogType, debugLevelId, durationMinutes, existingTraceFlagId }: UpsertTraceFlagOptions,
): Promise<{ id: string; logType: TraceFlagLogType; startDate: Date; expirationDate: Date; created: boolean }> {
  const logType = resolveTraceFlagLogType(org, tracedEntityId, requestedLogType);
  const { startDate, expirationDate } = getTraceFlagDates(durationMinutes);

  let traceFlagId = existingTraceFlagId;
  if (!traceFlagId) {
    const { queryResults } = await query<{ Id: string }>(org, getTraceFlagForEntityQuery(tracedEntityId, logType), true);
    traceFlagId = queryResults.records[0]?.Id;
  }

  const body = {
    DebugLevelId: debugLevelId,
    StartDate: formatISO(startDate),
    ExpirationDate: formatISO(expirationDate),
  };

  if (traceFlagId) {
    await genericRequest(org, {
      isTooling: true,
      method: 'PATCH',
      url: `/tooling/sobjects/TraceFlag/${traceFlagId}`,
      body,
    });
    return { id: traceFlagId, logType, startDate, expirationDate, created: false };
  }

  const results = await genericRequest<{ id: string }>(org, {
    isTooling: true,
    method: 'POST',
    url: `/tooling/sobjects/TraceFlag`,
    body: { ...body, TracedEntityId: tracedEntityId, LogType: logType },
  });
  return { id: results.id, logType, startDate, expirationDate, created: true };
}

export async function deleteTraceFlag(org: SalesforceOrgUi, id: string): Promise<void> {
  await genericRequest(org, {
    isTooling: true,
    method: 'DELETE',
    url: `/tooling/sobjects/TraceFlag/${id}`,
  });
}

/**
 * Create debug level, then fetch and return
 * With no options, creates the legacy `USER_DEBUG_FINEST` level used by the single-user trace flag flow
 * @param org
 * @returns
 */
export async function createDebugLevel(
  org: SalesforceOrgUi,
  { developerName = 'USER_DEBUG_FINEST', masterLabel = 'FINEST', levels }: CreateDebugLevelOptions = {},
): Promise<DebugLevel> {
  const results = await genericRequest<{ id: string }>(org, {
    isTooling: true,
    method: 'POST',
    url: `/tooling/sobjects/DebugLevel`,
    body: {
      DeveloperName: developerName,
      Language: 'en_US',
      MasterLabel: masterLabel,
      ...DEFAULT_DEBUG_LEVEL_CATEGORY_LEVELS,
      ...levels,
    },
  });

  const fetchResults = await genericRequest(org, {
    isTooling: false,
    method: 'GET',
    url: `/tooling/sobjects/DebugLevel/${results.id}`,
  });
  return fetchResults;
}

export async function updateDebugLevel(org: SalesforceOrgUi, id: string, fields: DebugLevelUpdateFields): Promise<void> {
  await genericRequest(org, {
    isTooling: true,
    method: 'PATCH',
    url: `/tooling/sobjects/DebugLevel/${id}`,
    body: fields,
  });
}

/** Salesforce also deletes every trace flag that references the debug level */
export async function deleteDebugLevel(org: SalesforceOrgUi, id: string): Promise<void> {
  await genericRequest(org, {
    isTooling: true,
    method: 'DELETE',
    url: `/tooling/sobjects/DebugLevel/${id}`,
  });
}

/**
 * Get log raw content
 * @param org
 * @param id
 * @returns
 */
export async function fetchActiveLog(org: SalesforceOrgUi, id: string): Promise<string> {
  const fetchResults = await genericRequest<string>(org, {
    isTooling: false,
    method: 'GET',
    url: `/sobjects/ApexLog/${id}/Body`,
    options: { responseType: 'text' },
  });
  return fetchResults;
}

/**
 * Copy records to clipboard in various formats
 * Copy the content in both plain text and HTML to be compatible with pasting to excel
 * along with other applications at the same time
 *
 * Resolves to whether the copy landed. Never throws — most callers fire-and-forget — but a caller
 * that reports "Copied" to the user must check the result: the clipboard write fails when clipboard
 * access is unavailable or the user gesture expired during an async read before the copy.
 */
export async function copyRecordsToClipboard(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  recordsToCopy: any,
  copyFormat: CopyAsDataType = 'excel',
  fields?: Maybe<string[]>,
  includeHeader = true,
): Promise<boolean> {
  try {
    let copied = false;
    if (copyFormat === 'excel') {
      recordsToCopy = fields ? flattenRecords(recordsToCopy, fields) : recordsToCopy;
      const plainText = transformTabularDataToExcelStr(recordsToCopy, fields, includeHeader);
      const excelString = transformTabularDataToHtml(recordsToCopy, fields, includeHeader);
      copied = await copyToClipboard(excelString, {
        format: 'text/html',
        onCopy: (clipboardData) => {
          // execCommand fallback, used when the Clipboard API is blocked (e.g. the Canvas app's cross-origin
          // iframe): the library only sets `format`, so without this the copy would have no text/plain and
          // pasting into a text field or back into the grid would get nothing.
          if ('setData' in clipboardData) {
            clipboardData.setData('text/plain', plainText);
            return;
          }
          return new ClipboardItem({
            'text/html': new Blob([excelString], { type: 'text/html' }),
            'text/plain': new Blob([plainText], { type: 'text/plain' }),
          });
        },
      });
    } else if (copyFormat === 'csv') {
      recordsToCopy = fields ? flattenRecords(recordsToCopy, fields) : recordsToCopy;
      const csvString = unparse(recordsToCopy, { header: includeHeader });
      copied = await copyToClipboard(csvString, {
        format: 'text/plain',
      });
    } else if (copyFormat === 'json') {
      const jsonString = JSON.stringify(recordsToCopy, null, 2);
      copied = await copyToClipboard(jsonString, {
        format: 'text/plain',
      });
    }
    logger.info('[Clipboard][Copied]', { recordsToCopy });
    return copied;
  } catch (ex) {
    logger.error('Copy to clipboard failed', getErrorMessage(ex));
    return false;
  }
}

/**
 * Wrapper for localStorage.setItem with error handling
 */
export function setItemInLocalStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch (ex) {
    logger.error(`Error setting ${key} in localStorage`, ex);
  }
}

export function setItemInSessionStorage(key: string, value: string) {
  try {
    sessionStorage.setItem(key, value);
  } catch (ex) {
    logger.error(`Error setting ${key} in sessionStorage`, ex);
  }
}
