/* eslint-disable @typescript-eslint/no-explicit-any */
import { DATE_FORMATS, SFDC_DEFAULT_API_VERSION } from '@jetstream/shared/constants';
import {
  ApplicationState,
  BulkJob,
  BulkJobBatchInfo,
  BulkJobBatchInfoUntyped,
  BulkJobUntyped,
  Environment,
  FieldSetType,
  HttpMethod,
  InsertUpdateUpsertDelete,
  ListItem,
  ListItemGroup,
  Maybe,
  QueryColumnMetadata,
  QueryFieldWithPolymorphic,
  QueryResultsColumn,
  SalesforceOrgUi,
  SalesforceRecord,
  SoapNil,
  Stage,
  FieldType as jetstreamFieldType,
} from '@jetstream/types';
import { MAX_SHEET_NAME_LENGTH, sanitizeSheetName } from '@jetstreamapp/simple-excel';
import { ComposeFieldTypeof, FieldType, getField, getFlattenedFields, isFieldSubquery } from '@jetstreamapp/soql-parser-js';
import { format as formatDate } from 'date-fns/format';
import { formatISO } from 'date-fns/formatISO';
import { fromUnixTime } from 'date-fns/fromUnixTime';
import { isMatch } from 'date-fns/isMatch';
import { parse as parseDate } from 'date-fns/parse';
import { parseISO } from 'date-fns/parseISO';
import { startOfDay } from 'date-fns/startOfDay';
import lodashGet from 'lodash/get';
import isBoolean from 'lodash/isBoolean';
import isNil from 'lodash/isNil';
import isNumber from 'lodash/isNumber';
import isObject from 'lodash/isObject';
import isString from 'lodash/isString';
import orderBy from 'lodash/orderBy';
import { REGEX } from './regex';
import { getSubqueryPathDepth, getSubqueryRelationshipName, isDirectChildSubqueryPath } from './subquery-path-utils';

// eslint-disable-next-line @typescript-eslint/no-empty-function
export function NOOP() {}

export function getDefaultAppState(initial?: Maybe<Partial<ApplicationState>>): ApplicationState {
  return {
    serverUrl: 'https://getjetstream.app',
    environment: 'production',
    stage: 'production',
    defaultApiVersion: `v${SFDC_DEFAULT_API_VERSION}`,
    google_appId: 'unset',
    google_apiKey: 'unset',
    google_clientId: 'unset',
    ...initial,
  };
}

/**
 * Environment name attached to error reports. Staging runs with `environment: 'production'`, so the
 * stage is what tells a staging report from a production one. Local development leaves the stage at
 * its `production` default, so `environment` still wins there.
 */
