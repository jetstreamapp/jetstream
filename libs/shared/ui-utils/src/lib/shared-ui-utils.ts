/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable no-redeclare */
import type { Placement } from '@floating-ui/react';
import { logger } from '@jetstream/shared/client-logger';
import { DATE_FORMATS, HTTP, INPUT_ACCEPT_FILETYPES, JOB_CANCELED_ERROR_MESSAGE, MIME_TYPES } from '@jetstream/shared/constants';
import {
  anonymousApex,
  bulkApiGetJob,
  checkMetadataResults,
  checkMetadataRetrieveResults,
  checkMetadataRetrieveResultsAndDeployToTarget,
  invalidateDescribeCache,
  invalidateListMetadataCache,
  isTransientRequestFailure,
} from '@jetstream/shared/data';
import {
  CSV_FORMULA_ESCAPE_REGEX,
  NOOP,
  REGEX,
  delay,
  ensureArray,
  getErrorMessage,
  orderObjectsBy,
  orderValues,
} from '@jetstream/shared/utils';
import type {
  AddOrgHandlerFn,
  AndOr,
  BulkJobWithBatches,
  ChangeSet,
  DeployOptions,
  DeployResult,
  DescribeGlobalSObjectResult,
  DescribeSObjectResult,
  ErrorResult,
  ExpressionConditionRowSelectedItems,
  ExpressionConditionType,
  ExpressionGroupType,
  ExpressionType,
  Field,
  ListItem,
  Maybe,
  MimeType,
  Nullable,
  PermissionSetRecord,
  PermissionSetWithProfileRecord,
  PositionAll,
  QueryFieldWithPolymorphic,
  QueryFilterOperator,
  RecordResult,
  RetrieveResult,
  SalesforceOrgUi,
  SalesforceOrgUiType,
  UseReducerFetchAction,
  UseReducerFetchState,
} from '@jetstream/types';
import type * as SimpleExcel from '@jetstreamapp/simple-excel';
import {
  SNIFF_BYTES,
  XlsxError as SimpleExcelXlsxError,
  collectToBlob,
  createWorkbookWriter,
  isXlsxError,
  openWorkbook,
  sniff,
} from '@jetstreamapp/simple-excel';
import {
  HavingClause,
  HavingClauseWithRightCondition,
  LiteralType,
  Operator,
  ValueCondition,
  ValueFunctionCondition,
  ValueWithDateLiteralCondition,
  WhereClause,
  WhereClauseWithRightCondition,
} from '@jetstreamapp/soql-parser-js';
import { parseISO } from 'date-fns/parseISO';
import { saveAs } from 'file-saver';
import safeGet from 'lodash/get';
import isFunction from 'lodash/isFunction';
import isNil from 'lodash/isNil';
import isString from 'lodash/isString';
import isUndefined from 'lodash/isUndefined';
import type { IDisposable, editor } from 'monaco-editor';
import { UnparseConfig, parse as parseCsv, unparse, unparse as unparseCsv } from 'papaparse';
import { getOrgFromAddOrgMessage } from './add-org-message';
import { decodeTextFile } from './decode-text-file';
import { tracker } from './errorTracker';
import { parseJson } from './parse-json';
import { isFeatureFlagEnabled } from './shared-feature-flag-utils';
import { escapeSoqlLiteral, escapeSoqlString, escapeSoqlStringWithLikeEscapes, removeLikeEscapes } from './soql-string-utils';

/**
 * The spreadsheet engine is `@jetstreamapp/simple-excel`. This lib owns the calls into it so the value contract
 * (dates, blank cells, header naming, truncation, error copy) is decided once: workbooks are opened for import through
 * `openWorkbookForImport` and written through `prepareExcelFile`, and the few callers that build custom sheets (the
 * Permission Manager export) get the writer through these re-exports rather than importing the package. The one
 * exception is `@jetstream/shared/utils`, which cannot depend on this lib and imports the engine's pure sheet-name
 * helper directly so every export names its sheets the same way.
 *
 * The engine is rolled out behind the `simple-excel-engine` feature flag. While the flag is off for a user, each of
 * those entry points hands the work to SheetJS in `legacy-spreadsheet-engine.ts` instead.
 */
export { collectToBlob, createWorkbookWriter, formatRange, isXlsxError, sanitizeSheetName } from '@jetstreamapp/simple-excel';
// Type aliases rather than an `export type { ... } from` list: the import organizer and the formatter disagree on
// how to print a wrapped re-export list, and a list of these names does not fit on one line.
export type CellInput = SimpleExcel.CellInput;
export type CellStyle = SimpleExcel.CellStyle;
export type ColumnOptions = SimpleExcel.ColumnOptions;
export type SheetOptions = SimpleExcel.SheetOptions;
export type SheetWriter = SimpleExcel.SheetWriter;
export type StyleId = SimpleExcel.StyleId;
export type WorkbookWriter = SimpleExcel.WorkbookWriter;
export type WorkbookWriterOptions = SimpleExcel.WorkbookWriterOptions;
export type WorkbookWriteResult = SimpleExcel.WorkbookWriteResult;
export type XlsxError = SimpleExcel.XlsxError;
export type XlsxErrorCode = SimpleExcel.XlsxErrorCode;

/** Whether the signed-in user reads and writes spreadsheets with the new engine rather than SheetJS */
export function isSimpleExcelEngineEnabled(): boolean {
  return isFeatureFlagEnabled('simple-excel-engine');
}

/** SheetJS is only ever loaded through here, so it stays out of the bundle of users on the new engine */
export async function loadLegacySpreadsheetEngine() {
  try {
    return await import('./legacy-spreadsheet-engine');
  } catch (ex) {
    // The chunk is gone once a newer version is deployed, and Chrome never retries a failed dynamic import within
    // the same page, so reloading is the only thing that gets the user going again.
    throw new Error('The spreadsheet engine could not be loaded. Refresh the page and try again.', { cause: ex });
  }
}

/**
 * Downloads SheetJS while the browser is idle for users who are still on it, so the first export or import does not
 * depend on a chunk that a deploy may have removed since the page was opened. Only apps that are served over the
 * network need this - the desktop app and the browser extension load the chunk from their own package.
 */
export function preloadLegacySpreadsheetEngine(): void {
  if (isSimpleExcelEngineEnabled()) {
    return;
  }
  const preload = () => {
    // A failure here is reported when the user actually needs the engine
    loadLegacySpreadsheetEngine().catch(() => undefined);
  };
  if (typeof globalThis.requestIdleCallback === 'function') {
    globalThis.requestIdleCallback(preload, { timeout: 10_000 });
  } else {
    setTimeout(preload, 2_000);
  }
}

/**
 * What the tracker is told for each reader warning the user is never shown. A code missing here is one the caller
 * surfaces to the user itself (values right of the last header are counted into `skippedColumnCount`).
 */
const UNSURFACED_SPREADSHEET_WARNINGS: Partial<Record<SimpleExcel.ReadWarningCode, string>> = {
  SST_INDEX_OUT_OF_RANGE: 'Spreadsheet import repaired a damaged cell',
  SHARED_STRINGS_MISSING: 'Spreadsheet import repaired a damaged cell',
  CELL_FORMATS_IGNORED: 'Spreadsheet import ignored cell formats past the Excel limit',
};

/**
 * Opens an uploaded workbook the way every import reads it: error cells (#N/A, #REF!...) read as blank rather than
 * as their text, so a stray formula error is never loaded into Salesforce as a literal value.
 *
 * Damage the reader repairs (a text cell pointing at a shared string that does not exist) reads as blank, as in
 * Excel, so the load goes on - the tracker is the only place a file that loses values this way can show up.
 * `onWarning` additionally receives every warning, for the ones the caller tells the user about.
 */
export function openWorkbookForImport(
  source: SimpleExcel.SourceInput,
  options?: { onWarning?: (warning: SimpleExcel.ReadWarning) => void },
): Promise<SimpleExcel.Workbook> {
  return openWorkbook(source, {
    errors: 'null',
    onWarning: (warning) => {
      const { code, ref, detail } = warning;
      const trackerMessage = UNSURFACED_SPREADSHEET_WARNINGS[code];
      if (trackerMessage) {
        // The sheet name is left out on purpose: it is the user's content
        tracker.warn(trackerMessage, { spreadsheetWarningCode: code, ref, ...detail });
      }
      options?.onWarning?.(warning);
    },
  });
}

const numberFormatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export function formatNumber(number?: number) {
  return numberFormatter.format(number || 0);
}
export function parseQueryParams<T = any>(queryString: string): T {
  const pairs = (queryString[0] === '?' ? queryString.substring(1) : queryString).split('&');
  return pairs.reduce((query: Record<string, string>, currPair) => {
    const [key, value] = currPair.split('=');
    query[decodeURIComponent(key)] = decodeURIComponent(value || '');
    return query;
  }, {}) as T;
}

export function eraseCookies() {
  document.cookie.split(';').forEach((cookie) => {
    const [name] = cookie.trim().split('=');
    document.cookie = `${name}=; expires=${Number(new Date())}; domain=${document.domain}; path=/`;
  });
}

type FieldAccumulator<T> = {
  id: Nullable<T>;
  name: Nullable<T>;
  remaining: T[];
};

export function sortQueryFields<T extends Pick<Field, 'name' | 'label'>>(fields: T[]): T[] {
  // partition name and id field out, then append to front
  const reducedFields = orderObjectsBy(fields, 'label').reduce(
    (out: FieldAccumulator<T>, field) => {
      if (field.name === 'Id') {
        out.id = field;
      } else if (field.name === 'Name') {
        out.name = field;
      } else {
        out.remaining.push(field);
      }
      return out;
    },
    {
      id: null,
      name: null,
      remaining: [],
    },
  );

  const firstItems: T[] = [];
  if (reducedFields.id) {
    firstItems.push(reducedFields.id);
  }
  if (reducedFields.name) {
    firstItems.push(reducedFields.name);
  }

  return firstItems.concat(reducedFields.remaining);
}

export function sortQueryFieldsStr(fields: string[]): string[] {
  // partition name and id field out, then append to front
  const reducedFields = fields.reduce(
    (out: FieldAccumulator<string>, field) => {
      if (field === 'Id') {
        out.id = field;
      } else if (field === 'Name') {
        out.name = field;
      } else {
        out.remaining.push(field);
      }
      return out;
    },
    {
      id: null,
      name: null,
      remaining: [],
    },
  );

  const firstItems: string[] = [];
  if (reducedFields.id) {
    firstItems.push(reducedFields.id);
  }
  if (reducedFields.name) {
    firstItems.push(reducedFields.name);
  }

  return firstItems.concat(reducedFields.remaining);
}

/**
 * Sort fields, Id and Name are first, then remaining fields
 * Relationship fields will always sort in order with the current relationship level
 * This is required to ensure that TYPEOF fields are processed accurately
 *
 * USAGE:
 * [{...}].sort(sortQueryFieldsPolymorphicComparable)
 *
 * NOTE: this is slow algorithm as it is recursive through relationships
 * But the input values is not extremely high, so it should be ok
 *
 * May be worth investing in some optimization
 */
export function sortQueryFieldsPolymorphicComparable(field1: QueryFieldWithPolymorphic, field2: QueryFieldWithPolymorphic): number {
  const a = `${field1.field || ''}`.toLocaleLowerCase();
  const aParts = a.split('.');
  const b = `${field2.field || ''}`.toLocaleLowerCase();
  const bParts = b.split('.');
  if (a === b) {
    return 0;
  } else if (a === 'id') {
    return -1;
  } else if (b === 'id') {
    return 1;
  } else if (a === 'name') {
    return -1;
  } else if (b === 'name') {
    return 1;
  } else if (aParts.length === 1 || bParts.length === 1) {
    if (a < b) {
      return -1;
    } else if (a > b) {
      return 1;
    }
    return 0;
  } else {
    // has related fields, remove first element and sort based on remaining parts
    const aRoot = aParts.shift();
    const bRoot = bParts.shift();
    if (aRoot === bRoot) {
      return sortQueryFieldsPolymorphicComparable(
        { field: aParts.join('.'), polymorphicObj: field1.polymorphicObj } as any,
        { field: bParts.join('.'), polymorphicObj: field2.polymorphicObj } as any,
      );
    } else {
      if (a < b) {
        return -1;
      } else if (a > b) {
        return 1;
      }
      return 0;
    }
  }
}

