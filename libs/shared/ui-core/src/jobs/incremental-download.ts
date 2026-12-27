/**
 * Writes a download to a file while its records are still being queried, so memory holds one page of records and one
 * output buffer instead of the whole result. The three concerns are kept apart: page iteration, encoding (CSV, JSON or
 * a single Excel sheet) and the destination. Each pulls from the one before it, so the next page is not requested until
 * the last one is written.
 */
import {
  assertRowCountFitsExcel,
  createCsvEncoder,
  createExcelWorkbookWriter,
  createJsonArrayEncoder,
  createMainThreadYielder,
  EXCEL_DEFAULT_SHEET_NAME,
  EXCEL_WIDTH_SAMPLE_ROWS,
  getExcelColumnWidths,
  isBrowserExtension,
  isCanvasApp,
  isDesktop,
  TextRecordEncoder,
  toExcelRow,
} from '@jetstream/shared/ui-utils';
import { flattenRecord, getErrorMessage, pushAll } from '@jetstream/shared/utils';
import type { BulkDownloadJob, FileExtCsvXLSXJson, Maybe, QueryResults, SalesforceRecord } from '@jetstream/types';

/** Encoded text is handed to the file once it reaches this length, and at the end of every page */
const OUTPUT_BUFFER_CHARACTERS = 256 * 1024;

const PICKER_FILE_TYPES: Record<FileExtCsvXLSXJson, { description: string; accept: Record<string, string[]> }> = {
  csv: { description: 'CSV', accept: { 'text/csv': ['.csv'] } },
  json: { description: 'JSON', accept: { 'application/json': ['.json'] } },
  xlsx: { description: 'Excel', accept: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'] } },
};

type SaveFilePicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;

type WriteToDestination = (data: string | Uint8Array) => Promise<void>;

interface EncodingOptions {
  write: WriteToDestination;
  signal: AbortSignal;
  onWritten: (recordCount: number) => void;
}

function getSaveFilePicker(): SaveFilePicker | undefined {
  return (window as unknown as { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;
}

/**
 * Web only: the desktop app and the browser extension are excluded even where the picker happens to exist, and a canvas
 * app runs in a cross-origin frame where the browser refuses to open it.
 */
export function supportsIncrementalDownload() {
  return !isDesktop() && !isBrowserExtension() && !isCanvasApp() && !!getSaveFilePicker();
}

/** The format to write page by page, or null when the file has to be built from every record at once */
export function getIncrementalDownloadFormat(
  fileFormat: BulkDownloadJob['fileFormat'],
  includeSubquery: boolean,
): FileExtCsvXLSXJson | null {
  if (fileFormat === 'csv' || fileFormat === 'json') {
    return fileFormat;
  }
  // Subqueries add worksheets, and a workbook can only be written one sheet at a time
  return fileFormat === 'xlsx' && !includeSubquery ? fileFormat : null;
}

/**
 * Must be called directly from a click or key press, the browser does not open the picker otherwise.
 * Returns `canceled` when the user closed the picker and `unavailable` when the browser refused to open it.
 */
export async function requestDownloadDestination(
  fileName: string,
  format: FileExtCsvXLSXJson,
): Promise<FileSystemFileHandle | 'canceled' | 'unavailable'> {
  const showSaveFilePicker = getSaveFilePicker();
  if (!showSaveFilePicker) {
    return 'unavailable';
  }
  try {
    return await showSaveFilePicker.call(window, { suggestedName: fileName, types: [PICKER_FILE_TYPES[format]] });
  } catch (ex) {
    return ex instanceof DOMException && ex.name === 'AbortError' ? 'canceled' : 'unavailable';
  }
}

/** Settles as soon as the signal aborts, for work that cannot be interrupted itself */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const handleAbort = () => reject(signal.reason);
    if (signal.aborted) {
      handleAbort();
    } else {
      signal.addEventListener('abort', handleAbort, { once: true });
    }
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', handleAbort));
  });
}