export function getErrorTrackerEnvironment({ environment, stage }: Pick<ApplicationState, 'environment' | 'stage'>): Environment | Stage {
  return environment === 'production' ? stage : environment;
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  try {
    // JSON.stringify returns undefined for undefined/functions/symbols, so fall back to String()
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * An expired or evicted Salesforce query cursor. Depending on which API returned it, Salesforce
 * surfaces this as the message form ("invalid query locator") or the error-code form
 * (INVALID_QUERY_LOCATOR), so both must be matched.
 */
export const INVALID_QUERY_LOCATOR_REGEX = /invalid[ _]query[ _]locator/i;

/**
 * The query must be re-run — retrying with the same locator can never succeed and there is nothing
 * to fix client-side.
 */
export function isInvalidQueryLocatorError(error: unknown): boolean {
  return INVALID_QUERY_LOCATOR_REGEX.test(getErrorMessage(error));
}

export function getErrorStack(error: unknown) {
  if (error instanceof Error) {
    return error.stack;
  }
  return null;
}

export function getErrorMessageAndStackObj(error: unknown) {
  if (error instanceof Error) {
    return { message: error.message, stack: error.stack };
  }
  return {};
}

export function dateFromTimestamp(timestamp: number): Date {
  return fromUnixTime(timestamp);
}

export async function alwaysResolve<T = any>(promise: Promise<T>, valueIfError: T): Promise<T> {
  try {
    return await promise;
  } catch {
    return valueIfError;
  }
}

export class Stack<T = any> {
  items: T[];

  constructor(items: T[] = []) {
    this.items = items;
  }

  push(item: T) {
    if (item) {
      this.items.push(item);
    }
  }

  pop() {
    return this.items.pop();
  }

  peek() {
    return this.items.length ? this.items[this.items.length - 1] : null;
  }
}

/**
 * For a list of objects, return a predicate function to search across multiple fields
 * If the search term is multiple words, then each word will be matched individually and all must match to return a value
 * This is a basic form of fuzzy searching, but does not account for typos
 *
 * @param props Array of keys from item
 * @param value search term
 * @returns a predecate function that can be used in filter function
 */
export function multiWordObjectFilter<T>(
  props: Array<keyof T>,
  value: string,
  optionalExtraCondition?: (item: T) => boolean,
): (value: T, index?: number, array?: T[]) => boolean {
  value = value || '';
  let search: string[];
  // If value is surrounded in quotes, treat as literal value
  if (value.startsWith('"') && value.endsWith('"')) {
    search = [value.toLocaleLowerCase().replace(REGEX.START_OR_END_QUOTE, '')];
  } else {
    search = value.toLocaleLowerCase().split(' ');
  }

  const hasValue = search.length > 0;
  return (item: T) => {
    if (!hasValue || !item) {
      return true;
    }
    const normalizedValue = props
      .map((prop) => (item[prop] ?? '').toString())
      .join()
      .toLocaleLowerCase();
    return search.every((word) => normalizedValue.includes(word)) || optionalExtraCondition?.(item) || false;
  };
}

export function multiWordStringFilter(value: string): (value: string, index: number, array: string[]) => boolean {
  const search = (value || '').toLocaleLowerCase().split(' ');
  const hasValue = search.length > 0;
  return (item: string) => {
    if (!hasValue || !item) {
      return true;
    }
    return search.every((word) => (item || '').toLocaleLowerCase().includes(word));
  };
}

/**
 * Order objects by the value of a field or multiple fields
 * Strings are sorted in a case-insensitive manner
 */
export function orderObjectsBy<T>(items: T[], fields: keyof T | Array<keyof T>, order: 'asc' | 'desc' | ('asc' | 'desc')[] = 'asc'): T[] {
  fields = Array.isArray(fields) ? fields : [fields];
  order = Array.isArray(order) ? order : [order];
  const orderByItereeFn = fields.map((field) => (item: T) => (isString(item[field]) ? (item[field] as any).toLowerCase() : item[field]));
  return orderBy(items, orderByItereeFn, order);
}

/**
 * Case-insensitive string sort in ascending or descending order
 */
export function orderValues<T extends number | string | boolean>(items: T[], order: 'asc' | 'desc' = 'asc'): T[] {
  const orderByItereeFn = (value: any) => (isString(value) ? value.toLowerCase() : value);
  return orderBy(items, [orderByItereeFn], [order]);
}

/**
 * Group objects by a field and return a map of key to array of objects
 * If there are multiple objects with the same key, the last item in list will win.
 */
export function groupByFlat<T>(items: T[], prop: keyof T, startingObj: Record<string, T> = {}): Record<string, T> {
  return items.reduce((output: Record<string, T>, item) => {
    output[item[prop] as any] = item;
    return output;
  }, startingObj);
}

export function getMapFromObj<T>(items: T[], prop: keyof T): Map<string, T> {
  return items.reduce((output: Map<string, T>, item) => {
    output.set(item[prop] as any, item);
    return output;
  }, new Map());
}

export function populateFromMapOf<T>(mapOf: Record<string, T>, items: string[]): T[] {
  return items.map((item) => mapOf[item]).filter((item) => !!item);
}

export function flattenRecords(records: SalesforceRecord[], fields: string[]): Record<string, string>[] {
  return records.map((record) => flattenRecord(record, fields));
}

export function flattenRecord(record: SalesforceRecord, fields: string[], flattObjects = true): Record<string, string> {
  return fields.reduce<Record<string, string>>((obj, field) => {
    const value = lodashGet(record, field);
    if (isObject(value) && flattObjects) {
      // Subquery records have nested "records" values
      if (Array.isArray((value as Record<string, any>)['records'])) {
        obj[field] = JSON.stringify((value as Record<string, any>)['records']).replace(REGEX.LEADING_TRAILING_QUOTES, '');
      } else {
        obj[field] = JSON.stringify(value).replace(REGEX.LEADING_TRAILING_QUOTES, '');
      }
    } else {
      obj[field] = value;
    }
    return obj;
  }, {});
}

export type ConcurrencyLimiter = <T>(task: () => Promise<T>) => Promise<T>;

/**
 * Creates a function that runs at most `maxConcurrent` tasks at a time and queues the rest.
 *
 * Limiting each group of work on its own does not limit the total - a caller that fans out several groups at once
 * should share a single limiter across all of them, otherwise the individual limits multiply.
 */
export function createConcurrencyLimiter(maxConcurrent: number): ConcurrencyLimiter {
  const limit = Math.max(1, maxConcurrent);
  const waitingForSlot: (() => void)[] = [];
  let runningCount = 0;

  return async function limitConcurrency<T>(task: () => Promise<T>): Promise<T> {
    if (runningCount >= limit) {
      await new Promise<void>((resolve) => waitingForSlot.push(resolve));
    }
    runningCount++;
    try {
      return await task();
    } finally {
      runningCount--;
      waitingForSlot.shift()?.();
    }
  };
}

/**
 * Append every item to `target` without spreading. `target.push(...items)` passes each item as a call
 * argument, so it overflows the call stack once `items` reaches the engine's argument limit (~125k in
 * V8). Whether a given call site is safe depends on runtime data volume, so prefer this for any input
 * that is not strictly bounded.
 */
export function pushAll<T>(target: T[], items: readonly T[]): T[] {
  for (const item of items) {
    target.push(item);
  }
  return target;
}

export function splitArrayToMaxSize<T = unknown>(items: T[], maxSize: number): T[][] {
  if (!maxSize || maxSize < 1) {
    throw new Error('maxSize must be greater than 0');
  }
  if (!items || items.length === 0) {
    return [[]];
  }
  const output: T[][] = [];
  let currSet: T[] = [];
  items.forEach((item) => {
    if (currSet.length < maxSize) {
      currSet.push(item);
    } else {
      output.push(currSet);
      currSet = [item];
    }
  });
  if (currSet.length > 0) {
    output.push(currSet);
  }
  return output;
}

export function toBoolean(value: Maybe<unknown>, defaultValue = false) {
  if (isBoolean(value)) {
    return value;
  }
  if (isString(value)) {
    return value.toLowerCase().startsWith('t');
  }
  return defaultValue;
}

export function toNumber(value: Maybe<unknown>) {
  if (isString(value)) {
    const val = Number.parseInt(value);
    if (Number.isFinite(val)) {
      return val;
    }
  }
  return value;
}

export function truncate(value: string, maxLength: number, trailingChar = '...'): string {
  if (!value || value.length <= maxLength) {
    return value;
  }
  return `${value.substring(0, maxLength)}${trailingChar}`;
}

export function truncateMiddle(value: string, maxLength: number, ellipsis = '...'): string {
  maxLength = Math.max(ellipsis.length + 2, maxLength);
  if (!value || value.length <= maxLength) {
    return value;
  }

  const keep = maxLength - ellipsis.length;
  const start = Math.ceil(keep / 2);
  const end = Math.floor(keep / 2);

  return value.slice(0, start) + ellipsis + value.slice(value.length - end);
}

export function pluralizeIfMultiple(value: string, items: any[], plural = 's'): string {
  if (!items || items.length !== 1) {
    return `${value}${plural}`;
  }
  return value;
}

export function pluralizeFromNumber(value: string, num = 0, plural = 's'): string {
  if (num !== 1) {
    return `${value}${plural}`;
  }
  return value;
}

export function getIdAndObjFromRecordUrl(url: string): [string, string] {
  const [id, sobject] = url?.split('/').reverse() || [];
  return [id, sobject];
}

export function getSObjectFromRecordUrl(url: string): string {
  const [_, sobject] = getIdAndObjFromRecordUrl(url);
  return sobject;
}

export function getIdFromRecordUrl(url: string): string {
  const [id] = getIdAndObjFromRecordUrl(url);
  return id;
}

/**
 * Convert empty strings to null
 * Optionally trim all strings as well
 */
export function nullifyEmptyStrings<T extends Record<string, unknown>>(value: T, trimStrings = true): T {
  if (!value) {
    return value;
  }
  return Object.keys(value).reduce<Record<string, unknown>>((obj, key) => {
    obj[key] = value[key];
    if (trimStrings && isString(obj[key])) {
      obj[key] = (obj[key] as string).trim();
    }
    if (obj[key] === '') {
      obj[key] = null;
    }
    // Handle arrays before checking isObject since arrays are also objects
    if (Array.isArray(obj[key])) {
      obj[key] = (obj[key] as unknown[]).map((item) => {
        if (trimStrings && isString(item)) {
          item = (item as string).trim();
        }
        if (item === '') {
          return null;
        }
        if (isObject(item)) {
          return nullifyEmptyStrings(item as Record<string, unknown>, trimStrings);
        }
        return item;
      }) as unknown;
    } else if (isObject(obj[key])) {
      obj[key] = nullifyEmptyStrings(obj[key] as Record<string, unknown>, trimStrings) as unknown;
    }
    return obj;
  }, {}) as T;
}

export function queryResultColumnToTypeLabel(column: QueryResultsColumn, fallback = 'Unknown'): string {
  if (!column) {
    return fallback;
  }
  if (column.textType) {
    return 'Text';
  }
  if (column.booleanType) {
    return 'Checkbox';
  } else if (column.numberType) {
    return 'Number';
  } else if (Array.isArray(column.childColumnPaths)) {
    return 'Child Records';
  }
  return column.apexType || fallback;
}

function getTypeOfField(polymorphicItems: { field: string; sobject: string; fields: string[] }): FieldType {
  const { field, sobject, fields } = polymorphicItems;
  if (!fields.includes('Id')) {
    // force Id onto query because it will be used in the ELSE section
    fields.unshift('Id');
  }

  const output: ComposeFieldTypeof = {
    field,
    conditions: [
      {
        type: 'WHEN',
        objectType: sobject,
        fieldList: fields,
      },
      {
        type: 'ELSE',
        fieldList: ['Id'],
      },
    ],
  };
  return getField(output);
}

export function getRecordIdFromAttributes(record: any) {
  if (!record?.attributes?.url) {
    return '';
  }
  return record.attributes.url.substring(record.attributes.url.lastIndexOf('/') + 1);
}

export function getSObjectNameFromAttributes(record: any) {
  if (!record?.attributes?.type && !record?.attributes?.url) {
    return '';
  }
  const urlWithoutId = record.attributes.type || record.attributes.url.substring(0, record.attributes.url.lastIndexOf('/'));
  return urlWithoutId.substring(urlWithoutId.lastIndexOf('/') + 1);
}

/** `selectedFieldSetsState` is keyed by subquery relationship path, the root object has no path */
export const ROOT_FIELD_SETS_KEY = '';

const FIELD_SET_TYPES: FieldSetType[] = ['STANDARD', 'CUSTOM', 'ALL'];

export function isFieldSetType(value: unknown): value is FieldSetType {
  return typeof value === 'string' && FIELD_SET_TYPES.includes(value.toUpperCase() as FieldSetType);
}

/** The set of a `FIELDS(STANDARD | CUSTOM | ALL)` selection, which parses as a function but is not applied to a field */
export function getFieldSetType(field: FieldType): FieldSetType | null {
  if (field.type !== 'FieldFunctionExpression' || field.functionName?.toUpperCase() !== 'FIELDS' || !isFieldSetType(field.parameters[0])) {
    return null;
  }
  return field.parameters[0].toUpperCase() as FieldSetType;
}

export function isFieldSetFunction(field: FieldType): boolean {
  return getFieldSetType(field) !== null;
}

/**
 * Salesforce allows a single `FIELDS()` per query (a second one fails with `Invalid field: 'STANDARD'`), so
 * combining two different sets always means `FIELDS(ALL)`.
 */
export function mergeFieldSets(current: Maybe<FieldSetType>, next: FieldSetType): FieldSetType {
  return !current || current === next ? next : 'ALL';
}

export function convertFieldSetToQueryFields(fieldSet: Maybe<FieldSetType>): FieldType[] {
  return fieldSet ? [getField({ functionName: 'FIELDS', parameters: [fieldSet] })] : [];
}

/**
 * Salesforce rejects a query that selects a field twice, so a field of the queried object that a selected
 * `FIELDS()` set already returns must not also be listed. Fields reached through a relationship are never covered.
 * Without metadata only `FIELDS(ALL)` is known to cover the field.
 */
export function isFieldCoveredByFieldSet({ field, metadata }: QueryFieldWithPolymorphic, fieldSet: Maybe<FieldSetType>): boolean {
  if (!fieldSet || field.includes('.')) {
    return false;
  }
  if (fieldSet === 'ALL') {
    return true;
  }
  if (!metadata) {
    return false;
  }
  return fieldSet === (metadata.custom ? 'CUSTOM' : 'STANDARD');
}

/** One use of a field in the SELECT list, without a function the field itself is selected */
export interface SelectedFieldFunction {
  fn: string | null;
  alias: string | null;
}

/**
 * The SELECT list for one object: its `FIELDS()` set followed by the selected fields the set does not already cover.
 * A field with an aliased function (e.x. `toLabel(StageName) StageLabel`) returns a separate column, so it is kept.
 * Shared by the root object and every subquery so the duplicate-field rule has a single owner.
 */
export function buildSelectedQueryFields(
  fieldSet: Maybe<FieldSetType>,
  selectedFields: QueryFieldWithPolymorphic[],
  fieldFunctions: Record<string, SelectedFieldFunction[]> = {},
): FieldType[] {
  const uncoveredFieldFunctions = { ...fieldFunctions };
  const uncoveredFields = selectedFields.filter((selectedField) => {
    if (!isFieldCoveredByFieldSet(selectedField, fieldSet)) {
      return true;
    }
    const aliasedFunctions = (fieldFunctions[selectedField.field] || []).filter(({ fn, alias }) => !!fn && !!alias);
    uncoveredFieldFunctions[selectedField.field] = aliasedFunctions;
    return aliasedFunctions.length > 0;
  });
  return convertFieldSetToQueryFields(fieldSet).concat(convertFieldWithPolymorphicToQueryFields(uncoveredFields, uncoveredFieldFunctions));
}

function getColumnPathRelativeTo(columnFullPath: string, parentColumnPath: string) {
  return parentColumnPath ? columnFullPath.slice(parentColumnPath.length + 1) : columnFullPath;
}

/**
 * The result columns the explicitly listed fields of one object already account for, lower cased.
 * e.x. `toLabel(StageName) StageLabel` is the `StageLabel` column and `convertCurrency(Amount)` is the `Amount` column.
 */
export function getListedColumnNames(fields: FieldType[]): Set<string> {
  const listedFields = fields.filter((field) => !isFieldSetFunction(field));
  return new Set(getFlattenedFields({ fields: listedFields }).map((columnName) => columnName.toLowerCase()));
}

/**
 * Replaces `FIELDS()` with the columns Salesforce returned for it, on the root object and in every subquery, so
 * that anything building columns from the query lines up with the records. Subqueries are kept and expanded too.
 * Every other field is kept exactly as written (functions, aliases, TYPEOF), since the result may be composed
 * back into SOQL. With no columns to expand into, `FIELDS()` is left in place for the same reason.
 * Returns new field arrays, the input is never modified.
 */
export function expandFieldSetsFromColumns(
  fields: Maybe<FieldType[]>,
  columns: Maybe<QueryResultsColumn[]>,
  parentColumnPath = '',
): FieldType[] {
  const queryFields = fields || [];
  const columnPaths = (columns || []).map((column) => ({
    column,
    relativePath: getColumnPathRelativeTo(column.columnFullPath, parentColumnPath),
  }));
  const columnsByRelativePath = new Map(columnPaths.map(({ column, relativePath }) => [relativePath.toLowerCase(), column]));

  const expandSubquery = (field: FieldType): FieldType => {
    if (!isFieldSubquery(field)) {
      return field;
    }
    const subqueryColumn = columnsByRelativePath.get(field.subquery.relationshipName.toLowerCase());
    return {
      ...field,
      subquery: {
        ...field.subquery,
        fields: expandFieldSetsFromColumns(field.subquery.fields, subqueryColumn?.childColumnPaths, subqueryColumn?.columnFullPath),
      },
    };
  };

  if (!columnPaths.length || !queryFields.some(isFieldSetFunction)) {
    return queryFields.map(expandSubquery);
  }

  // FIELDS() only returns fields of the object itself, so a related field (`Owner.Name`) was listed explicitly.
  // A field Salesforce returns for both, e.x. `convertCurrency(Amount)`, stays with the explicit entry.
  const listedColumnNames = getListedColumnNames(queryFields);
  const fieldSetFields = columnPaths
    .filter(({ relativePath }) => !relativePath.includes('.') && !listedColumnNames.has(relativePath.toLowerCase()))
    .map(({ relativePath }) => getField(relativePath));

  return queryFields.flatMap((field) => (isFieldSetFunction(field) ? fieldSetFields : [expandSubquery(field)]));
}

export function convertFieldWithPolymorphicToQueryFields(
  inputFields: QueryFieldWithPolymorphic[],
  fieldFunctions: Record<string, SelectedFieldFunction[]> = {},
): FieldType[] {
  let polymorphicItems: { field: string; sobject: string; fields: string[] } = {
    field: '',
    sobject: '',
    fields: [],
  };
  const outputFields = inputFields.reduce((output: FieldType[], field) => {
    if (field.polymorphicObj) {
      const polymorphicField = field.field.substring(0, field.field.lastIndexOf('.'));
      const sobjectField = field.field.substring(field.field.lastIndexOf('.') + 1);
      // polymorphic fields will all be sorted, so if we see a new one we can assume it is a new set of conditions
      if (polymorphicItems.field !== polymorphicField) {
        // Compose prior polymorphic fields and reset
        if (polymorphicItems.field && polymorphicItems.fields.length > 0) {
          // build polymorphic query from prior fields
          output.push(getTypeOfField(polymorphicItems));
        }
        polymorphicItems = {
          field: polymorphicField,
          sobject: field.polymorphicObj,
          fields: [sobjectField],
        };
      } else {
        polymorphicItems.fields.push(sobjectField);
      }
    } else if (polymorphicItems.field && field.field.startsWith(`${polymorphicItems.field}.`)) {
      // field is a relationship through a polymorphic field, but is not itself polymorphic
      // we need to strip off the prefix and add to the list of fields
      polymorphicItems.fields.push(field.field.replace(`${polymorphicItems.field}.`, ''));
    } else {
      // Compose prior polymorphic fields
      if (polymorphicItems.field && polymorphicItems.fields.length > 0) {
        output.push(getTypeOfField(polymorphicItems));
        polymorphicItems = { field: '', sobject: '', fields: [] };
      }
      const functions = fieldFunctions[field.field];
      if (functions?.length) {
        functions.forEach(({ fn, alias }) =>
          output.push(fn ? getField({ functionName: fn, alias: alias || undefined, parameters: [field.field] }) : getField(field.field)),
        );
      } else {
        // return regular non-TYPEOF fields
        output.push(getField(field.field));
      }
    }
    return output;
  }, []);

  // Compose remaining polymorphic fields
  if (polymorphicItems.field && polymorphicItems.fields.length > 0) {
    outputFields.push(getTypeOfField(polymorphicItems));
    polymorphicItems = { field: '', sobject: '', fields: [] };
  }

  return outputFields;
}

export function ensureBoolean(value: Maybe<string | boolean>): boolean {
  if (isBoolean(value)) {
    return value;
  } else if (isString(value)) {
    return value.toLowerCase().startsWith('t');
  }
  return false;
}

export function ensureArray<T>(value: T[]): T[];
export function ensureArray<T>(value: T | T[]): T[];
export function ensureArray<T = unknown>(value: T): T[] {
  if (isNil(value)) {
    return [] as any;
  }
  return (Array.isArray(value) ? value : [value]) as T[];
}

export function ensureStringValue(value: Maybe<string>, allowedValues: string[], fallback?: string): string | undefined {
  if (isNil(value)) {
    return fallback;
  }
  return allowedValues.find((v) => value.toLowerCase() === v.toLowerCase()) || fallback;
}

export function ensureError(value: unknown): Error {
  if (value instanceof Error) {
    return value;
  } else if (isString(value)) {
    return new Error(value);
  }
  return new Error('Unknown error');
}

/**
 * Returns a promise that is delayed by {milliseconds}
 * @param milliseconds
 */
export async function delay(milliseconds: number) {
  // return await for better async stack trace support in case of errors.
  return await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function isValidDate(date: Date) {
  return date instanceof Date && !isNaN(date.getTime());
}

export function bulkApiEnsureTyped(job: BulkJobBatchInfo | BulkJobBatchInfoUntyped): BulkJobBatchInfo;
export function bulkApiEnsureTyped(job: BulkJob | BulkJobUntyped): BulkJob;
export function bulkApiEnsureTyped(job: any | any): BulkJob | BulkJobBatchInfo {
  try {
    if (!isObject(job)) {
      return job as BulkJob | BulkJobBatchInfo;
    }
    const numberTypes = [
      'apexProcessingTime',
      'apiActiveProcessingTime',
      'apiVersion',
      'numberBatchesCompleted',
      'numberBatchesFailed',
      'numberBatchesInProgress',
      'numberBatchesQueued',
      'numberBatchesTotal',
      'numberRecordsFailed',
      'numberRecordsProcessed',
      'numberRetries',
      'totalProcessingTime',
    ];
    const jobRecord = job as Record<string, any>;
    if (jobRecord['$']) {
      jobRecord['$'] = undefined;
    }
    if (jobRecord['@xmlns']) {
      jobRecord['@xmlns'] = undefined;
    }

    numberTypes.forEach((prop) => {
      if (prop in jobRecord && typeof jobRecord[prop] === 'string') {
        jobRecord[prop] = Number(jobRecord[prop]);
      }
    });
    return job as BulkJob | BulkJobBatchInfo;
  } catch {
    return job as BulkJob | BulkJobBatchInfo;
  }
}

export function getHttpMethod(type: InsertUpdateUpsertDelete): HttpMethod {
  switch (type) {
    case 'UPDATE':
    case 'UPSERT':
      return 'PATCH';
    case 'DELETE':
    case 'HARD_DELETE':
      return 'DELETE';
    default:
      return 'POST';
  }
}

export function getValueOrSoapNull(value?: string | number | boolean | SoapNil, unSanitize = true): string | number | boolean | null {
  if (isString(value)) {
    return unSanitize ? unSanitizeXml(value) : value;
  }
  if (isNumber(value) || isBoolean(value)) {
    return value;
  }
  return null;
}

// https://stackoverflow.com/questions/7616461/generate-a-hash-from-string-in-javascript
export function hashString(value = ''): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = (Math.imul(31, hash) + value.charCodeAt(i)) | 0;
  }
  return hash;
}

export function sanitizeForXml(value: string) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function unSanitizeXml(value: string) {
  return (
    String(value)
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, `'`)
      // Ensure this is last so it does not interfere with other cases
      .replace(/&amp;/g, '&')
  );
}