export function polyfillFieldDefinition(field: Field): string {
  if (!field) {
    return '';
  }
  const autoNumber: boolean = field.autoNumber;
  const { type, calculated, calculatedFormula, externalId, nameField, extraTypeInfo, length, precision, referenceTo, scale } = field;
  let prefix = '';
  let suffix = '';
  let value = '';

  if (calculated && calculatedFormula) {
    prefix = 'Formula (';
    suffix = ')';
  } else if (calculated) {
    prefix = 'Roll-Up Summary (';
    suffix = ')';
  } else if (externalId) {
    suffix = ' (External Id)';
  }

  if (type === 'id') {
    value = `Lookup()`;
  } else if (autoNumber) {
    value = `Auto Number`;
  } else if (nameField) {
    value = 'Name';
  } else if (type === 'textarea' && extraTypeInfo === 'plaintextarea') {
    value = `${length > 255 ? 'Long ' : ''}Text Area (${length})`;
  } else if (type === 'textarea' && extraTypeInfo === 'richtextarea') {
    value = `Rich Text Area (${length})`;
  } else if (isRelationshipField(field)) {
    // includes text/reference if referenceTo has data
    value = `Lookup (${(referenceTo || []).join(',')})`;
  } else if (type === 'string') {
    value = `Text (${length})`;
  } else if (type === 'boolean') {
    value = 'Checkbox';
  } else if (type === 'datetime') {
    value = 'Date/Time';
  } else if (type === 'currency') {
    value = `Currency (${precision}, ${scale})`;
  } else if (calculated && !calculatedFormula && !autoNumber) {
    value = `Number`;
  } else if (type === 'double' || type === 'int') {
    if (calculated) {
      value = `Number`;
    } else {
      value = `Number (${precision}, ${scale})`;
    }
  } else if (type === 'encryptedstring') {
    value = `Text (Encrypted) (${length})`;
  } else if (type === 'location') {
    value = 'Geolocation';
  } else if (type === 'percent') {
    value = `Percent (${precision}, ${scale})`;
  } else if (type === 'url') {
    value = `URL (${length})`;
  } else {
    // Address, Email, Date, Time, picklist, phone
    value = `${type[0].toUpperCase()}${type.substring(1)}`;
  }

  return `${prefix}${value}${suffix}`;
}

export type PrepareExcelFileOptions = Pick<WorkbookWriterOptions, 'strings' | 'onProgress' | 'signal' | 'deterministic'> & {
  /**
   * Called with the number of cells that exceeded Excel's per-cell limit and were truncated.
   * Only called when at least one cell was truncated — use it to tell the user the file is lossy.
   */
  onCellsTruncated?: (truncatedCellCount: number) => void;
};

// Excel's hard per-cell limit. Salesforce long text/rich text fields allow up to 131,072 characters and subquery
// records are JSON-stringified into a single cell, so real data exceeds this regularly; the writer truncates such
// cells (with EXCEL_TRUNCATION_SUFFIX) and reports the count, which is the only way to emit a valid .xlsx.
export const EXCEL_MAX_CELL_CHARS = 32_767;
export const EXCEL_TRUNCATION_SUFFIX = '...(truncated)';

/**
 * Convert a record value into what the spreadsheet writer accepts: Dates and primitives pass through,
 * null/undefined become an empty cell, and anything else (nested objects that were not flattened) is JSON.
 */
export function toExcelCellInput(value: unknown): CellInput {
  if (value == null) {
    return null;
  }
  if (
    value instanceof Date ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return value;
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

// Column widths are sized to the content of the first rows: Excel's default (8.43 characters) hides most of a
// Salesforce Id or a header, while sizing to a 32,000-character description would be absurd, so the width is
// clamped. Units are Excel character widths; the header is the floor so column labels are always readable.
const EXCEL_WIDTH_SAMPLE_ROWS = 500;
const EXCEL_MIN_COLUMN_WIDTH = 8;
const EXCEL_MAX_COLUMN_WIDTH = 60;
const EXCEL_DATE_WIDTH = 19; // yyyy-mm-dd hh:mm:ss

function excelCellWidth(value: CellInput): number {
  if (value == null) {
    return 0;
  }
  if (value instanceof Date) {
    return EXCEL_DATE_WIDTH;
  }
  if (typeof value === 'boolean') {
    return 5;
  }
  if (typeof value !== 'string') {
    return String(value).length;
  }
  // Only the longest line matters; a multi-line cell wraps in Excel. Stops as soon as a line reaches the widest a
  // column is ever made, so a 100k-character single-line cell costs 60 characters of scanning, not 100k.
  let longest = 0;
  let lineLength = 0;
  for (let i = 0; i < value.length; i++) {
    const charCode = value.charCodeAt(i);
    if (charCode === 10 || charCode === 13) {
      lineLength = 0;
      continue;
    }
    lineLength++;
    if (lineLength > longest) {
      longest = lineLength;
      if (longest >= EXCEL_MAX_COLUMN_WIDTH) {
        return longest;
      }
    }
  }
  return longest;
}

/**
 * Column widths for a sheet from its header and a sample of its rows (each row is a `CellInput[]`), so exports
 * open readable in Excel without a manual resize. Exported for callers that build their own sheets.
 */
export function getExcelColumnWidths(
  header: readonly CellInput[] | undefined,
  sampleRows: Iterable<readonly CellInput[]>,
): ColumnOptions[] {
  const widths: number[] = header ? header.map(excelCellWidth) : [];
  let sampled = 0;
  for (const row of sampleRows) {
    if (sampled++ >= EXCEL_WIDTH_SAMPLE_ROWS) {
      break;
    }
    row.forEach((value, index) => {
      widths[index] = Math.max(widths[index] || 0, excelCellWidth(value));
    });
  }
  return widths.map((width) => ({ width: Math.min(Math.max(width + 2, EXCEL_MIN_COLUMN_WIDTH), EXCEL_MAX_COLUMN_WIDTH) }));
}

// The writer resolves every step on microtasks, so without a real task boundary a large export holds the main thread
// until the file is finished: progress updates never render and a cancel click is never handled
const MAIN_THREAD_BREAK_INTERVAL_MS = 30;

/**
 * Resolves on a fresh macrotask. A MessageChannel message rather than `setTimeout(0)`: timers in a background tab are
 * throttled to once a second or slower, which would stall an export the user tabbed away from.
 */
function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(undefined);
  });
}

/**
 * Returns a function to await between rows while writing a workbook: it gives the browser a chance to render and
 * handle input once every ~30ms of work, and costs nothing in between.
 */
export function createMainThreadYielder(): () => Promise<void> {
  let lastBreak = performance.now();
  return async () => {
    if (performance.now() - lastBreak < MAIN_THREAD_BREAK_INTERVAL_MS) {
      return;
    }
    await nextMacrotask();
    lastBreak = performance.now();
  };
}

/** Rows for `SheetWriter.writeRows` that let the main thread breathe while a large sheet is written */
export async function* withMainThreadBreaks<T>(rows: Iterable<T>): AsyncGenerator<T> {
  const yieldToMainThread = createMainThreadYielder();
  for (const row of rows) {
    yield row;
    await yieldToMainThread();
  }
}

/** Excel's hard per-sheet row limit, header row included */
export const EXCEL_MAX_ROWS = 1_048_576;
export const EXCEL_ROW_LIMIT_ERROR_MESSAGE = `This download has more rows than an Excel sheet can hold (${formatNumber(EXCEL_MAX_ROWS)}).`;

/** True when an export failed because a sheet had more rows than Excel allows - the fix is a format without the limit */
export function isExcelRowLimitError(error: unknown): boolean {
  return isXlsxError(error) && error.code === 'ROW_OUT_OF_RANGE';
}

/**
 * Rejects a workbook with a sheet past Excel's row limit before anything is written. The writer would otherwise build
 * a million rows before failing on the next one. Throws the same `ROW_OUT_OF_RANGE` error the writer does, so
 * `isExcelRowLimitError` callers see no difference, and covers both spreadsheet engines.
 */
function assertSheetsFitExcelRowLimit(data: any[] | Record<string, any[]>, header?: string[] | Record<string, string[]>): void {
  const sheets = Array.isArray(data)
    ? [{ sheetName: undefined, rowCount: data.length + 1 }]
    : Object.entries(data).map(([sheetName, values]) => {
        // Mirrors prepareExcelFile: an array-of-arrays sheet without a header is written as given, with no header row
        const hasHeaderRow = !!(header as Record<string, string[]> | undefined)?.[sheetName] || !Array.isArray(values?.[0]);
        return { sheetName, rowCount: (values?.length ?? 0) + (hasHeaderRow ? 1 : 0) };
      });

  const oversizedSheet = sheets.find(({ rowCount }) => rowCount > EXCEL_MAX_ROWS);
  if (oversizedSheet) {
    const { sheetName, rowCount } = oversizedSheet;
    throw new SimpleExcelXlsxError(
      'ROW_OUT_OF_RANGE',
      `${sheetName ? `Sheet "${sheetName}"` : 'The sheet'} has ${formatNumber(rowCount)} rows, past the ${formatNumber(
        EXCEL_MAX_ROWS,
      )} rows a sheet can hold.`,
      { sheetName, rowCount, maxRows: EXCEL_MAX_ROWS },
    );
  }
}

/** Shown as the author in Excel's file properties; the engine names itself otherwise */
export const EXCEL_FILE_PROPERTIES = { creator: 'Jetstream' } as const;

function* excelRowsFromObjects(data: any[], header: string[]): Generator<CellInput[]> {
  for (const record of data) {
    yield header.map((field) => toExcelCellInput(record?.[field]));
  }
}

function* excelRowsFromArrays(data: any[][]): Generator<CellInput[]> {
  for (const row of data) {
    yield row.map(toExcelCellInput);
  }
}

/**
 * Prepares an Excel file as a Blob, streaming rows into the workbook as they are read so memory stays flat
 * regardless of row count.
 * @param data Array of objects for one sheet, or map of multiple objects where the key is sheet name
 * @param header Array of strings if data is array, or map of strings[] where the key matches the sheet name. This will be auto-detected if not provided
 * @param [defaultSheetName]
 * @returns the .xlsx file
 */
export function prepareExcelFile(
  data: any[],
  header?: string[],
  defaultSheetName?: string,
  options?: PrepareExcelFileOptions,
): Promise<Blob>;
export function prepareExcelFile(
  data: Record<string, any[]>,
  header?: Record<string, string[]>,
  defaultSheetName?: void,
  options?: PrepareExcelFileOptions,
): Promise<Blob>;
export async function prepareExcelFile(
  data: any,
  header: any,
  defaultSheetName: any = 'Records',
  options: PrepareExcelFileOptions = {},
): Promise<Blob> {
  assertSheetsFitExcelRowLimit(data, header);
  if (!isSimpleExcelEngineEnabled()) {
    const { prepareExcelFileLegacy } = await loadLegacySpreadsheetEngine();
    return prepareExcelFileLegacy(data, header, defaultSheetName, options);
  }
  const { onCellsTruncated, ...writerOptions } = options;
  const sink = collectToBlob(MIME_TYPES.XLSX_OPEN_OFFICE);
  const workbook = createWorkbookWriter(sink, {
    cellOverflow: 'truncate',
    truncationSuffix: EXCEL_TRUNCATION_SUFFIX,
    dates: 'local',
    properties: EXCEL_FILE_PROPERTIES,
    ...writerOptions,
  });

  try {
    if (Array.isArray(data)) {
      const sheetHeader: string[] = header || Object.keys(data[0] || {});
      const sheet = workbook.addSheet(defaultSheetName || 'Records', {
        header: sheetHeader,
        headerStyle: false,
        rowCount: data.length,
        columns: getExcelColumnWidths(sheetHeader, excelRowsFromObjects(data, sheetHeader)),
      });
      await sheet.writeRows(withMainThreadBreaks(excelRowsFromObjects(data, sheetHeader)));
      await sheet.close();
    } else {
      let sheetCount = 0;
      for (const [sheetName, values] of Object.entries<any[]>(data)) {
        if (!values?.length) {
          continue;
        }
        const currentHeader: string[] | undefined = header?.[sheetName];
        const isArrayOfArray = !currentHeader && Array.isArray(values[0]);
        const sheetHeader = isArrayOfArray ? undefined : currentHeader || Object.keys(values[0]);
        const sheet = workbook.addSheet(sheetName, {
          header: sheetHeader,
          headerStyle: false,
          rowCount: values.length,
          columns: getExcelColumnWidths(sheetHeader, sheetHeader ? excelRowsFromObjects(values, sheetHeader) : excelRowsFromArrays(values)),
        });
        await sheet.writeRows(withMainThreadBreaks(sheetHeader ? excelRowsFromObjects(values, sheetHeader) : excelRowsFromArrays(values)));
        await sheet.close();
        sheetCount++;
      }
      if (sheetCount === 0) {
        // A workbook needs at least one sheet to be a valid file
        await workbook.addSheet(defaultSheetName || 'Records').close();
      }
    }
    const result = await workbook.close();
    if (result.truncatedCells > 0) {
      onCellsTruncated?.(result.truncatedCells);
    }
  } catch (ex) {
    await workbook.abort(ex);
    throw ex;
  }

  return sink.result();
}

const DOWNLOAD_FILE_FLUSH_CHARACTERS = 8 * 1024 * 1024;
const CSV_NEWLINE = '\r\n';

/**
 * Browsers cap a single string at roughly 537 million characters, which a CSV or JSON download of a few hundred thousand
 * wide records passes ("RangeError: Invalid string length"). Download files are written one record at a time instead,
 * so no string is ever larger than a single record, and the pieces are gathered into a Blob.
 */
function buildDownloadFile(type: string, writeFile: (write: (text: string) => void) => void): Blob {
  const blobs: Blob[] = [];
  let pending: string[] = [];
  let pendingLength = 0;
  writeFile((text) => {
    pending.push(text);
    pendingLength += text.length;
    // Moving the written text into a Blob every few million characters lets it be garbage collected along the way
    if (pendingLength >= DOWNLOAD_FILE_FLUSH_CHARACTERS) {
      blobs.push(new Blob(pending));
      pending = [];
      pendingLength = 0;
    }
  });
  return new Blob([...blobs, ...pending], { type });
}