/** Yields the records that are already loaded, then each remaining page of the query, one at a time */
export async function* iterateRecordPages({
  records,
  nextRecordsUrl,
  hasAllRecords,
  fetchPage,
  signal,
}: {
  records: SalesforceRecord[];
  nextRecordsUrl: Maybe<string>;
  hasAllRecords: boolean;
  fetchPage: (nextRecordsUrl: string) => Promise<QueryResults<SalesforceRecord>>;
  signal: AbortSignal;
}): AsyncGenerator<SalesforceRecord[]> {
  yield records;
  let cursor = hasAllRecords ? null : nextRecordsUrl;
  while (cursor) {
    const { queryResults } = await abortable(fetchPage(cursor), signal);
    yield queryResults.records;
    if (queryResults.done) {
      return;
    }
    if (!queryResults.nextRecordsUrl) {
      throw new Error('Salesforce stopped returning records before the query was complete');
    }
    cursor = queryResults.nextRecordsUrl;
  }
}

/** Buffers encoded records and writes them out in chunks, ending every page with a write */
async function writeTextPages(
  pages: AsyncIterable<SalesforceRecord[]>,
  { start, encode, end }: TextRecordEncoder<SalesforceRecord>,
  { write, onWritten }: EncodingOptions,
) {
  let recordCount = 0;
  // Written before any page is pulled, so that a CSV has its header even when there are no records
  if (start) {
    await write(start);
    onWritten(recordCount);
  }

  for await (const records of pages) {
    let text = '';
    for (const record of records) {
      text += encode(record);
      recordCount++;
      if (text.length >= OUTPUT_BUFFER_CHARACTERS) {
        await write(text);
        onWritten(recordCount);
        text = '';
      }
    }
    if (text) {
      await write(text);
      onWritten(recordCount);
    }
  }

  const remainder = end();
  if (remainder) {
    await write(remainder);
  }
}

/** Combines the leading pages until they hold `minimumRecords`. Always yields at least once, even without any records. */
async function* mergeFirstPages(pages: AsyncIterable<SalesforceRecord[]>, minimumRecords: number): AsyncGenerator<SalesforceRecord[]> {
  let firstRecords: SalesforceRecord[] | null = [];
  for await (const records of pages) {
    if (!firstRecords) {
      yield records;
      continue;
    }
    pushAll(firstRecords, records);
    if (firstRecords.length >= minimumRecords) {
      yield firstRecords;
      firstRecords = null;
    }
  }
  if (firstRecords) {
    yield firstRecords;
  }
}

/** A single sheet, matching what `prepareExcelFile` builds from the same records */
async function writeExcelPages(
  pages: AsyncIterable<SalesforceRecord[]>,
  fields: string[],
  expectedRecordCount: number,
  { write, signal, onWritten }: EncodingOptions,
) {
  // The file itself is committed or discarded by `writeToFile`, so there is nothing for the writer to close or abort
  const workbook = createExcelWorkbookWriter({ write, close: async () => {}, abort: async () => {} });
  const yieldToMainThread = createMainThreadYielder();
  const toRow = (record: SalesforceRecord) => toExcelRow(flattenRecord(record, fields), fields);
  let recordCount = 0;

  try {
    let sheet: ReturnType<typeof workbook.addSheet> | undefined;
    // Column widths are sized from the first rows, which have to be in hand before the sheet is opened
    for await (const records of mergeFirstPages(pages, EXCEL_WIDTH_SAMPLE_ROWS)) {
      sheet ??= workbook.addSheet(EXCEL_DEFAULT_SHEET_NAME, {
        header: fields,
        headerStyle: false,
        rowCount: expectedRecordCount > 0 ? expectedRecordCount : undefined,
        columns: getExcelColumnWidths(fields, records.slice(0, EXCEL_WIDTH_SAMPLE_ROWS).map(toRow)),
      });
      for (const record of records) {
        signal.throwIfAborted();
        await sheet.writeRow(toRow(record));
        recordCount++;
        await yieldToMainThread();
      }
      onWritten(recordCount);
    }

    await sheet?.close();
    const { truncatedCells } = await workbook.close();
    return { truncatedCells };
  } catch (ex) {
    // Not awaited for the same reason the file's abort is not
    workbook.abort(ex).catch(() => {
      // The original failure is the one to report
    });
    throw ex;
  }
}

function getFileError(ex: unknown) {
  const reasons: Record<string, string> = {
    NoModificationAllowedError: 'another download is still writing to it',
    NotAllowedError: 'permission to write to the file was lost',
    NotFoundError: 'the file or its folder no longer exists',
    QuotaExceededError: 'there is not enough disk space',
  };
  const reason = (ex instanceof DOMException && reasons[ex.name]) || getErrorMessage(ex);
  return new Error(`The file could not be saved, ${reason}.`);
}