/**
 * Given a value from a record, ensure it is in a proper format for a data load.
 * Handles boolean, data, datetime
 * @param value
 * @param options
 *
 * VALID DATE FORMATS: DATE_FORMATS.MM_DD_YYYY, DATE_FORMATS.DD_MM_YYYY, DATE_FORMATS.YYYY_MM_DD
 */
export function transformRecordForDataLoad(value: any, fieldType: jetstreamFieldType, dateFormat?: string) {
  dateFormat = dateFormat || DATE_FORMATS.MM_DD_YYYY;

  if (isNil(value) || (isString(value) && !value)) {
    return null;
  } else if (fieldType === 'boolean') {
    if (isString(value) || isNumber(value)) {
      // any string that starts with "t" or number that starts with "1" is set to true
      // all other values to false (case-insensitive)
      return REGEX.BOOLEAN_STR_TRUE.test(`${value}`);
    }
  } else if (fieldType === 'date') {
    return transformDate(value, dateFormat);
  } else if (fieldType === 'datetime') {
    return transformDateTime(value, dateFormat);
  } else if (fieldType === 'time') {
    return transformTime(value);
  }
  return value;
}

const DATE_ERR_MESSAGE =
  'There was an error reading one or more date fields in your file. Ensure date fields are properly formatted with a four character year.';