/**
 * @param options.escapeFormulae Prefix values a spreadsheet would evaluate as a formula with a single quote. Use it for
 * exports of org metadata (names, labels, descriptions) that are opened in a spreadsheet rather than loaded back as
 * record data, where the quote would change the value.
 */
export function prepareCsvFile(data: Record<string, string>[], header: string[], options: { escapeFormulae?: boolean } = {}): Blob {
  const config: UnparseConfig = {
    quotes: true,
    delimiter: detectDelimiter(),
    newline: CSV_NEWLINE,
    header: false,
    escapeFormulae: options.escapeFormulae ? CSV_FORMULA_ESCAPE_REGEX : false,
  };
  return buildDownloadFile(MIME_TYPES.CSV, (write) => {
    // Matches a single unparse call, which ends the header row with a newline even when there are no records
    write(unparse([header], config));
    write(CSV_NEWLINE);
    for (const [i, record] of data.entries()) {
      if (i > 0) {
        write(CSV_NEWLINE);
      }
      write(unparse({ fields: header, data: [record] }, config));
    }
  });
}

/**
 * Produces exactly what `JSON.stringify(data, null, 2)` would, but an array is serialized one record at a time so a large
 * download never needs the whole file as one string.
 */
export function prepareJsonFile(data: unknown): Blob {
  if (!Array.isArray(data) || data.length === 0) {
    return new Blob([JSON.stringify(data, null, 2)], { type: MIME_TYPES.JSON });
  }
  return buildDownloadFile(MIME_TYPES.JSON, (write) => {
    write('[\n');
    for (const [i, record] of data.entries()) {
      if (i > 0) {
        write(',\n');
      }
      // Inside a one-item array the record gets the same indentation it has in the full file, so only the brackets are dropped
      write(JSON.stringify([record], null, 2).slice(2, -2));
    }
    write('\n]');
  });
}

export function getFilename(org: Pick<SalesforceOrgUi, 'username'>, parts: string[]) {
  return `${parts.join('-')}-${org.username}-${new Date().getTime()}`.replace(REGEX.SAFE_FILENAME, '_');
}

export function getFilenameWithoutOrg(parts: string[]) {
  return `${parts.join('-')}-${new Date().getTime()}`.replace(REGEX.SAFE_FILENAME, '_');
}

/** A Blob already carries its own type, so it is the only content that may be saved without naming one */
export function saveFile(content: Blob, filename: string, type?: MimeType): void;
export function saveFile(content: Blob | ArrayBuffer | Uint8Array | string, filename: string, type: MimeType): void;
export function saveFile(content: Blob | ArrayBuffer | Uint8Array | string, filename: string, type?: MimeType) {
  // A Blob (e.g. from prepareExcelFile) already carries its type, and its own type is the more accurate one -
  // re-wrapping would only copy the bytes. Blobs that arrived without a type (e.g. read back from local file
  // storage) still get labeled, which `slice` does without copying.
  let blob: Blob;
  if (content instanceof Blob) {
    blob = !content.type && type ? content.slice(0, content.size, type) : content;
  } else {
    blob = new Blob([content as BlobPart], { type });
  }
  saveAs(blob, filename);
}

export function convertFloatingUiPlacementToSlds(placement: Placement): PositionAll | null {
  switch (placement) {
    case 'left':
      return 'right';
    case 'left-start':
      return 'right-bottom';
    case 'left-end':
      return 'right-top';
    case 'right':
      return 'left';
    case 'right-start':
      return 'left-bottom';
    case 'right-end':
      return 'left-top';
    case 'top':
      return 'bottom';
    case 'top-start':
      return 'bottom-right';
    case 'top-end':
      return 'bottom-left';
    case 'bottom':
      return 'top';
    case 'bottom-start':
      return 'top-right';
    case 'bottom-end':
      return 'top-left';
    default:
      return null;
  }
}

export function queryFilterHasValue(row: ExpressionConditionType) {
  const hasValue = Array.isArray(row.selected.value) ? row.selected.value.length : !!row.selected.value;
  return (
    row.selected.operator &&
    row.selected.resource &&
    (hasValue || row.selected.operator === 'isNull' || row.selected.operator === 'isNotNull')
  );
}
// did not want to have circular imports
function isExpressionConditionType(value: any): value is ExpressionConditionType {
  return !Array.isArray(value.rows);
}

export function convertFiltersToWhereClause<T extends WhereClause | HavingClause>(filters: ExpressionType): T | undefined {
  if (!filters) {
    return;
  }

  // Process all where clauses
  const whereOrHavingClauses = filters.rows.reduce((whereOrHavingClauses: T[], row, _i) => {
    if (isExpressionConditionType(row)) {
      if (queryFilterHasValue(row)) {
        buildExpressionConditionWhereClause(whereOrHavingClauses, row, filters.action);
      }
    } else {
      const group = { ...row };
      group.rows = group.rows.filter(queryFilterHasValue);
      if (group.rows.length > 0) {
        buildExpressionGroupConditionWhereClause(whereOrHavingClauses, group, filters.action);
      }
    }
    return whereOrHavingClauses;
  }, []);

  if (!whereOrHavingClauses.length) {
    return;
  }

  // combine all where clauses
  const rootClause = whereOrHavingClauses[0];
  whereOrHavingClauses.reduce((whereOrHavingClause: T, currClause, _i) => {
    if (whereOrHavingClause) {
      // TODO: should have better types
      (whereOrHavingClause as any).right = currClause;
      // use current operator as the prior operator (e.x. AND on this item applies to the prior item and this item)
      // whereClauses[i - 1].operator = currWhereClause.operator;
    }
    // if (i === whereClauses.length && currWhereClause.operator) {
    //   currWhereClause.operator = undefined;
    // }
    return currClause;
  });

  return rootClause;
}

export function getOperatorFromWhereClause(operator: Operator, value: string, hasNegation = false): QueryFilterOperator {
  // Some invalid queries have value as an array
  value = !value || typeof value !== 'string' ? '' : value;
  operator = (operator?.toUpperCase() as Operator) || operator;
  switch (operator) {
    case '=':
      if (value?.toLowerCase() === 'null') {
        return 'isNull';
      }
      return 'eq';
    case '!=':
      if (value?.toLowerCase() === 'null') {
        return 'isNotNull';
      }
      return 'ne';
    case '<=':
      return 'lte';
    case '>=':
      return 'gte';
    case '>':
      return 'gt';
    case '<':
      return 'lt';
    case 'LIKE': {
      const unquotedValue = value.replace(REGEX.START_END_SINGLE_QUOTE, '');
      if (!unquotedValue.startsWith('%')) {
        return hasNegation ? 'doesNotStartWith' : 'startsWith';
      } else if (REGEX.END_UNESCAPED_PERCENTAGE.test(unquotedValue)) {
        return hasNegation ? 'doesNotContain' : 'contains';
      } else {
        return hasNegation ? 'doesNotEndWith' : 'endsWith';
      }
    }
    case 'IN':
      return 'in';
    case 'NOT IN':
      return 'notIn';
    case 'INCLUDES':
      return 'includes';
    case 'EXCLUDES':
      return 'excludes';
    default:
      return 'eq';
  }
}

/**
 * Everything except for parentheses, which depend on where the condition is located
 */
function buildCondition({ selected }: ExpressionConditionType) {
  const value = getValue(selected);
  const literalType = getLiteralType(selected, selected.function);
  // An empty value in a list matches records without a value, it is written as null because the composer omits empty strings
  const hasEmptyListItem = literalType === 'STRING' && Array.isArray(value) && value.includes('');
  return {
    fn: selected.function
      ? {
          functionName: selected.function,
          parameters: [selected.resource],
        }
      : undefined,
    operator: convertQueryFilterOperator(selected.operator),
    logicalPrefix: isNegationOperator(selected.operator) ? 'NOT' : undefined,
    field: selected.resource,
    value: hasEmptyListItem ? value.map((item) => item || 'NULL') : value,
    literalType: hasEmptyListItem ? value.map((item): LiteralType => (item ? 'STRING' : 'NULL')) : literalType,
  } as ValueCondition | ValueWithDateLiteralCondition | ValueFunctionCondition;
}

/**
 * Build where clauses from filter rows
 */
function buildExpressionConditionWhereClause<T extends WhereClause | HavingClause>(
  whereOrHavingClauses: T[],
  row: ExpressionConditionType,
  action: AndOr,
): T[] {
  // REGULAR WHERE CLAUSE
  if (isNegationOperator(row.selected.operator)) {
    (whereOrHavingClauses as (WhereClause | HavingClause)[]).push({
      left: { openParen: 1 },
      operator: 'NOT',
    });
    (whereOrHavingClauses as (WhereClause | HavingClause)[]).push({
      left: { ...buildCondition(row), closeParen: 1 },
      operator: action,
    });
  } else {
    // REGULAR WHERE CLAUSE
    (whereOrHavingClauses as (WhereClause | HavingClause)[]).push({
      left: buildCondition(row),
      operator: action,
    });
  }
  return whereOrHavingClauses;
}

function buildExpressionGroupConditionWhereClause<T extends WhereClause | HavingClause>(
  whereOrHavingClauses: T[],
  group: ExpressionGroupType,
  parentAction: AndOr,
): T[] {
  const tempWhereOrHavingClauses: (WhereClauseWithRightCondition | HavingClauseWithRightCondition)[] = [];
  group.rows.forEach((row, i) => {
    const whereOrHavingClause: Partial<WhereClauseWithRightCondition | HavingClauseWithRightCondition> = {
      left: buildCondition(row),
      // for final row, use the parent action as the operator so that the next filter does not get the group's operator
      operator: i === group.rows.length - 1 ? parentAction : group.action,
    };
    // Add additional where clause
    if (isNegationOperator(row.selected.operator)) {
      const negationCondition: Partial<WhereClauseWithRightCondition | HavingClauseWithRightCondition> = {
        left: { openParen: 1 },
        operator: 'NOT',
      };
      (whereOrHavingClause.left as ValueCondition | ValueWithDateLiteralCondition).closeParen = 1;
      tempWhereOrHavingClauses.push(negationCondition as WhereClauseWithRightCondition | HavingClauseWithRightCondition);
      whereOrHavingClauses.push(negationCondition as T);
    }
    tempWhereOrHavingClauses.push(whereOrHavingClause as WhereClauseWithRightCondition | HavingClauseWithRightCondition);
    whereOrHavingClauses.push(whereOrHavingClause as T);
  });
  if (tempWhereOrHavingClauses[0].left.openParen) {
    tempWhereOrHavingClauses[0].left.openParen += 1;
  } else {
    tempWhereOrHavingClauses[0].left.openParen = 1;
  }
  const currentLeft = tempWhereOrHavingClauses[tempWhereOrHavingClauses.length - 1].left as ValueCondition | ValueWithDateLiteralCondition;
  if (currentLeft.closeParen) {
    currentLeft.closeParen += 1;
  } else {
    currentLeft.closeParen = 1;
  }

  return whereOrHavingClauses;
}

export function isNegationOperator(operator: Maybe<QueryFilterOperator>): boolean {
  switch (operator) {
    case 'doesNotContain':
    case 'doesNotStartWith':
    case 'doesNotEndWith':
      return true;
    default:
      return false;
  }
}

function isLikeOperator(operator: Maybe<QueryFilterOperator>): boolean {
  switch (operator) {
    case 'contains':
    case 'doesNotContain':
    case 'startsWith':
    case 'doesNotStartWith':
    case 'endsWith':
    case 'doesNotEndWith':
      return true;
    default:
      return false;
  }
}

function escapeFilterValue(value: string, { operator, hasLikeEscapes }: ExpressionConditionRowSelectedItems): string {
  if (isLikeOperator(operator)) {
    return hasLikeEscapes ? escapeSoqlStringWithLikeEscapes(value) : escapeSoqlString(value);
  }
  return escapeSoqlLiteral(hasLikeEscapes ? removeLikeEscapes(value) : value);
}

function getValue(selected: ExpressionConditionRowSelectedItems): string | string[] {
  const { operator } = selected;
  const value = selected.value || '';
  switch (operator) {
    case 'contains':
    case 'doesNotContain':
      return `%${escapeFilterValue(`${value}`, selected)}%`;
    case 'startsWith':
    case 'doesNotStartWith':
      return `${escapeFilterValue(`${value}`, selected)}%`;
    case 'endsWith':
    case 'doesNotEndWith':
      return `%${escapeFilterValue(`${value}`, selected)}`;
    case 'isNull':
    case 'isNotNull':
      return `NULL`;
    case 'in':
    case 'notIn':
    case 'includes':
    case 'excludes': {
      const items = Array.isArray(value)
        ? value
        : value
            .split('\n')
            .map((item) => item.trim())
            .filter((item) => item !== '');
      return items.map((item) => escapeFilterValue(item, selected));
    }
    default:
      return Array.isArray(value) ? value.map((item) => escapeFilterValue(item, selected)) : escapeFilterValue(value, selected);
  }
}

/**
 * Allows case-insensitive lookup
 * @returns a map of lowercase function names to their proper case
 */