/**
 * The picker creates the chosen file, or empties an existing one, before the download starts. Without this a failed
 * download would leave an empty file that looks like a finished one. Best effort: never rejects, and a file that has
 * content or that another download is writing to is kept.
 */
async function removeEmptyFile(fileHandle: FileSystemFileHandle) {
  try {
    const { size } = await fileHandle.getFile();
    if (size === 0) {
      // Chromium only, as is the picker, so it is missing from the DOM types
      await (fileHandle as FileSystemFileHandle & { remove?: () => Promise<void> }).remove?.();
    }
  } catch {
    // The failure of the download itself is the one to report
  }
}

/** Discards the temporary file, which holds a lock on the chosen one, and then the chosen file if it was left empty */
async function discardFile(fileHandle: FileSystemFileHandle, pendingWritable: Promise<FileSystemWritableFileStream>) {
  try {
    const writable = await pendingWritable;
    await writable.abort();
  } catch {
    // Either the file was never opened, or the stream already errored, which discards the temporary file by itself
  }
  await removeEmptyFile(fileHandle);
}

/**
 * The browser writes to a temporary file that only replaces the chosen one on `close`, so aborting on any failure means
 * a partial download is never left behind.
 */
async function writeToFile<T>(
  fileHandle: FileSystemFileHandle,
  writeContent: (write: WriteToDestination) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  // Exclusive, or two downloads to the same file would both report success and the slower one would win.
  // The option is missing from the DOM types, and browsers that do not know it ignore it.
  const options: FileSystemCreateWritableOptions & { mode: 'exclusive' } = { mode: 'exclusive' };
  const pendingWritable = fileHandle.createWritable(options);
  // An encoder may wrap a failed write in an error of its own, which would lose the explanation
  let writeError: Error | undefined;

  try {
    const writable = await abortable(
      pendingWritable.catch((ex) => {
        throw getFileError(ex);
      }),
      signal,
    );
    const result = await writeContent(async (data) => {
      signal.throwIfAborted();
      await abortable(
        writable.write(data as FileSystemWriteChunkType).catch((ex) => {
          writeError = getFileError(ex);
          throw writeError;
        }),
        signal,
      );
    });
    signal.throwIfAborted();
    // Not raced against the signal: once the file is being committed, the download has either happened or failed
    await writable.close().catch((ex) => {
      throw getFileError(ex);
    });
    return result;
  } catch (ex) {
    // Not awaited, because aborting waits for a write that is still in flight and a stalled disk may never finish it
    discardFile(fileHandle, pendingWritable);
    throw writeError ?? ex;
  }
}

/** Encode the pages in the requested format and write them to the file as they arrive */
export async function writeRecordPagesToFile(
  { fileHandle, format }: NonNullable<BulkDownloadJob['destination']>,
  pages: AsyncIterable<SalesforceRecord[]>,
  {
    fields,
    totalRecordCount,
    signal,
    onWritten,
  }: {
    fields: string[];
    /** -1 when unknown, as it is for Big Objects */
    totalRecordCount: number;
    signal: AbortSignal;
    onWritten: (recordCount: number) => void;
  },
): Promise<{ truncatedCells: number }> {
  try {
    signal.throwIfAborted();
    if (format === 'xlsx') {
      // The header takes a row. A known total fails here rather than after a million rows have been queried.
      assertRowCountFitsExcel(totalRecordCount + 1);
    }
  } catch (ex) {
    removeEmptyFile(fileHandle);
    throw ex;
  }

  return writeToFile(
    fileHandle,
    async (write) => {
      const options = { write, signal, onWritten };
      if (format === 'xlsx') {
        return writeExcelPages(pages, fields, totalRecordCount, options);
      }
      if (format === 'json') {
        await writeTextPages(pages, createJsonArrayEncoder(), options);
      } else {
        const encoder = createCsvEncoder(fields);
        await writeTextPages(pages, { ...encoder, encode: (record) => encoder.encode(flattenRecord(record, fields)) }, options);
      }
      return { truncatedCells: 0 };
    },
    signal,
  );
}