const TIME_ERR_MESSAGE =
  'There was an error reading one or more time fields in your file. Ensure time fields are properly formatted using or 00:00:00Z or 00:00:00.000Z.';

/** Matches the UTC offset at the end of a time, e.g. `10:00:00Z`, `10:00 UTC`, `10:00:00+05:00` */
const TRAILING_UTC_OFFSET = /(?:Z|UTC|GMT|[+-]\d{2}(?::?\d{2})?)$/i;
const DATETIME_TIME_FORMATS = ['h:mm a', 'h:mm:ss a', 'h:mma', 'h:mm:ssa', 'HH:mm', 'HH:mm:ss'];

/** Values such as "N/A", "-" or "0" stand in for a blank. Anything with another digit is meant to be a date and must never be silently dropped. */
function isBlankDatePlaceholder(value: string) {
  return !/[1-9]/.test(value);
}

function transformDate(value: any, dateFormat: string): Maybe<string> {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    if (!isNaN(value.getTime())) {
      try {
        return formatISO(value, { representation: 'date' });
      } catch {
        throw new Error(`${DATE_ERR_MESSAGE} - ${value}`);
      }
    } else {
      // date is invalid
      return null;
    }
  } else if (isString(value)) {
    if (REGEX.ISO_DATE.test(value)) {
      try {
        return formatISO(parseISO(value), { representation: 'date' });
      } catch {
        throw new Error(`${DATE_ERR_MESSAGE} - ${value}`);
      }
    }
    if (isBlankDatePlaceholder(value)) {
      return null;
    }
    let date: Maybe<string>;
    try {
      date = buildDateFromString(value.trim(), dateFormat, 'date');
    } catch {
      throw new Error(`${DATE_ERR_MESSAGE} - ${value}`);
    }
    if (!date) {
      throw new Error(`${DATE_ERR_MESSAGE} - ${value}`);
    }
    return date;
  } else if (isNumber(value)) {
    throw new Error(`${DATE_ERR_MESSAGE} - ${value}`);
  }
  return null;
}