export function getLowercaseFieldFunctionMap(): Record<string, string> {
  return [
    'AVG',
    'COUNT',
    'COUNT_DISTINCT',
    'MIN',
    'MAX',
    'SUM',
    'CALENDAR_MONTH',
    'CALENDAR_QUARTER',
    'CALENDAR_YEAR',
    'DAY_IN_MONTH',
    'DAY_IN_WEEK',
    'DAY_IN_YEAR',
    'DAY_ONLY',
    'FISCAL_MONTH',
    'FISCAL_QUARTER',
    'FISCAL_YEAR',
    'HOUR_IN_DAY',
    'WEEK_IN_MONTH',
    'WEEK_IN_YEAR',
  ].reduce((acc: Record<string, string>, item) => {
    acc[item.toLowerCase()] = item;
    return acc;
  }, {});
}

export function getLiteralType(selected: ExpressionConditionRowSelectedItems, functionName?: Maybe<string>): LiteralType {
  const field: Field = safeGet(selected, 'resourceMeta.metadata', safeGet(selected, 'resourceMeta'));

  if (selected.operator === 'isNull' || selected.operator === 'isNotNull') {
    return 'NULL';
  }

  if (field && functionName) {
    switch (functionName) {
      case 'AVG':
      case 'COUNT':
      case 'COUNT_DISTINCT':
      case 'SUM':
        return 'INTEGER';
      // The result has the same type as the field
      case 'MIN':
      case 'MAX':
        break;
      case 'CALENDAR_MONTH':
      case 'CALENDAR_QUARTER':
      case 'CALENDAR_YEAR':
      case 'DAY_IN_MONTH':
      case 'DAY_IN_WEEK':
      case 'DAY_IN_YEAR':
      case 'DAY_ONLY':
      case 'FISCAL_MONTH':
      case 'FISCAL_QUARTER':
      case 'FISCAL_YEAR':
      case 'HOUR_IN_DAY':
      case 'WEEK_IN_MONTH':
      case 'WEEK_IN_YEAR':
        if (selected.resourceType === 'SELECT') {
          return 'DATE_LITERAL';
        }
        return 'INTEGER';
    }
  }

  if (field) {
    switch (field.type) {
      case 'boolean':
        return 'BOOLEAN';
      case 'double':
      case 'currency':
      case 'percent':
        return 'DECIMAL';
      case 'int':
        return 'INTEGER';
      case 'date':
        if (selected.resourceType === 'SELECT') {
          return 'DATE_LITERAL';
        }
        return 'DATE';
      case 'datetime':
        if (selected.resourceType === 'SELECT') {
          return 'DATE_LITERAL';
        }
        return 'DATETIME';
      default:
        return 'STRING';
    }
  }
  return 'STRING';
}

function convertQueryFilterOperator(operator: Maybe<QueryFilterOperator>): Operator {
  switch (operator) {
    case 'eq':
    case 'isNull':
      return '=';
    case 'ne':
    case 'isNotNull':
      return '!=';
    case 'lt':
      return '<';
    case 'lte':
      return '<=';
    case 'gt':
      return '>';
    case 'gte':
      return '>=';
    case 'in':
      return 'IN';
    case 'notIn':
      return 'NOT IN';
    case 'includes':
      return 'INCLUDES';
    case 'excludes':
      return 'EXCLUDES';
    case 'contains':
    case 'doesNotContain':
    case 'startsWith':
    case 'doesNotStartWith':
    case 'endsWith':
    case 'doesNotEndWith':
      return 'LIKE';
    default:
      return '=';
  }
}

/**
 * Generate authentication in the url from a salesforce
 * @param org
 */
export function getOrgUrlParams(org: SalesforceOrgUi, additionalParams: { [param: string]: string } = {}): URLSearchParams {
  return new URLSearchParams({
    ...additionalParams,
    [HTTP.HEADERS.X_SFDC_ID]: org?.uniqueId || '',
  });
}

/**
 * Salesforce reports a scratch org as a sandbox, the only thing that tells them apart is the My Domain host
 * (`*.scratch.my.salesforce.com`)
 */
function isScratchOrgUrl(instanceUrl: Maybe<string>): boolean {
  return !!instanceUrl && /\.scratch\.my\./i.test(instanceUrl);
}

export function getOrgType(org: Maybe<SalesforceOrgUi>): SalesforceOrgUiType | undefined {
  if (org?.uniqueId) {
    if (isScratchOrgUrl(org.instanceUrl)) {
      return 'Scratch';
    }
    if (org.orgIsSandbox) {
      return 'Sandbox';
    }
    return org.orgOrganizationType === 'Developer Edition' ? 'Developer' : 'Production';
  }
  return undefined;
}
// TODO: add support for N date literals
export function getDateLiteralListItems(): ListItem<string, { hasUserInput: boolean }>[] {
  return [
    { id: 'YESTERDAY', label: 'YESTERDAY', value: 'YESTERDAY', meta: { hasUserInput: false } },
    { id: 'TODAY', label: 'TODAY', value: 'TODAY', meta: { hasUserInput: false } },
    { id: 'TOMORROW', label: 'TOMORROW', value: 'TOMORROW', meta: { hasUserInput: false } },
    { id: 'LAST_WEEK', label: 'LAST_WEEK', value: 'LAST_WEEK', meta: { hasUserInput: false } },
    { id: 'THIS_WEEK', label: 'THIS_WEEK', value: 'THIS_WEEK', meta: { hasUserInput: false } },
    { id: 'NEXT_WEEK', label: 'NEXT_WEEK', value: 'NEXT_WEEK', meta: { hasUserInput: false } },
    { id: 'LAST_MONTH', label: 'LAST_MONTH', value: 'LAST_MONTH', meta: { hasUserInput: false } },
    { id: 'THIS_MONTH', label: 'THIS_MONTH', value: 'THIS_MONTH', meta: { hasUserInput: false } },
    { id: 'NEXT_MONTH', label: 'NEXT_MONTH', value: 'NEXT_MONTH', meta: { hasUserInput: false } },
    { id: 'LAST_90_DAYS', label: 'LAST_90_DAYS', value: 'LAST_90_DAYS', meta: { hasUserInput: false } },
    { id: 'NEXT_90_DAYS', label: 'NEXT_90_DAYS', value: 'NEXT_90_DAYS', meta: { hasUserInput: false } },
    // { id: 'LAST_N_DAYS:n', label: 'LAST_N_DAYS:n', value: 'LAST_N_DAYS:n', meta: { hasUserInput: true } },
    // { id: 'NEXT_N_DAYS:n', label: 'NEXT_N_DAYS:n', value: 'NEXT_N_DAYS:n', meta: { hasUserInput: true } },
    // { id: 'NEXT_N_WEEKS:n', label: 'NEXT_N_WEEKS:n', value: 'NEXT_N_WEEKS:n', meta: { hasUserInput: true } },
    // { id: 'LAST_N_WEEKS:n', label: 'LAST_N_WEEKS:n', value: 'LAST_N_WEEKS:n', meta: { hasUserInput: true } },
    // { id: 'NEXT_N_MONTHS:n', label: 'NEXT_N_MONTHS:n', value: 'NEXT_N_MONTHS:n', meta: { hasUserInput: true } },
    // { id: 'LAST_N_MONTHS:n', label: 'LAST_N_MONTHS:n', value: 'LAST_N_MONTHS:n', meta: { hasUserInput: true } },
    { id: 'THIS_QUARTER', label: 'THIS_QUARTER', value: 'THIS_QUARTER', meta: { hasUserInput: false } },
    { id: 'LAST_QUARTER', label: 'LAST_QUARTER', value: 'LAST_QUARTER', meta: { hasUserInput: false } },
    { id: 'NEXT_QUARTER', label: 'NEXT_QUARTER', value: 'NEXT_QUARTER', meta: { hasUserInput: false } },
    // { id: 'NEXT_N_QUARTERS:n', label: 'NEXT_N_QUARTERS:n', value: 'NEXT_N_QUARTERS:n', meta: { hasUserInput: true } },
    // { id: 'LAST_N_QUARTERS:n', label: 'LAST_N_QUARTERS:n', value: 'LAST_N_QUARTERS:n', meta: { hasUserInput: true } },
    { id: 'THIS_YEAR', label: 'THIS_YEAR', value: 'THIS_YEAR', meta: { hasUserInput: false } },
    { id: 'LAST_YEAR', label: 'LAST_YEAR', value: 'LAST_YEAR', meta: { hasUserInput: false } },
    { id: 'NEXT_YEAR', label: 'NEXT_YEAR', value: 'NEXT_YEAR', meta: { hasUserInput: false } },
    // { id: 'NEXT_N_YEARS:n', label: 'NEXT_N_YEARS:n', value: 'NEXT_N_YEARS:n', meta: { hasUserInput: true } },
    // { id: 'LAST_N_YEARS:n', label: 'LAST_N_YEARS:n', value: 'LAST_N_YEARS:n', meta: { hasUserInput: true } },
    { id: 'THIS_FISCAL_QUARTER', label: 'THIS_FISCAL_QUARTER', value: 'THIS_FISCAL_QUARTER', meta: { hasUserInput: false } },
    { id: 'LAST_FISCAL_QUARTER', label: 'LAST_FISCAL_QUARTER', value: 'LAST_FISCAL_QUARTER', meta: { hasUserInput: false } },
    { id: 'NEXT_FISCAL_QUARTER', label: 'NEXT_FISCAL_QUARTER', value: 'NEXT_FISCAL_QUARTER', meta: { hasUserInput: false } },
    // { id: 'NEXT_N_FISCAL_QUARTERS:n', label: 'NEXT_N_FISCAL_QUARTERS:n', value: 'NEXT_N_FISCAL_QUARTERS:n', meta: { hasUserInput: true } },
    // { id: 'LAST_N_FISCAL_QUARTERS:n', label: 'LAST_N_FISCAL_QUARTERS:n', value: 'LAST_N_FISCAL_QUARTERS:n', meta: { hasUserInput: true } },
    { id: 'THIS_FISCAL_YEAR', label: 'THIS_FISCAL_YEAR', value: 'THIS_FISCAL_YEAR', meta: { hasUserInput: false } },
    { id: 'LAST_FISCAL_YEAR', label: 'LAST_FISCAL_YEAR', value: 'LAST_FISCAL_YEAR', meta: { hasUserInput: false } },
    { id: 'NEXT_FISCAL_YEAR', label: 'NEXT_FISCAL_YEAR', value: 'NEXT_FISCAL_YEAR', meta: { hasUserInput: false } },
    // { id: 'NEXT_N_FISCAL_YEARS:n', label: 'NEXT_N_FISCAL_YEARS:n', value: 'NEXT_N_FISCAL_YEARS:n', meta: { hasUserInput: true } },
    // { id: 'LAST_N_FISCAL_YEARS:n', label: 'LAST_N_FISCAL_YEARS:n', value: 'LAST_N_FISCAL_YEARS:n', meta: { hasUserInput: true } },
  ];
}

export const DATE_LITERALS_SET = new Set(getDateLiteralListItems().map((item) => item.value));

export function getBooleanListItems(): ListItem[] {
  return [
    { id: 'TRUE', label: 'True', value: 'True' },
    { id: 'FALSE', label: 'False', value: 'False' },
  ];
}

export function getPicklistListItems(field: Field): ListItem[] {
  return (field.picklistValues || []).map((item) => ({
    id: item.value,
    label: item.label || item.value,
    value: item.value,
  }));
}

/// START ADD ORG ////
let windowRef: Maybe<Window>;
let addOrgCallbackFn: (org: SalesforceOrgUi) => void;
/** Origin of the `/oauth-link/` page that posts the org back, i.e. the server that owns the OAuth flow */
let expectedMessageOrigin: string;

function stopListeningForAddOrg() {
  window.removeEventListener('message', handleWindowEvent);
  windowRef = null;
}

function handleWindowEvent(event: MessageEvent) {
  const org = getOrgFromAddOrgMessage(event, expectedMessageOrigin, windowRef);
  if (!org) {
    return;
  }
  logger.log({ org });
  if (addOrgCallbackFn) {
    addOrgCallbackFn(org);
  }
  windowRef?.close();
  stopListeningForAddOrg();
}

export const addOrg: AddOrgHandlerFn = (options, callback) => {
  const { serverUrl, loginUrl, addLoginTrue, orgGroupId, loginHint } = options;
  addOrgCallbackFn = callback;
  stopListeningForAddOrg();
  const strWindowFeatures = 'toolbar=no, menubar=no, width=1025, height=700';
  const url = new URL(`${serverUrl}/oauth/sfdc/auth`);
  url.searchParams.set('loginUrl', loginUrl);
  url.searchParams.set('clientUrl', document.location.origin);
  if (loginHint) {
    url.searchParams.set('loginHint', loginHint);
  }
  if (addLoginTrue) {
    url.searchParams.set('addLoginParam', 'true');
  }
  if (orgGroupId) {
    url.searchParams.set('orgGroupId', orgGroupId);
  }
  expectedMessageOrigin = url.origin;
  windowRef = window.open(url, 'Add Salesforce Org', strWindowFeatures);
  // Nothing can post a legitimate completion message if the popup was blocked
  if (windowRef) {
    window.addEventListener('message', handleWindowEvent, false);
  }
};
/// END ADD ORG ////

const DEFAULT_INTERVAL_5_SEC = 5000;
const DEFAULT_MAX_ATTEMPTS = 500;
// number of attempts before checking less often
const BACK_OFF_INTERVAL = 25;
/** Consecutive transient failures a status check absorbs before the poll gives up */
const MAX_STATUS_CHECK_ATTEMPTS = 3;

/**
 * Status checks are read-only, so one that fails transiently (a dropped connection to Jetstream or Salesforce) is
 * repeated after the poll interval instead of failing a job that is still running in Salesforce. Only a run of
 * consecutive failures, or one the server rejected outright, ends the poll.
 */
export async function checkStatusWithRetry<T>(checkStatus: () => Promise<T>, retryDelay: number): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await checkStatus();
    } catch (ex) {
      if (attempt >= MAX_STATUS_CHECK_ATTEMPTS || !isTransientRequestFailure(ex)) {
        throw ex;
      }
      logger.warn('[POLL] Status check failed, checking again', { attempt, error: getErrorMessage(ex) });
      await delay(retryDelay);
    }
  }
}

export function checkIfBulkApiJobIsDone(jobInfo: BulkJobWithBatches, totalBatches: number) {
  if (jobInfo.state === 'Failed' || jobInfo.state === 'Aborted') {
    return true;
  }
  return (
    jobInfo.batches.length > 0 &&
    jobInfo.batches.length === totalBatches &&
    jobInfo.batches.every((batch) => batch.state === 'Completed' || batch.state === 'Failed' || batch.state === 'NotProcessed')
  );
}

/**
 * Wait for a deployment to finish. Every deployment Jetstream starts goes through here, so this is also where the
 * org's cached describes and lists of metadata are dropped once the deployment changed the org.
 *
 * @param selectedOrg org that is deployed to
 * @param id
 * @param options Defaults below
 *  includeDetails = false
 *  interval = 2000
 *  maxAttempts = 100
 */
export async function pollMetadataResultsUntilDone(
  selectedOrg: SalesforceOrgUi,
  id: string,
  options?: { includeDetails?: boolean; interval?: number; maxAttempts?: number; onChecked?: (deployResults: DeployResult) => void },
) {
  let { includeDetails, interval, maxAttempts, onChecked } = options || {};
  includeDetails = includeDetails || false;
  interval = interval || DEFAULT_INTERVAL_5_SEC;
  maxAttempts = maxAttempts || DEFAULT_MAX_ATTEMPTS;
  onChecked = isFunction(onChecked) ? onChecked : NOOP;

  let attempts = 0;
  let done = false;
  let deployResults: DeployResult = {} as DeployResult;
  while (!done && attempts <= maxAttempts) {
    await delay(interval);
    deployResults = await checkStatusWithRetry(() => checkMetadataResults(selectedOrg, id, includeDetails), interval);
    logger.log({ deployResults });
    done = deployResults.done;
    if (done && !deployResults.checkOnly && (deployResults.status === 'Succeeded' || deployResults.status === 'SucceededPartial')) {
      // One at a time, each of these reads and then replaces the cache of the org
      await invalidateListMetadataCache(selectedOrg);
      await invalidateDescribeCache(selectedOrg);
    }
    onChecked(deployResults);
    attempts++;
    // back off checking if it is taking a long time
    if (attempts % BACK_OFF_INTERVAL === 0) {
      interval += DEFAULT_INTERVAL_5_SEC;
    }
  }
  if (!done) {
    throw new Error('Timed out while checking for metadata results, check Salesforce for results.');
  }
  return deployResults;
}

/**
 *
 * @param selectedOrg
 * @param id
 * @param options
 * @returns
 */
export async function pollRetrieveMetadataResultsUntilDone(
  selectedOrg: SalesforceOrgUi,
  id: string,
  options?: { interval?: number; maxAttempts?: number; onChecked?: (retrieveResults: RetrieveResult) => void; isCanceled?: () => boolean },
) {
  let { interval, maxAttempts, onChecked } = options || {};
  interval = interval || DEFAULT_INTERVAL_5_SEC;
  maxAttempts = maxAttempts || DEFAULT_MAX_ATTEMPTS;
  onChecked = isFunction(onChecked) ? onChecked : NOOP;
  const isCanceled = options?.isCanceled || (() => false);

  let attempts = 0;
  let done = false;
  let retrieveResults: RetrieveResult = {} as RetrieveResult;
  while (!done && attempts <= maxAttempts) {
    await delay(interval);
    if (isCanceled && isCanceled()) {
      throw new Error(JOB_CANCELED_ERROR_MESSAGE);
    }
    retrieveResults = await checkStatusWithRetry(() => checkMetadataRetrieveResults(selectedOrg, id), interval);
    logger.log({ retrieveResults });
    onChecked(retrieveResults);
    done = retrieveResults.done;
    attempts++;
    // back off checking if it is taking a long time
    if (attempts % BACK_OFF_INTERVAL === 0) {
      interval += DEFAULT_INTERVAL_5_SEC;
    }
    if (isCanceled && isCanceled()) {
      throw new Error(JOB_CANCELED_ERROR_MESSAGE);
    }
  }
  if (!done) {
    throw new Error('Timed out while checking for metadata results, check Salesforce for results.');
  }
  return retrieveResults;
}

export async function pollBulkApiJobUntilDone(
  selectedOrg: SalesforceOrgUi,
  jobInfo: BulkJobWithBatches,
  totalBatches: number,
  options?: {
    interval?: number;
    maxAttempts?: number;
    onChecked?: (jobInfo: BulkJobWithBatches) => void;
    isCanceled?: () => boolean;
  },
): Promise<BulkJobWithBatches> {
  let { interval, maxAttempts, onChecked } = options || {};
  interval = interval || DEFAULT_INTERVAL_5_SEC;
  maxAttempts = maxAttempts || DEFAULT_MAX_ATTEMPTS;
  onChecked = isFunction(onChecked) ? onChecked : NOOP;
  const isCanceled = options?.isCanceled || (() => false);

  let attempts = 0;
  let done = false;
  let jobInfoWithBatches: BulkJobWithBatches = jobInfo;
  while (!done && attempts <= maxAttempts) {
    await delay(interval);
    if (isCanceled()) {
      throw new Error(JOB_CANCELED_ERROR_MESSAGE);
    }

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    jobInfoWithBatches = await checkStatusWithRetry(() => bulkApiGetJob(selectedOrg, jobInfo.id!), interval);
    if (isCanceled()) {
      throw new Error(JOB_CANCELED_ERROR_MESSAGE);
    }

    logger.log({ jobInfoWithBatches });
    onChecked(jobInfoWithBatches);
    done = checkIfBulkApiJobIsDone(jobInfoWithBatches, totalBatches);
    attempts++;
    // back off checking if it is taking a long time
    if (attempts % BACK_OFF_INTERVAL === 0) {
      interval += DEFAULT_INTERVAL_5_SEC;
    }
  }
  if (!done) {
    throw new Error('Timed out while waiting for the job to finish, check Salesforce for results.');
  }
  return jobInfoWithBatches;
}

/**
 * Retrieve and deploy to second org once results are ready
 *
 * `isCanceled` stops the process before the deployment is submitted. It has no effect once Salesforce has accepted the
 * deployment, in which case this resolves so that the caller can track it.
 * @param selectedOrg
 * @param targetOrg
 * @param id
 * @param options
 */
export async function pollAndDeployMetadataResultsWhenReady(
  selectedOrg: SalesforceOrgUi,
  targetOrg: SalesforceOrgUi,
  id: string,
  options?: {
    interval?: number;
    maxAttempts?: number;
    deployOptions: DeployOptions;
    changesetName?: string;
    replacementPackageXml?: string;
    onChecked?: (retrieveResults: { type: 'deploy' | 'retrieve'; results: RetrieveResult; zipFile?: string }) => void;
    isCanceled?: () => boolean;
  },
) {
  // eslint-disable-next-line prefer-const
  let { interval, maxAttempts, deployOptions, replacementPackageXml, changesetName, onChecked } = options || {};
  interval = interval || DEFAULT_INTERVAL_5_SEC;
  maxAttempts = maxAttempts || DEFAULT_MAX_ATTEMPTS;
  onChecked = isFunction(onChecked) ? onChecked : NOOP;

  let attempts = 0;
  let done = false;
  let retrieveResults: { type: 'deploy' | 'retrieve'; results: RetrieveResult; zipFile?: string } | undefined = undefined;
  while (!done && attempts <= maxAttempts) {
    await delay(interval);
    if (options?.isCanceled?.()) {
      throw new Error(JOB_CANCELED_ERROR_MESSAGE);
    }
    retrieveResults = await checkMetadataRetrieveResultsAndDeployToTarget(selectedOrg, targetOrg, {
      id,
      deployOptions,
      replacementPackageXml,
      changesetName,
    });
    logger.log({ retrieveResults });
    onChecked(retrieveResults);
    done = retrieveResults.type === 'deploy';
    attempts++;
    if (attempts % BACK_OFF_INTERVAL === 0) {
      interval += DEFAULT_INTERVAL_5_SEC;
    }
  }
  if (!done || !retrieveResults) {
    throw new Error('Timed out while checking for metadata results, check Salesforce for results.');
  }
  return retrieveResults;
}

/**
 * Read file in browser using FileReader
 *
 * `text` reads the bytes and decodes them with {@link decodeTextFile} instead of `readAsText`, which decodes
 * everything without a byte-order mark as UTF-8 and so turned Excel's Windows-1252 csv files into "Caf�".
 */
export function readFile(file: File, type: 'array_buffer'): Promise<ArrayBuffer>;
export function readFile(file: File, type: 'text' | 'data_url'): Promise<string>;
export function readFile(file: File, type: 'text' | 'array_buffer' | 'data_url' = 'text'): Promise<string | ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    if (type === 'data_url') {
      reader.readAsDataURL(file);
    } else {
      reader.readAsArrayBuffer(file);
    }
    reader.onload = (_event: ProgressEvent<FileReader>) => {
      const result = reader.result || '';
      if (type === 'text' && result instanceof ArrayBuffer) {
        // An error thrown from an event handler is not seen by the promise, which would then never settle
        try {
          resolve(decodeTextFile(result));
        } catch (ex) {
          logger.error('Unable to decode file', ex);
          reject(new Error('This file could not be read. It may be too large to open in the browser.'));
        }
        return;
      }
      resolve(result);
    };
    reader.onabort = (event: ProgressEvent<FileReader>) => {
      logger.log('onabort', { event });
      reject(new Error('Reading the file was aborted'));
    };
    reader.onerror = (event: ProgressEvent<FileReader>) => {
      logger.log('onerror', { event });
      reject(reader.error);
    };
  });
}

/**
 * Convert a binary string (each char code is one byte, e.g. a gapi client response body) to the bytes it stands for.
 */
export function binaryStringToBytes(content: string): Uint8Array {
  const bytes = new Uint8Array(content.length);
  for (let i = 0; i < content.length; i++) {
    bytes[i] = content.charCodeAt(i) & 0xff;
  }
  return bytes;
}

function parseCsvContent(
  content: string,
  options: { isPasteFromClipboard?: boolean; extension?: string },
): { data: any[]; headers: string[]; errors: string[] } {
  let csvResult = parseCsv(content, {
    delimiter: options.isPasteFromClipboard ? undefined : detectDelimiter(options.extension),
    header: true,
    skipEmptyLines: true,
  });
  // Check if it is likely an incorrect delimiter was used and re-parse file with auto-detect delimiter
  if (
    Array.isArray(csvResult.meta.fields) &&
    csvResult.meta.fields.length === 1 &&
    ((csvResult.meta.fields[0].includes(',') && csvResult.meta.delimiter === ';') ||
      (csvResult.meta.fields[0].includes(';') && csvResult.meta.delimiter === ','))
  ) {
    csvResult = parseCsv(content, {
      header: true,
      skipEmptyLines: true,
    });
  }
  return {
    data: csvResult.data,
    headers: Array.from(new Set(csvResult.meta.fields)), // remove duplicates, if any
    errors: csvResult.errors.map((error) => (error.row ? `Row ${error.row}: ${error.message}` : error.message)),
  };
}

export interface ParsedFile {
  data: any[];
  headers: string[];
  errors: string[];
  /** Workbook columns left out because their header cell was blank even though they held data - worth telling the user */
  skippedColumnCount?: number;
}

/**
 * Parse file
 * Supported Types: CSV / TSV / XLSX / JSON
 *
 * Bytes are sniffed first: a workbook goes to the spreadsheet engine, text that arrived as bytes (an Electron
 * open-with .csv, a Drive download) goes to papaparse, and anything else (a password-protected workbook, a legacy
 * .xls, .ods, .xlsb) throws an XlsxError whose message tells the user what to do. With the `simple-excel-engine`
 * flag off, the bytes that are not text go to SheetJS, which still opens the legacy formats.
 *
 * @param content string | ArrayBuffer | Uint8Array | Blob
 * @param options - If onParsedMultipleWorkbooks is provided, then this is called to ask the user which worksheet to use
 */