function transformDateTime(value: string | number | null | Date, dateFormat: string): Maybe<string> {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    if (!isNaN(value.getTime())) {
      try {
        return formatISO(value, { representation: 'complete' });
      } catch {
        throw new Error(`${DATE_ERR_MESSAGE} - ${value}`);
      }
    } else {
      // date is invalid
      throw new Error(`${DATE_ERR_MESSAGE} - ${value}`);
    }
  } else if (isString(value)) {
    if (isBlankDatePlaceholder(value)) {
      return null;
    }
    try {
      try {
        return formatISO(parseISO(value), { representation: 'complete' });
      } catch {
        // Date not in ISO8601 compatible format, attempt to auto-detect
      }
      return buildDateTimeFromString(value, dateFormat);
    } catch {
      throw new Error(`${DATE_ERR_MESSAGE} - ${value}`);
    }
  } else if (isNumber(value)) {
    throw new Error(`${DATE_ERR_MESSAGE} - ${value}`);
  }
  return null;
}

/**
 * Build an ISO datetime from a non-ISO string such as `07/01/2024 3:00 PM`, throws if the value cannot be parsed.
 * The date and time are resolved together so that the UTC offset is the one in effect on that date, not today.
 */
function buildDateTimeFromString(value: string, dateFormat: string): string {
  const [datePart, ...timeParts] = value.trim().replace(/(\d)T/, '$1 ').split(/\s+/);
  const date = buildDateFromString(datePart, dateFormat, 'date');
  if (!date) {
    throw new Error('Invalid date');
  }

  const timeWithZone = timeParts.join(' ');
  const [zone = ''] = timeWithZone.match(TRAILING_UTC_OFFSET) || [];
  const timeWithoutZone = timeWithZone.slice(0, timeWithZone.length - zone.length).trimEnd();
  const time = timeWithoutZone.replace(/(:\d{2})[.,]\d+$/, '$1');
  const timeFormat = DATETIME_TIME_FORMATS.find((format) => isMatch(time, format));
  if (!timeFormat) {
    // There is no time, or nothing that represents a time other than midnight
    if (isBlankDatePlaceholder(timeWithZone)) {
      return `${date}T00:00:00Z`;
    }
    throw new Error('Invalid time');
  }
  // The reference date must not be a day with a DST change, otherwise the hour could be shifted
  const isoTime = formatDate(parseDate(time, timeFormat, new Date(2000, 0, 1)), 'HH:mm:ss');
  const isoZone = /^(UTC|GMT)$/i.test(zone) ? 'Z' : zone.toUpperCase();
  return formatISO(parseISO(`${date}T${isoTime}${isoZone}`), { representation: 'complete' });
}