export async function parseFile(
  content: string | ArrayBuffer | Uint8Array | Blob,
  options?: {
    onParsedMultipleWorkbooks?: (worksheets: string[]) => Promise<string>;
    isPasteFromClipboard?: boolean;
    extension?: string;
  },
): Promise<ParsedFile> {
  options = options || {};
  const isJsonExtension = options.extension === INPUT_ACCEPT_FILETYPES.JSON;
  if (isString(content)) {
    return isJsonExtension ? parseJson(content) : parseCsvContent(content, options);
  }

  // Checked by what the value is not, since an ArrayBuffer from another realm (an iframe, a test environment) fails `instanceof`
  const source: Uint8Array | Blob = content instanceof Blob || ArrayBuffer.isView(content) ? content : new Uint8Array(content);
  const head = source instanceof Blob ? new Uint8Array(await source.slice(0, SNIFF_BYTES).arrayBuffer()) : source.subarray(0, SNIFF_BYTES);
  const kind = sniff(head);
  const encoding = textEncodingFromBom(head);
  // FileSelector reads .json as text, but bytes can arrive from Google Drive, where a workbook can be named anything -
  // a workbook has to reach the engine whatever it is called, so the name only decides for bytes that are not one
  if (isJsonExtension && !BINARY_WORKBOOK_KINDS.has(kind)) {
    return parseJson(await bytesToText(source));
  }
  // Bytes are text when they look like it, when a UTF-16 byte-order mark says so (Excel's "Unicode Text" save, which
  // the sniffer cannot read), or when the file was picked as a csv/tsv and the bytes are not a workbook's (an empty
  // file included) - a workbook renamed to .csv has to reach the engine so the user is told what the file really is
  const looksLikeText =
    kind === 'text' ||
    encoding !== 'utf-8' ||
    (!BINARY_WORKBOOK_KINDS.has(kind) && TEXT_EXTENSIONS.has(normalizeExtension(options.extension)));
  if (looksLikeText) {
    return parseCsvContent(await bytesToText(source), options);
  }
  return parseWorkbook(source, options);
}

const TEXT_EXTENSIONS = new Set(['.csv', '.tsv', '.txt']);

/** Bytes that are a workbook however the file was named: an OOXML zip, or the CFB container of a legacy/encrypted one */
const BINARY_WORKBOOK_KINDS = new Set<SimpleExcel.SniffResult>(['zip', 'cfb-encrypted', 'cfb-legacy']);

function normalizeExtension(extension: string | undefined): string {
  if (!extension) {
    return '';
  }
  const lower = extension.toLowerCase();
  return lower.startsWith('.') ? lower : `.${lower}`;
}

function textEncodingFromBom(head: Uint8Array): 'utf-8' | 'utf-16le' | 'utf-16be' {
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) {
    return 'utf-16le';
  }
  if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) {
    return 'utf-16be';
  }
  return 'utf-8';
}

/** Text that arrived as bytes is decoded exactly like a text file picked from disk, see `decodeTextFile` */
async function bytesToText(content: Uint8Array | Blob): Promise<string> {
  return decodeTextFile(content instanceof Blob ? await content.arrayBuffer() : content);
}

// The engine's verdicts on what a file is, which the user fixes by saving the file differently - not engine failures
const EXPECTED_READ_ERROR_CODES = new Set<SimpleExcel.XlsxErrorCode>(['NOT_XLSX', 'ENCRYPTED', 'LEGACY_XLS', 'XLSB', 'ODS']);

/**
 * A sheet whose declared size is over the engine's inflate cap: an honest, very large file rather than a zip bomb, even
 * though the engine raises both as `ZIP_BOMB`. Only the declared-size check carries `maxInflatedBytes` in its detail;
 * a part that inflates past what it declares (a malformed or hostile file) does not.
 */
export function isSheetTooLargeError(error: unknown): error is SimpleExcel.XlsxError {
  return isXlsxError(error) && error.code === 'ZIP_BOMB' && typeof error.detail?.maxInflatedBytes === 'number';
}

/**
 * Reports a workbook that could not be read, unless the engine refused it for a reason the user already sees and can
 * act on. Without this the only signal that a real file broke the reader would be a support ticket.
 */
export function reportSpreadsheetReadError(error: unknown, details: Record<string, unknown> = {}): void {
  const code = isXlsxError(error) ? error.code : undefined;
  if ((code && EXPECTED_READ_ERROR_CODES.has(code)) || isSheetTooLargeError(error)) {
    return;
  }
  tracker.error('Spreadsheet import failed', error, { ...details, spreadsheetErrorCode: code });
}

function getSourceByteLength(source: SimpleExcel.SourceInput): number | undefined {
  if (source instanceof Blob) {
    return source.size;
  }
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
    return source.byteLength;
  }
  return undefined;
}

/**
 * Parse the first worksheet (or the one the user picks) into records, the way the load flows expect them:
 * every cell is a string, number, boolean or Date, absent cells are '', blank rows are skipped, error cells are ''.
 */
export async function parseWorkbook(
  source: SimpleExcel.SourceInput,
  options?: {
    onParsedMultipleWorkbooks?: (worksheets: string[]) => Promise<string>;
  },
): Promise<ParsedFile> {
  if (!isSimpleExcelEngineEnabled()) {
    const { parseWorkbookLegacy } = await loadLegacySpreadsheetEngine();
    return parseWorkbookLegacy(source, options);
  }
  const byteLength = getSourceByteLength(source);
  // Columns right of the last header never reach the records, so the reader only reports how many held a value
  let columnsBeyondHeaderCount = 0;
  const workbook = await openWorkbookForImport(source, {
    onWarning: ({ code, detail }) => {
      if (code === 'DATA_BEYOND_HEADER' && typeof detail?.columnCount === 'number') {
        columnsBeyondHeaderCount = detail.columnCount;
      }
    },
  }).catch((ex) => {
    reportSpreadsheetReadError(ex, { operation: 'open', byteLength });
    throw ex;
  });
  try {
    // Listing sheets parses no sheet XML, so the picker is free even on a very large file
    const sheetNames = workbook.sheets.filter(({ kind }) => kind === 'worksheet').map(({ name }) => name);
    if (sheetNames.length === 0) {
      return { data: [], headers: [], errors: [] };
    }
    let selectedSheet = sheetNames[0];
    if (sheetNames.length > 1 && typeof options?.onParsedMultipleWorkbooks === 'function') {
      const sheetName = await options.onParsedMultipleWorkbooks(sheetNames);
      if (sheetNames.includes(sheetName)) {
        selectedSheet = sheetName;
      }
    }
    const { rows, headers: sheetHeaders } = await workbook
      .sheet(selectedSheet)
      .toObjects()
      .catch((ex) => {
        reportSpreadsheetReadError(ex, { operation: 'read-sheet', byteLength, sheetCount: sheetNames.length });
        throw ex;
      });
    const { data, headers, skippedColumnCount } = dropBlankHeaderColumns(rows, sheetHeaders);
    // Rows without a single named column is what a misread looks like (the header row not found, or every string
    // read as blank): the user sees an empty file with no error, so the tracker is the only place it can surface
    if (headers.length === 0 && data.length > 0) {
      tracker.warn('Spreadsheet import found rows but no headers', { byteLength, rowCount: data.length, sheetCount: sheetNames.length });
    }
    return { data, headers, errors: [], skippedColumnCount: skippedColumnCount + columnsBeyondHeaderCount };
  } finally {
    await workbook.close();
  }
}

// The reader names a column whose header cell is absent `__EMPTY`, `__EMPTY_1`, ... (the SheetJS convention), and one
// whose header cell holds an empty string ''
const BLANK_HEADER_NAME = /^(__EMPTY(_\d+)?)?$/;

function isBlankCellValue(value: unknown): boolean {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

/**
 * Columns with a blank header cannot be mapped to a field, so they are dropped rather than offered as `__EMPTY`.
 * The dropped columns that held data are counted, so the user can be told part of their file was left out; a blank
 * column that only carries formatting is not worth a mention.
 */
function dropBlankHeaderColumns(
  rows: Record<string, unknown>[],
  headers: string[],
): { data: Record<string, unknown>[]; headers: string[]; skippedColumnCount: number } {
  const blankHeaders = headers.filter((header) => BLANK_HEADER_NAME.test(header));
  if (blankHeaders.length === 0) {
    return { data: rows, headers, skippedColumnCount: 0 };
  }
  const namedHeaders = headers.filter((header) => !BLANK_HEADER_NAME.test(header));
  return {
    data: rows.map((row) => Object.fromEntries(namedHeaders.map((header) => [header, row[header]]))),
    headers: namedHeaders,
    skippedColumnCount: blankHeaders.filter((header) => rows.some((row) => !isBlankCellValue(row[header]))).length,
  };
}

/** Tells the user which part of their file a load will leave out, for a `ParsedFile.skippedColumnCount` above zero */
export function getSkippedColumnsMessage(skippedColumnCount: number): string {
  const isOne = skippedColumnCount === 1;
  return `${formatNumber(skippedColumnCount)} ${isOne ? 'column has' : 'columns have'} data but no header and ${
    isOne ? 'was' : 'were'
  } skipped. Add a header in your file to load ${isOne ? 'it' : 'them'}.`;
}

/**
 * Filters out entries that are either:
 *  - not plain objects (null, undefined, primitives), or
 *  - objects where every value is null, undefined, empty string, or whitespace-only.
 * Returns the filtered data and the count of removed entries.
 */
export function removeEmptyRows(data: any[]): { data: any[]; removedCount: number } {
  const filtered = data.filter((row) => {
    if (row == null || typeof row !== 'object') {
      return false;
    }
    return Object.values(row).some((value) => {
      if (value == null) {
        return false;
      }
      if (typeof value === 'string') {
        return value.trim() !== '';
      }
      return true;
    });
  });
  return { data: filtered, removedCount: data.length - filtered.length };
}

export function generateCsv(data: any[], options: UnparseConfig = {}): string {
  options = options || {};
  options.newline = options.newline || '\n';
  if (!options.delimiter) {
    options.delimiter = detectDelimiter();
  }
  return unparseCsv(data, options);
}

function detectDelimiter(extension?: string): string {
  if (extension === INPUT_ACCEPT_FILETYPES.TSV) {
    return '\t';
  }
  let delimiter = ',';
  try {
    // determine if delimiter is the same as the decimal symbol in current locale
    // if so, change delimiter to ;
    if (delimiter === (1.1).toLocaleString(navigator.language).substring(1, 2)) {
      delimiter = ';';
    }
  } catch (ex) {
    logger.warn('[ERROR] Error detecting CSV delimiter', ex);
  }
  return delimiter;
}

/**
 * Convert a date or ISO date string to a string in the users locale
 * If options (Intl.DateTimeFormatOptions) is provided, that will be used
 * otherwise `toLocaleString()` is used as a fallback
 *
 * @param dateOrIsoDateString
 * @param options
 * @returns
 */
export function convertDateToLocale(dateOrIsoDateString: string | Date, options?: Intl.DateTimeFormatOptions): string | undefined {
  if (!dateOrIsoDateString) {
    return undefined;
  }
  const date = dateOrIsoDateString instanceof Date ? dateOrIsoDateString : parseISO(dateOrIsoDateString);
  if (!options) {
    return date.toLocaleString();
  } else {
    return new Intl.DateTimeFormat(navigator.language, options).format(date);
  }
}

export function detectDateFormatForLocale() {
  try {
    const locale = navigator.language || 'en-US';
    const testDate = new Date(2021, 11, 24); // December 24, 2021
    const formattedDate = new Intl.DateTimeFormat(locale).format(testDate);

    if (formattedDate.startsWith('12')) {
      return DATE_FORMATS.MM_DD_YYYY;
    } else if (formattedDate.startsWith('24')) {
      return DATE_FORMATS.DD_MM_YYYY;
    } else if (formattedDate.startsWith('2021')) {
      return DATE_FORMATS.YYYY_MM_DD;
    }
  } catch (ex) {
    logger.warn(`[ERROR] Exception detecting date format`, getErrorMessage(ex));
  }

  logger.warn(`[ERROR] Falling back to ${DATE_FORMATS.MM_DD_YYYY}`);
  return DATE_FORMATS.MM_DD_YYYY;
}

export function convertArrayOfObjectToArrayOfArray(data: any[], headers?: string[]): any[][] {
  if (!data || !data.length) {
    return [];
  }
  headers = headers || Object.keys(data[0]) || [];
  return [headers].concat(data.map((row) => headers?.map((header) => row[header]) || []));
}

export function getValueForExcel(value: unknown) {
  if (isNil(value)) {
    value = '';
  } else if (isString(value)) {
    if (value.includes('\n') || value.includes('\t') || value.includes('"')) {
      value = `"${value.replace(REGEX.QUOTE, '""')}"`;
    } else if (value.startsWith('+')) {
      value = `'${value}`;
    }
  } else if (typeof value === 'object') {
    value = JSON.stringify(value);
  }
  return value;
}

/**
 * Copy an object into a string that is spreadsheet compatible for pasting
 *
 * @param data
 * @param fields
 */
export function transformTabularDataToExcelStr<T = Record<string, unknown>>(
  data: Maybe<T>[],
  fields?: Maybe<string[]>,
  includeHeader = true,
): string {
  if (!Array.isArray(data) || data.length === 0) {
    return '';
  }
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  fields = fields || Object.keys(data[0]!) || [];

  // turn each row into \t delimited string, then combine each row into a string delimited by \n
  let output: string = data
    .map((row) =>
      fields
        ?.map((field) => {
          return getValueForExcel((row as Record<string, unknown>)?.[field]);
        })
        .join('\t'),
    )
    .join('\n');

  if (includeHeader) {
    output = `${fields.map(getValueForExcel).join('\t')}\n${output}`;
  }

  return output;
}

/**
 * Same as transformTabularDataToExcelStr but returns as HTML table
 * This can be pasted into spreadsheet programs like Excel with better formatting
 *
 * @param data
 * @param fields
 * @param includeHeader
 * @returns
 */
export function transformTabularDataToHtml<T = unknown>(data: T[], fields?: Maybe<string[]>, includeHeader = true): string {
  if (!Array.isArray(data) || data.length === 0) {
    return '';
  }
  if (!fields) {
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    fields = Object.keys(data[0]!);
  }

  // turn each row into \t delimited string, then combine each row into a string delimited by \n
  let output: string = data
    .map((row) => `<tr>${fields?.map((field) => `<td>${escapeHtml((row as Record<string, string>)[field])}</td>`).join('')}</tr>`)
    .join('');

  if (includeHeader) {
    output = `<tr>${fields.map((field) => `<th>${escapeHtml(field)}</th>`).join('')}</tr>${output}`;
  }

  return `<table>${output}</table>`;
}

export function isErrorResponse(value: Maybe<RecordResult>): value is ErrorResult {
  return !value?.success;
}

/**
 * https://stackoverflow.com/questions/6234773/can-i-escape-html-special-chars-in-javascript
 */
export function escapeHtml(value = '') {
  try {
    if (isNil(value)) {
      value = '';
    }
    if (typeof value === 'object') {
      value = JSON.stringify(value);
    }
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  } catch {
    return value;
  }
}

// https://github.com/salesforce/design-system-react/blob/master/utilities/menu-item-select-scroll.js
/* Copyright (c) 2015-present, salesforce.com, inc. All rights reserved */
export function menuItemSelectScroll({
  container,
  focusedIndex,
  itemTag = 'li',
  scrollPadding = 4,
}: {
  container: HTMLElement;
  focusedIndex: number;
  itemTag?: string;
  scrollPadding?: number;
}) {
  try {
    const domItem: HTMLLIElement | null = container.querySelector(`${itemTag}:nth-child(${focusedIndex + 1})`);

    if (domItem) {
      if (domItem.offsetHeight - container.scrollTop + domItem.offsetTop >= container.offsetHeight) {
        container.scrollTop = domItem.offsetHeight + domItem.offsetTop - container.offsetHeight + scrollPadding;
      } else if (domItem.offsetTop <= container.scrollTop) {
        container.scrollTop = domItem.offsetTop - scrollPadding;
      }
    }
  } catch {
    // ignore errors
  }
}

export function isPermissionSetWithProfile(value: PermissionSetRecord): value is PermissionSetWithProfileRecord {
  return value.IsOwnedByProfile;
}

/** Namespaces Salesforce uses for the permission sets it provides itself, as opposed to an installed package. */
const SALESFORCE_PERMISSION_SET_NAMESPACES = new Set(['force', 'sfdcInternalInt']);

/**
 * A permission set installed from a managed package or provided by Salesforce (e.g. "Sales Cloud User").
 * Salesforce rejects any change to its permissions, so Jetstream can show it but never edit it.
 *
 * A permission set in the org's own namespace is a package the org publishes, not one it installed - it stays
 * editable and is treated like any other permission set. Salesforce namespaces are case-insensitive.
 */
export function isManagedPermissionSet(record: Maybe<PermissionSetRecord>, orgNamespacePrefix: Maybe<string>): boolean {
  if (isSalesforceProvidedPermissionSet(record)) {
    return true;
  }
  if (!record?.NamespacePrefix) {
    return false;
  }
  return record.NamespacePrefix.toLowerCase() !== orgNamespacePrefix?.toLowerCase();
}

/**
 * A standard permission set Salesforce provides (e.g. "Sales Cloud User"), rather than one from an installed package.
 * The `Standard` type is checked on its own so a standard permission set is never treated as editable, even without
 * a Salesforce namespace.
 */
export function isSalesforceProvidedPermissionSet(record: Maybe<PermissionSetRecord>): boolean {
  if (!record) {
    return false;
  }
  return record.Type === 'Standard' || (!!record.NamespacePrefix && SALESFORCE_PERMISSION_SET_NAMESPACES.has(record.NamespacePrefix));
}

/**
 * Session-based permission sets Salesforce creates for its own integration users (e.g. `C2CMcpServicePermSet`).
 * They are never useful to compare against and would bury the real managed permission sets, so they are hidden.
 */
export function isSalesforceInternalPermissionSet(record: PermissionSetRecord): boolean {
  return record.Type === 'Session' && isSalesforceProvidedPermissionSet(record);
}

/** Where a managed permission set came from, phrased to follow "Provided by" in tooltips. */
export function getManagedPermissionSetSource(record: Maybe<PermissionSetRecord>): string {
  return isSalesforceProvidedPermissionSet(record) ? 'Salesforce' : `the ${record?.NamespacePrefix} managed package`;
}

/**
 * Returns a reducer function for useReducers that can be used for fetch actions
 * Nested function allows type safety, otherwise generic would not be able to be specified un useReducer
 */
export function useReducerFetchFn<T>() {
  function reducer(state: UseReducerFetchState<T>, action: UseReducerFetchAction<T>): UseReducerFetchState<T> {
    switch (action.type) {
      case 'REQUEST':
        // data is only overwritten if provided
        return isUndefined(action.payload)
          ? { ...state, hasLoaded: true, loading: true, hasError: false, errorMessage: null }
          : { ...state, hasLoaded: true, loading: true, hasError: false, errorMessage: null, data: action.payload };
      case 'SUCCESS':
        return { ...state, loading: false, data: action.payload };
      case 'ERROR':
        return {
          ...state,
          loading: false,
          hasError: true,
          errorMessage: action.payload?.errorMessage,
          data: action.payload?.data ?? state.data,
        };
      default:
        throw new Error('Invalid action');
    }
  }
  return reducer;
}

const is15or18Digits = /[a-z0-9]{15}|[a-z0-9]{18}/i;
const is18Digits = /[a-z0-9]{18}/i;

/**
 * Validate if a string is a valid salesforce id
 * https://gist.github.com/step307/3d265b7c7cb4eccdf0cf55a68c9cfefa
 */
export function isValidSalesforceRecordId(recordId?: string, allow15Char = true): boolean {
  const regex = allow15Char ? is15or18Digits : is18Digits;
  if (!recordId || !regex.test(recordId)) {
    return false;
  }
  if (recordId.length === 15 && allow15Char) {
    // no way to completely validate this
    return true;
  }
  const upperCaseToBit = (char: string) => (char.match(/[A-Z]/) ? '1' : '0');
  const binaryToSymbol = (digit: number) => (digit <= 25 ? String.fromCharCode(digit + 65) : String.fromCharCode(digit - 26 + 48));

  const parts = [
    recordId.slice(0, 5).split('').reverse().map(upperCaseToBit).join(''),
    recordId.slice(5, 10).split('').reverse().map(upperCaseToBit).join(''),
    recordId.slice(10, 15).split('').reverse().map(upperCaseToBit).join(''),
  ];

  const check = parts.map((str) => binaryToSymbol(parseInt(str, 2))).join('');

  return check === recordId.slice(-3);
}

/**
 * Convert Salesforce 15 digit id to 18 digit id
 * If value is not in correct format, return original value
 * https://github.com/mslabina/sf15to18/blob/master/sf15to18.js
 */
export function convertId15To18(id: string): string {
  if (!id || !isString(id) || id.length !== 15) {
    return id;
  }

  // Generate three last digits of the id
  for (let i = 0; i < 3; i++) {
    let f = 0;

    // For every 5-digit block of the given id
    for (let j = 0; j < 5; j++) {
      // Assign the j-th chracter of the i-th 5-digit block to c
      const char = id.charAt(i * 5 + j);

      // Check if c is an uppercase letter
      if (char >= 'A' && char <= 'Z') {
        // Set a 1 at the character's position in the reversed segment
        f += 1 << j;
      }
    }

    // Add the calculated character for the current block to the id
    id += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'.charAt(f);
  }

  return id;
}

/**
 * Salesforce pages are full of inline `onclick=`/`onload=` attributes and `<script>` blocks. `DOMParser` never runs
 * them, but the browser still reports each one as a CSP violation, so they are removed before parsing.
 */
export function removeInlineScriptFromHtml(html: string): string {
  // Repeat until stable so removing one match cannot splice the surrounding text into a new one (e.g. `<scr<script></script>ipt>`)
  let previous: string;
  let sanitized = html;
  do {
    previous = sanitized;
    sanitized = removeInlineHandlerAttributes(removeScriptBlocks(sanitized));
  } while (sanitized !== previous);
  return sanitized;
}

/** Drops ` onclick="..."`-style attributes (double-quoted, single-quoted or bare values) by slicing around each match. */
function removeInlineHandlerAttributes(html: string): string {
  const inlineHandler = /\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
  let result = '';
  let position = 0;
  for (const { index, 0: matchedText } of html.matchAll(inlineHandler)) {
    result += html.slice(position, index);
    position = index + matchedText.length;
  }
  return result + html.slice(position);
}

/**
 * Cuts each `<script ...>...</script ...>` block out with index lookups rather than a regular expression, so the work stays linear
 * however many `<script` or `</script` fragments the input repeats. An unterminated block is removed through the end of the input,
 * matching how a browser treats it.
 */
function removeScriptBlocks(html: string): string {
  // ASCII-only lowercasing keeps every index aligned with `html` (`toLowerCase` can change the length of non-ASCII text)
  const lowerCased = html.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
  let result = '';
  let position = 0;

  while (position < html.length) {
    const blockStart = indexOfScriptOpenTag(lowerCased, position);
    if (blockStart === -1) {
      result += html.slice(position);
      break;
    }
    result += html.slice(position, blockStart);

    const closeTagStart = lowerCased.indexOf('</script', blockStart);
    const closeTagEnd = closeTagStart === -1 ? -1 : lowerCased.indexOf('>', closeTagStart);
    if (closeTagEnd === -1) {
      break;
    }
    position = closeTagEnd + 1;
  }
  return result;
}

/** Finds `<script` as a whole tag name, so `<scripted>` and similar custom elements are left alone. */
function indexOfScriptOpenTag(lowerCasedHtml: string, fromIndex: number): number {
  let index = lowerCasedHtml.indexOf('<script', fromIndex);
  while (index !== -1 && /[a-z0-9-]/.test(lowerCasedHtml.charAt(index + '<script'.length))) {
    index = lowerCasedHtml.indexOf('<script', index + 1);
  }
  return index;
}

/**
 * Parse changesets from changeset page in Salesforce, use anonymous apex to parse the page
 *
 * This is pretty sketchy, but Salesforce has not updated their changeset page in forever, so should generally be mostly safe
 *
 * Inspired by {@link https://salesforce.stackexchange.com/questions/253434/how-can-i-get-a-list-of-the-current-changeset-names}
 *
 * @param org
 * @returns
 */
export async function getChangesetsFromDomParse(org: SalesforceOrgUi) {
  const apex = `
    System.debug(new PageReference('/changemgmt/listOutboundChangeSet.apexp').getContent().toString());
  `;
  const { debugLog } = await anonymousApex(org, apex, 'DEBUG');

  const htmlDocument = debugLog.substring(debugLog.indexOf('<html'), debugLog.indexOf('</html>') + '</html>'.length);

  const dom = new DOMParser().parseFromString(removeInlineScriptFromHtml(htmlDocument), 'text/html');
  const changesetTable = dom.querySelectorAll('.pbBody table table tbody > tr');

  const changesets: ChangeSet[] = Array.from(changesetTable)
    .map((row) => ({
      link: row.children[1].children[0].getAttribute('href') || '',
      name: row.children[1].textContent?.replace('\n', '').trim() || '',
      description: row.children[2].textContent?.replace('\n', '').trim() || null,
      status: row.children[3].textContent?.replace('\n', '').trim() as 'Open' | 'Closed',
      modifiedBy: row.children[4].textContent?.replace('\n', '').trim() || '',
      modifiedDate: row.children[5].textContent?.replace('\n', '').trim() || '',
    }))
    .filter((item) => item.status === 'Open');

  return changesets;
}

/**
 * Gets map of list items by id
 * recursively traverses child items
 */
export function getFlattenedListItemsById(items: ListItem[], output: Record<string, ListItem> = {}): Record<string, ListItem> {
  items.forEach((item) => {
    output[item.id] = item;
    if (Array.isArray(item.childItems)) {
      getFlattenedListItemsById(item.childItems, output);
    }
  });
  return output;
}

/**
 * Attach freshly loaded children to one item in a drill-in tree.
 *
 * Walks to the item instead of round-tripping the whole tree through
 * `getFlattenedListItemsById` → `unFlattenedListItemsById`. That round trip keys every item by `id`,
 * which is lossy once a polymorphic relationship is involved: each target object hangs its own copy of
 * a shared field off the same SOQL path (`Owner.Name` under both `Owner::User` and `Owner::Group`), so
 * the map collapses the two and the rebuild re-nests the survivor under a single parent — silently
 * dropping that field from the other target's list.
 */
export function setChildItemsForParent(items: ListItem[], parentId: string, childItems: ListItem[]): ListItem[] {
  const updatedItems = items.map((item) => {
    if (item.id === parentId) {
      return { ...item, childItems };
    }
    if (!item.childItems?.length) {
      return item;
    }
    const updatedChildItems = setChildItemsForParent(item.childItems, parentId, childItems);
    return updatedChildItems === item.childItems ? item : { ...item, childItems: updatedChildItems };
  });
  // Only the branch containing `parentId` is rebuilt — everything else keeps its existing reference,
  // and an id that matches nothing returns the original array untouched.
  return updatedItems.some((item, index) => item !== items[index]) ? updatedItems : items;
}

/**
 * Replace a drill-in tree with a newer version of its top level items, and load the children again for each item that
 * had them loaded. The prior children are kept if they cannot be loaded.
 */
export async function reloadListItems(
  priorItems: ListItem[],
  reloadedItems: ListItem[],
  loadChildItems: (item: ListItem) => Promise<ListItem[]>,
): Promise<ListItem[]> {
  const priorChildItemsById = new Map(priorItems.map(({ id, childItems }) => [id, childItems]));
  return Promise.all(
    reloadedItems.map(async (item) => {
      const priorChildItems = priorChildItemsById.get(item.id);
      if (!priorChildItems?.length) {
        return item;
      }
      try {
        return { ...item, childItems: await reloadListItems(priorChildItems, await loadChildItems(item), loadChildItems) };
      } catch (ex) {
        logger.warn('Error reloading related fields', ex);
        return { ...item, childItems: priorChildItems };
      }
    }),
  );
}

/**
 * Given an object of all items by id, use the parentId field to create a tree structure
 * the parentId is blank for all the top level items and is "." delimited for all parentId's
 */
export function unFlattenedListItemsById(items: Record<string, ListItem>): ListItem[] {
  const output: ListItem[] = [];
  const childItemsByParentId: Record<string, ListItem[]> = {};
  // clone items to ensure we don't mutate the original
  items = JSON.parse(JSON.stringify(items));
  Object.keys(items).forEach((key) => {
    const item = items[key];
    if (item.parentId === '') {
      output.push(item);
    } else if (item.parentId) {
      childItemsByParentId[item.parentId] = childItemsByParentId[item.parentId] || [];
      childItemsByParentId[item.parentId].push(item);
    }
  });
  Object.keys(childItemsByParentId).forEach((key) => {
    if (items[key]) {
      items[key].childItems = childItemsByParentId[key];
    }
  });
  return output;
}

/**
 * Build drill-in list items for a set of fields.
 *
 * @param parentId Id of the item these fields hang off of, used to nest them in the drill-in tree.
 * @param pathPrefix SOQL relationship path the generated ids are built from. Defaults to `parentId`,
 *   which is the same thing for an ordinary lookup. They differ only under a polymorphic relationship,
 *   where the tree has an extra level for choosing the target object but the SOQL path must not.
 */
export function getListItemsFromFieldWithRelatedItems(fields: Field[], parentId = '', pathPrefix = parentId): ListItem[] {
  const parentPath = pathPrefix ? `${pathPrefix}.` : '';
  const allowChildren = parentPath.split('.').length <= 5;
  const relatedFields: ListItem[] = fields
    .filter((field) => allowChildren && Array.isArray(field.referenceTo) && field.referenceTo.length > 0 && field.relationshipName)
    .map((field) => ({
      id: `${parentPath}${field.relationshipName}`,
      value: `${parentPath}${field.relationshipName}`,
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      label: field.relationshipName!,
      secondaryLabel: isPolymorphicReference(field) ? `${field.referenceTo?.length} related objects` : field.referenceTo?.[0],
      secondaryLabelOnNewLine: true,
      isDrillInItem: true,
      parentId,
      meta: field,
    }));

  const coreFields: ListItem[] = fields.flatMap((field) => ({
    id: `${parentPath}${field.name}`,
    value: `${parentPath}${field.name}`,
    label: field.label,
    secondaryLabel: field.name,
    secondaryLabelOnNewLine: true,
    parentId,
    meta: field,
  }));

  return [...relatedFields, ...coreFields];
}

/** A lookup that can point at more than one object (`Owner`, `What`, `Who`, …). */
export function isPolymorphicReference(field: Field): boolean {
  return Array.isArray(field.referenceTo) && field.referenceTo.length > 1;
}

export interface PolymorphicTargetMeta {
  _polymorphicTarget: true;
  /** SOQL relationship path the chosen object hangs off of, e.g. `Owner` or `Account.Owner`. */
  relationshipPath: string;
  sobject: string;
}

export function isPolymorphicTargetItem(item: ListItem): boolean {
  return !!(item.meta as Maybe<PolymorphicTargetMeta>)?._polymorphicTarget;
}

/**
 * Drill-in items letting the user choose which object of a polymorphic lookup to read a field from.
 * Previously the first entry in `referenceTo` was traversed silently, so the field list shown belonged
 * to an arbitrary one of the possible objects.
 *
 * These ids are deliberately NOT SOQL paths — they only position the extra level in the drill-in tree.
 * The fields loaded underneath still use `relationshipPath`, so the selected value stays a valid path.
 */
export function getPolymorphicTargetListItems(field: Field, relationshipPath: string): ListItem<string, PolymorphicTargetMeta>[] {
  return orderValues(field.referenceTo || []).map((sobject) => ({
    id: `${relationshipPath}${POLYMORPHIC_TARGET_ID_SEPARATOR}${sobject}`,
    value: `${relationshipPath}${POLYMORPHIC_TARGET_ID_SEPARATOR}${sobject}`,
    label: sobject,
    secondaryLabel: `Fields from ${sobject}`,
    secondaryLabelOnNewLine: true,
    isDrillInItem: true,
    parentId: relationshipPath,
    meta: { _polymorphicTarget: true, relationshipPath, sobject },
  }));
}

const POLYMORPHIC_TARGET_ID_SEPARATOR = '::';

/**
 * The object chosen for the polymorphic lookup (`Who` -> `Contact`) that a selected drill-in field was reached through.
 *
 * Only a lookup on the root object is reported because that is the only place SOQL can select per-object fields
 * (`TYPEOF` does not accept `Account.Owner`). The generated ids deliberately stay plain relationship paths, so the
 * choice is only recoverable from where the item sits in the tree.
 */
export function getPolymorphicTargetForItem(
  items: ListItem[],
  selectedItem: ListItem,
): Maybe<{ relationshipName: string; sobject: string }> {
  const ancestors = findItemAncestors(items, selectedItem);
  for (const ancestor of ancestors || []) {
    if (isPolymorphicTargetItem(ancestor)) {
      const { relationshipPath, sobject } = ancestor.meta as PolymorphicTargetMeta;
      if (!relationshipPath.includes('.')) {
        return { relationshipName: relationshipPath, sobject };
      }
    }
  }
  return null;
}

/**
 * Whether the field at a relationship path (`Name`, `Owner.Email`) is known to be gone from a drill-in tree that was reloaded.
 * This is false if the path goes through a lookup that does not have its fields loaded, since the rest cannot be checked.
 *
 * @param target The object chosen for a polymorphic lookup in the path, see {@link getPolymorphicTargetForItem}
 */
export function isFieldPathRemoved(
  items: ListItem[],
  path: string,
  target?: Maybe<{ relationshipName: string; sobject: string }>,
  depth = 1,
): boolean {
  const currentPath = path.split('.').slice(0, depth).join('.');
  const item = items.find(({ id }) => id === currentPath);
  if (!item || currentPath === path) {
    return !item;
  }
  const chosenSobject = target?.relationshipName === currentPath ? target.sobject : null;
  if (chosenSobject && !(item.meta as Field).referenceTo?.includes(chosenSobject)) {
    return true;
  }
  const childItems = item.childItems ?? [];
  // A polymorphic lookup has a level for choosing the object, which is not part of the path
  const childItemsByObject = childItems.some(isPolymorphicTargetItem)
    ? childItems
        .filter(({ meta }) => !chosenSobject || (meta as PolymorphicTargetMeta).sobject === chosenSobject)
        .map((targetItem) => targetItem.childItems ?? [])
    : [childItems];
  return childItemsByObject.every((fields) => fields.length > 0 && isFieldPathRemoved(fields, path, target, depth + 1));
}

/** Items from the root down to (not including) the item. Matches on parentId as well as id because ids repeat across polymorphic targets. */
function findItemAncestors(items: ListItem[], selectedItem: ListItem, ancestors: ListItem[] = []): ListItem[] | null {
  for (const item of items) {
    if (item === selectedItem || (item.id === selectedItem.id && item.parentId === selectedItem.parentId)) {
      return ancestors;
    }
    if (item.childItems?.length) {
      const found = findItemAncestors(item.childItems, selectedItem, [...ancestors, item]);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

/**
 * If there is a change in UI that would make an element take a render ror more
 * to be added to the dom, this will try a {maxAttempts} times to focus the element
 *
 * @param element
 * @param backOff
 * @param attempt
 * @param maxAttempts
 * @returns
 */
export function focusElementFromRefWhenAvailable<T extends HTMLElement>(
  element: Maybe<React.RefObject<T | null>>,
  backOff = 0,
  attempt = 0,
  maxAttempts = 3,
) {
  if (!element) {
    return;
  }
  if (element.current) {
    element.current.focus();
  } else {
    if (attempt < maxAttempts) {
      setTimeout(() => {
        focusElementFromRefWhenAvailable(element, backOff + 50, attempt + 1, maxAttempts);
      }, backOff);
    }
  }
}

export function isRelationshipField(field: Field): boolean {
  // Some fields are listed as a string, but are actually lookup fields
  return (field.type === 'reference' || field.type === 'string') && !!field.relationshipName && !!field.referenceTo?.length;
}

/**
 * Filter objects for load
 * @param sobject
 * @returns
 */
export function filterLoadSobjects(sobject: DescribeGlobalSObjectResult | DescribeSObjectResult) {
  return (
    (sobject.createable || sobject.updateable || sobject.name.endsWith('__mdt')) &&
    !sobject.name.startsWith('Apex') &&
    !sobject.name.endsWith('__History') &&
    !sobject.name.endsWith('__Tag') &&
    !sobject.name.endsWith('__Feed')
  );
}

export function filterCreateSobjects(sobject: DescribeGlobalSObjectResult | DescribeSObjectResult) {
  return (
    sobject.createable &&
    !sobject.name.startsWith('Apex') &&
    !sobject.name.endsWith('__History') &&
    !sobject.name.endsWith('__Tag') &&
    !sobject.name.endsWith('__Feed')
  );
}

export function sanitizePastedEditorText(currEditor: editor.IStandaloneCodeEditor) {
  return currEditor.onDidPaste(() => {
    try {
      const model = currEditor.getModel();
      if (!model) {
        return;
      }
      const value = model.getValue();
      const sanitized = value.replace(/[\u00A0\u202F\u2007\u2008\u2009\u200A\u3000]/g, ' ');
      if (sanitized !== value) {
        const position = currEditor.getPosition();
        model.setValue(sanitized);
        if (position) {
          currEditor.setPosition(position);
        }
      }
    } catch (ex) {
      logger.warn('Error sanitizing pasted text', ex);
    }
  });
}

export function disposeEditorRefs(disposables: Maybe<IDisposable | IDisposable[]>) {
  try {
    if (!disposables) {
      return;
    }
    ensureArray(disposables).forEach((disposable) => {
      try {
        disposable.dispose();
      } catch (ex) {
        logger.warn('Error disposing editor ref', ex);
      }
    });
  } catch (ex) {
    logger.warn('Error disposing editor refs', ex);
  }
}

const TABBABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isTabbable(element: HTMLElement) {
  return !element.hasAttribute('disabled') && element.getAttribute('aria-hidden') !== 'true' && element.tabIndex >= 0;
}

/**
 * Moves focus to the nearest tabbable element outside `element`, forwards or backwards in document
 * order, skipping anything inside it. Returns whether focus actually moved.
 *
 * For widgets that swallow Tab (a code editor), so they can offer an explicit "leave me" key in both
 * directions without dropping focus to `<body>`. Both directions matter: an editor that can only be
 * left forwards is a one-way valve — everything before it becomes unreachable without cycling the
 * whole page, because shift-tabbing back lands inside the editor again.
 *
 * Visibility is decided by attempting the focus and checking it took, rather than by a heuristic:
 * `offsetParent` is also null for `position: fixed` elements, which are perfectly focusable.
 */
function focusAdjacentTabbable(element: HTMLElement | null | undefined, direction: 'forward' | 'backward'): boolean {
  if (!element) {
    return false;
  }
  const wanted = direction === 'forward' ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING;
  const candidates = Array.from(document.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    // eslint-disable-next-line no-bitwise
    (candidate) => !element.contains(candidate) && !!(element.compareDocumentPosition(candidate) & wanted),
  );
  // Walking outwards from the element means the nearest candidate first, which for `backward` is the
  // end of the list
  if (direction === 'backward') {
    candidates.reverse();
  }
  for (const candidate of candidates) {
    if (!isTabbable(candidate)) {
      continue;
    }
    candidate.focus();
    if (document.activeElement === candidate) {
      return true;
    }
  }
  return false;
}

/** Moves focus to the first tabbable element AFTER `element`. See {@link focusAdjacentTabbable}. */
export function focusNextTabbableAfter(element: HTMLElement | null | undefined): boolean {
  return focusAdjacentTabbable(element, 'forward');
}

/** Moves focus to the last tabbable element BEFORE `element`. See {@link focusAdjacentTabbable}. */
export function focusPreviousTabbableBefore(element: HTMLElement | null | undefined): boolean {
  return focusAdjacentTabbable(element, 'backward');
}