function transformTime(value: string | null) {
  if (!value) {
    return null;
  }

  try {
    // Already in proper format
    if (isMatch(value, `HH:mm:ss.SSS'Z'`) || isMatch(value, `HH:mm:ss'Z'`)) {
      return value;
    }
    // match local format first and convert to ISO
    if (isMatch('p', value) || isMatch('pp', value)) {
      return formatISO(parseDate(value, 'Pp', new Date()), { representation: 'complete' });
    }
    // Try various formats and convert to ISO, or return original value
    return getIsoFormattedTimeFromString(value) || value;
  } catch {
    throw new Error(`${TIME_ERR_MESSAGE} - ${value}`);
  }
}

export function buildDateFromString(value: string, dateFormat: string, representation: 'date' | 'complete') {
  const refDate = startOfDay(new Date());
  let tempValue = value.replace(REGEX.NOT_NUMERIC, '-'); // FIXME: some date formats are 'd. m. yyyy' like 'sk-SK'
  tempValue = representation === 'date' ? tempValue.substring(0, 10) : tempValue;
  let [first, middle, end] = tempValue.split('-');
  if (!first || !middle || !end) {
    return null;
  }
  if (first.length === 4 && dateFormat !== DATE_FORMATS.YYYY_MM_DD) {
    dateFormat = DATE_FORMATS.YYYY_MM_DD;
  }
  switch (dateFormat) {
    case DATE_FORMATS.MM_DD_YYYY: {
      first = first.padStart(2, '0');
      middle = middle.padStart(2, '0');
      end = end.padStart(4, '20');
      return formatISO(parseDate(`${first}-${middle}-${end}`, 'MM-dd-yyyy', refDate), { representation });
    }
    case DATE_FORMATS.DD_MM_YYYY: {
      first = first.padStart(2, '0');
      middle = middle.padStart(2, '0');
      end = end.padStart(4, '20');
      return formatISO(parseDate(`${first}-${middle}-${end}`, 'dd-MM-yyyy', refDate), { representation });
    }
    case DATE_FORMATS.YYYY_MM_DD: {
      first = first.padStart(4, '20');
      middle = middle.padStart(2, '0');
      end = end.padStart(2, '0');
      return formatISO(parseDate(`${first}-${middle}-${end}`, 'yyyy-MM-dd', refDate), { representation });
    }
    default:
      return null;
  }
}

function getIsoFormattedTimeFromString(time: string) {
  const timeFormat = [
    `HH:mm:ss.SSS'Z'`,
    `HH:mm:ss'Z'`,
    'p',
    'pp',
    'hh:mm a',
    'hh:mm:ss a',
    'hh:mma',
    'hh:mm:ssa',
    'HH:mm',
    'HH:mm:ss',
  ].find((format) => isMatch(time, format));
  const formattedTime = timeFormat ? formatISO(parseDate(time, timeFormat, new Date()), { representation: 'time' }) : null;
  return formattedTime;
}

/**
 * Based on the number of successes or failures, provide an appropriate character for notification
 * This is used when success and error are shown separately
 * @param type
 * @param itemCount
 * @returns
 */
export function getSuccessOrFailureChar(type: 'success' | 'failure', itemCount: number) {
  if (type === 'success') {
    return itemCount > 0 ? '✅' : '❌';
  }
  return itemCount === 0 ? '✅' : '❌';
}

/**
 * Based on the number of successes and failures, provide an appropriate character for notification
 * This is used for a summary (e.x. title)
 * @param type
 * @param itemCount
 * @returns
 */
export function getSuccessOrFailureOrWarningChar(itemSuccessCount: number, itemFailedCount: number) {
  if (itemFailedCount === 0) {
    return '✅';
  } else if (itemSuccessCount === 0) {
    return '❌';
  }
  return '⚠️';
}

/**
 * Column added to every subquery sheet holding the Id of the record the child rows came from.
 * Without it a nested sheet cannot be tied back to the specific parent row it belongs to.
 * Salesforce field names cannot start with an underscore, so this cannot collide with a queried field.
 */
export const SUBQUERY_PARENT_ID_COLUMN = '_ParentId';

/**
 * Returns the records from a subquery on a query result.
 * Salesforce responds with the canonical relationship name, which may differ in casing from what was typed in the query.
 */
export function getSubqueryRecords(record: any, relationshipName: string): any[] {
  if (!record) {
    return [];
  }
  let subqueryResults = record[relationshipName];
  if (!subqueryResults) {
    const matchingKey = Object.keys(record).find((key) => key.toLowerCase() === relationshipName.toLowerCase());
    subqueryResults = matchingKey ? record[matchingKey] : null;
  }
  return subqueryResults?.records || [];
}

/**
 * Returns a map of records
 * {
 *   records: [] // all base records (excludes subquery fields)
 *   // each subquery with records gets split out, keyed by relationship path
 *   Contacts: []
 *   'Contacts.Cases': []
 *   ...: []
 * }
 *
 * @param records
 * @param fields
 * @param subqueryFields keyed by relationship path, e.x. `Contacts` and `Contacts.Cases`
 */
export function getMapOfBaseAndSubqueryRecords(records: any[], fields: string[], subqueryFields: Record<string, string[]>) {
  const output: Record<string, any[]> = {};

  // Relationship paths carry whatever casing the query used, which is not guaranteed to match the casing of the
  // fields list, so partition case-insensitively but carry the `subqueryFields` key forward - everything
  // downstream looks the child fields and nested paths up by that key.
  const subqueryPathByLowercase = new Map(Object.keys(subqueryFields).map((path) => [path.toLowerCase(), path]));
  // split fields into regular fields and subquery fields to partition record
  const [baseFieldsToUse, subqueryFieldsToUse] = fields.reduce(
    (output: [string[], string[]], field) => {
      const subqueryPath = subqueryPathByLowercase.get(field.toLowerCase());
      if (subqueryPath) {
        output[1].push(subqueryPath);
      } else {
        output[0].push(field);
      }
      return output;
    },
    [[], []],
  );

  // records
  output['records'] = flattenRecords(records, baseFieldsToUse);

  // add key in output for subquery records, recursing so nested subqueries each get their own entry
  subqueryFieldsToUse.forEach((relationshipPath) => {
    addSubqueryRecords(output, records, relationshipPath, subqueryFields);
  });

  return output;
}

function addSubqueryRecords(
  output: Record<string, any[]>,
  parentRecords: any[],
  relationshipPath: string,
  subqueryFields: Record<string, string[]>,
) {
  const relationshipName = getSubqueryRelationshipName(relationshipPath);
  const childRecords = parentRecords.flatMap((parentRecord) => {
    const records = getSubqueryRecords(parentRecord, relationshipName);
    return records.filter(Boolean).map((record) => ({ ...record, [SUBQUERY_PARENT_ID_COLUMN]: getRecordIdFromAttributes(parentRecord) }));
  });
  if (!childRecords.length) {
    return;
  }

  const nestedPaths = Object.keys(subqueryFields).filter((path) => isDirectChildSubqueryPath(path, relationshipPath));
  // A nested subquery gets its own sheet, so drop it from this one rather than emitting it as a JSON blob
  const nestedRelationshipNames = new Set(nestedPaths.map((path) => getSubqueryRelationshipName(path).toLowerCase()));
  const ownFields = (subqueryFields[relationshipPath] || []).filter((field) => !nestedRelationshipNames.has(field.toLowerCase()));

  output[getSubquerySheetName(relationshipPath, Object.keys(output))] = flattenRecords(childRecords, [
    SUBQUERY_PARENT_ID_COLUMN,
    ...ownFields,
  ]);

  nestedPaths.forEach((nestedPath) => addSubqueryRecords(output, childRecords, nestedPath, subqueryFields));
}

/**
 * Worksheet name for a subquery, which is its relationship path when that fits.
 *
 * Excel caps a sheet name at 31 characters, and blindly truncating a path cuts the tail - the part that says
 * which level it is - while keeping the prefix every level shares. A four level `ChildAccounts` query would
 * end up with `ChildAccounts.ChildAccounts.Chi` and `ChildAccounts.ChildAccounts.Ch4`. Naming the level by its
 * own relationship plus its depth stays inside the limit and says what the sheet actually holds.
 *
 * The engine's sanitizer is used directly (this lib cannot depend on `@jetstream/shared/ui-utils`), so a name that
 * collides gets the same ` (2)` suffix here as in every other export.
 */
export function getSubquerySheetName(relationshipPath: string, existingNames: string[] = []): string {
  // The engine keys its taken-name set by lowercase name, which is how it matches collisions case-insensitively
  const takenNames = new Set(existingNames.map((name) => name.toLowerCase()));
  if (relationshipPath.length <= MAX_SHEET_NAME_LENGTH) {
    return sanitizeSheetName(relationshipPath, takenNames);
  }
  const depthLabel = ` (L${getSubqueryPathDepth(relationshipPath)})`;
  const relationshipName = getSubqueryRelationshipName(relationshipPath).substring(0, MAX_SHEET_NAME_LENGTH - depthLabel.length);
  return sanitizeSheetName(`${relationshipName}${depthLabel}`, takenNames);
}

// https://stackoverflow.com/questions/53228948/how-to-get-image-file-size-from-base-64-string-in-javascript
export function getSizeInMbFromBase64(data: string) {
  if (!data || !isString(data) || !data.length) {
    return 0;
  }
  const padding = data.endsWith('==') ? 2 : 1;
  return (data.length * 0.75 - padding) / 1e6;
}

export function flattenObjectArray(data: Record<string, string[]>, delimiter = ','): Record<string, string> {
  const output: Record<string, string> = {};
  Object.keys(data).forEach((key) => {
    output[key] = data[key].join(delimiter);
  });
  return output;
}

export function isRecordWithId(value: any): value is { Id: string; [key: string]: any } {
  return isString(value.Id);
}

/**
 * Flattens ListItemGroup[] into ListItem[]
 */
export function getFlattenedListItems(items: ListItemGroup[] = []): ListItem[] {
  return (items || []).reduce((output: ListItem[], group) => {
    if (group.items.length) {
      output.push({
        id: group.id,
        label: group.label,
        value: group.id,
        isGroup: true,
      });
      group.items.forEach((item) =>
        output.push({
          ...item,
          group: {
            id: group.id,
            label: group.label,
          },
        }),
      );
    }
    return output;
  }, []);
}

// https://stackoverflow.com/questions/7394748/whats-the-right-way-to-decode-a-string-that-has-special-html-entities-in-it
export function decodeHtmlEntity(value: Maybe<string>) {
  return (value?.replace(/&amp;|&#(\d+);/g, (_, dec) => String.fromCharCode(dec)) || '')
    .replaceAll('&quot;', '"')
    .replaceAll('\x00', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>');
}

/**
 * Decodes a URI encoded value, returning it unchanged if it is not valid URI encoding.
 * `decodeURIComponent` throws on any `%` that is not followed by two hex digits, which free text from
 * Salesforce (such as a deploy failure message that mentions a percentage) can contain.
 */
export function decodeURIComponentSafe(value: Maybe<string>): string {
  if (!value) {
    return '';
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Some fullNames from listMetadata need to be modified
 */
export function getFullNameFromListMetadata({
  metadataType,
  namespace,
  fullName,
}: {
  metadataType: string;
  fullName: string;
  namespace: Maybe<string>;
}) {
  // Fix fullName for managed package layouts
  if (namespace && metadataType === 'Layout' && !fullName.slice(fullName.indexOf('-') + 1).startsWith(`${namespace}__`)) {
    const objectName = fullName.slice(0, fullName.indexOf('-') + 1);
    const layoutName = fullName.slice(fullName.indexOf('-') + 1);
    return `${objectName}${namespace}__${layoutName}`;
  }
  // Remove "Folder" suffix, folders need to get combined with their normal metadata type
  if (metadataType.endsWith('Folder')) {
    return metadataType.replace('Folder', '');
  }
  return fullName;
}

/**
 * Flattens query columns returned by salesforce query API
 */
export function flattenQueryColumn(column: QueryColumnMetadata, prevColumnPath?: string): QueryResultsColumn[] {
  let output: QueryResultsColumn[] = [];
  const currColumnPath = `${prevColumnPath ? `${prevColumnPath}.` : ''}${column.columnName}`;

  if (Array.isArray(column.joinColumns) && column.joinColumns.length > 0) {
    if (column.foreignKeyName) {
      // Parent Query
      output = output.concat(column.joinColumns.flatMap((joinColumn) => flattenQueryColumn(joinColumn, currColumnPath)));
    } else {
      // Child query
      output.push({
        columnFullPath: currColumnPath,
        aggregate: column.aggregate,
        apexType: column.apexType,
        booleanType: column.booleanType,
        columnName: column.columnName,
        custom: column.custom,
        displayName: column.displayName,
        foreignKeyName: column.foreignKeyName,
        insertable: column.insertable,
        numberType: column.numberType,
        textType: column.textType,
        updatable: column.updatable,
        childColumnPaths: column.joinColumns.flatMap((joinColumn) => flattenQueryColumn(joinColumn, currColumnPath)),
      });
    }
  } else {
    output.push({
      columnFullPath: currColumnPath,
      aggregate: column.aggregate,
      apexType: column.apexType,
      booleanType: column.booleanType,
      columnName: column.columnName,
      custom: column.custom,
      displayName: column.displayName,
      foreignKeyName: column.foreignKeyName,
      insertable: column.insertable,
      numberType: column.numberType,
      textType: column.textType,
      updatable: column.updatable,
    });
  }
  return output;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  return uint8ArrayToBase64(new Uint8Array(buffer));
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)).buffer;
}

const { toString } = {};
function toStringTag(o: unknown) {
  return toString.call(o).slice(8, -1);
}

const _hasOwn = {}.hasOwnProperty;
function hasOwn(obj: unknown, prop: string) {
  return _hasOwn.call(obj, prop);
}

/**
 * https://github.com/dexie/Dexie.js/blob/master/src/functions/utils.ts
 */
export function getObjectDiffForDexie(a: any, b: any, rv?: any, prfx?: string) {
  // Compares objects a and b and produces a diff object.
  rv = rv || {};
  prfx = prfx || '';
  Object.keys(a).forEach((prop) => {
    if (!hasOwn(b, prop)) {
      // Property removed
      rv[prfx + prop] = undefined;
    } else {
      const ap = a[prop];
      const bp = b[prop];
      if (typeof ap === 'object' && typeof bp === 'object' && ap && bp) {
        const apTypeName = toStringTag(ap);
        const bpTypeName = toStringTag(bp);

        if (apTypeName !== bpTypeName) {
          rv[prfx + prop] = b[prop]; // Property changed to other type
        } else if (ap instanceof Date && bp instanceof Date) {
          if (ap.getTime() !== bp.getTime()) {
            rv[prfx + prop] = b[prop];
          }
        } else if (apTypeName === 'Object') {
          // Pojo objects (not Date, ArrayBuffer, Array etc). Go deep.
          getObjectDiffForDexie(ap, bp, rv, prfx + prop + '.');
        } else if (ap !== bp) {
          // Values differ.
          // Could have checked if arrays or binary types have same
          // content here but I think that would be a suboptimation.
          // Prefer simplicity.
          rv[prfx + prop] = b[prop];
        }
      } else if (ap !== bp) {
        rv[prfx + prop] = b[prop];
      } // Primitive value changed
    }
  });
  Object.keys(b).forEach((prop) => {
    if (!hasOwn(a, prop)) {
      rv[prfx + prop] = b[prop]; // Property added
    }
  });
  return rv;
}

/**
 *  Returns the name if name an label are identical or "name (label)" if they are different
 */
export function getNameOrNameAndLabelFromObj<T>(record: T, nameField: keyof T, labelField: keyof T): string {
  if (!record) {
    return '';
  }
  const name = (record[nameField] as unknown as string) || '';
  const label = (record[labelField] as unknown as string) || '';
  return getNameOrNameAndLabel(name, label);
}

/**
 *  Returns the name if name an label are identical or "name (label)" if they are different
 */
export function getNameOrNameAndLabel(name: string, label: string): string {
  return !label || name === label ? name : `${label} (${name})`;
}

export function splitFilenameByExtension(filename: string): [string, string] {
  const match = filename.match(REGEX.FILE_EXTENSION);
  if (match) {
    const ext = match[0];
    return [filename.slice(0, -ext.length), ext];
  }
  return [filename, ''];
}

export function isProductionOrg(org: SalesforceOrgUi) {
  return !org.orgIsSandbox && !org.orgOrganizationType?.toLowerCase().includes('developer');
}

export function mimeFromExtension(ext?: string): string {
  switch ((ext || '').toLowerCase()) {
    // Documents
    case 'pdf':
      return 'application/pdf';
    case 'doc':
      return 'application/msword';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'odt':
      return 'application/vnd.oasis.opendocument.text';
    case 'rtf':
      return 'application/rtf';
    // Spreadsheets
    case 'xls':
      return 'application/vnd.ms-excel';
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'ods':
      return 'application/vnd.oasis.opendocument.spreadsheet';
    case 'csv':
      return 'text/csv';
    // Presentations
    case 'ppt':
      return 'application/vnd.ms-powerpoint';
    case 'pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    case 'odp':
      return 'application/vnd.oasis.opendocument.presentation';
    // Images
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'svg':
      return 'image/svg+xml';
    case 'webp':
      return 'image/webp';
    case 'bmp':
      return 'image/bmp';
    case 'ico':
      return 'image/x-icon';
    // Archives
    case 'zip':
      return 'application/zip';
    case 'rar':
      return 'application/x-rar-compressed';
    case '7z':
      return 'application/x-7z-compressed';
    case 'tar':
      return 'application/x-tar';
    case 'gz':
      return 'application/gzip';
    // Text/Code
    case 'txt':
      return 'text/plain';
    case 'json':
      return 'application/json';
    case 'xml':
      return 'application/xml';
    case 'html':
    case 'htm':
      return 'text/html';
    case 'css':
      return 'text/css';
    case 'js':
    case 'mjs':
      return 'application/javascript';
    case 'yaml':
    case 'yml':
      return 'application/x-yaml';
    default:
      return 'application/octet-stream';
  }
}

export const fileExtensionFromMimeType = (mimeType: string): Maybe<string> => {
  switch (mimeType) {
    case 'application/pdf':
      return 'pdf';
    case 'application/msword':
      return 'doc';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return 'docx';
    case 'application/vnd.oasis.opendocument.text':
      return 'odt';
    case 'application/rtf':
      return 'rtf';
    case 'application/vnd.ms-excel':
      return 'xls';
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return 'xlsx';
    case 'application/vnd.oasis.opendocument.spreadsheet':
      return 'ods';
    case 'text/csv':
      return 'csv';
    case 'application/vnd.ms-powerpoint':
      return 'ppt';
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation':
      return 'pptx';
    case 'application/vnd.oasis.opendocument.presentation':
      return 'odp';
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/svg+xml':
      return 'svg';
    case 'image/webp':
      return 'webp';
    case 'image/bmp':
      return 'bmp';
    case 'image/x-icon':
      return 'ico';
    case 'application/zip':
      return 'zip';
    case 'application/x-rar-compressed':
      return 'rar';
    case 'application/x-7z-compressed':
      return '7z';
    case 'application/x-tar':
      return 'tar';
    case 'application/gzip':
      return 'gz';
    case 'text/plain':
      return 'txt';
    case 'application/json':
      return 'json';
    case 'application/xml':
      return 'xml';
    case 'text/html':
      return 'html';
    case 'text/css':
      return 'css';
    case 'application/javascript':
    case 'text/javascript':
      return 'js';
    case 'application/x-yaml':
      return 'yaml';
    default:
      return null;
  }
};

/**
 * Converts URLSearchParams to a JSON object
 * @param params
 * @param encode
 * @returns
 */
export function urlSearchParamsToJson(params: URLSearchParams, encode = false): Record<string, string> {
  const result: Record<string, string> = {};

  for (const [key, value] of params.entries()) {
    const decodedValue = encode ? encodeURIComponent(value) : value;
    result[key] = decodedValue;
  }

  return result;
}
