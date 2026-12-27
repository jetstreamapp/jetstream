import { JOB_CANCELED_ERROR_MESSAGE } from '@jetstream/shared/constants';
import { queryMore } from '@jetstream/shared/data';
import { prepareCsvFile, prepareExcelFile, prepareJsonFile } from '@jetstream/shared/ui-utils';
import { flattenRecords } from '@jetstream/shared/utils';
import { AsyncJobWorkerMessagePayload, QueryResults, SalesforceRecord } from '@jetstream/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getIncrementalDownloadFormat, requestDownloadDestination, supportsIncrementalDownload } from '../incremental-download';
import { JobWorker } from '../JobWorker';

const { platform } = vi.hoisted(() => ({ platform: { isDesktop: false, isExtension: false, isCanvas: false } }));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  queryMore: vi.fn(),
}));

vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/ui-utils')>()),
  isDesktop: () => platform.isDesktop,
  isBrowserExtension: () => platform.isExtension,
  isCanvasApp: () => platform.isCanvas,
}));

const FIELDS = ['Name', 'Id', 'Owner.Name', 'Contacts', 'Address', 'Note__c'];

function buildRecord(id: string, overrides: Record<string, unknown> = {}) {
  return {
    attributes: { type: 'Account', url: `/services/data/v66.0/sobjects/Account/${id}` },
    Id: id,
    Name: `Account ${id}`,
    Owner: { Name: 'Owner' },
    Contacts: null,
    Address: null,
    Note__c: null,
    ...overrides,
  } as unknown as SalesforceRecord;
}

const AWKWARD_RECORDS = [
  buildRecord('1', { Name: 'Embedded "quotes", commas; and semicolons' }),
  buildRecord('2', { Name: 'first line\r\nsecond line\nthird line' }),
  buildRecord('3', { Owner: null, Address: { city: 'Zürich', street: '1 "Main"' } }),
  buildRecord('4', { Contacts: { done: true, totalSize: 1, records: [{ LastName: 'O"Neil' }] } }),
  buildRecord('5', { Name: '=HYPERLINK("http://example.com")', Note__c: '  padded 🚀 漢字 ' }),
  buildRecord('6', { Name: '', Note__c: false }),
];

function buildPage(records: SalesforceRecord[], nextRecordsUrl?: string) {
  return { queryResults: { records, done: !nextRecordsUrl, nextRecordsUrl, totalSize: 100 } } as unknown as QueryResults;
}

/** Mimics the browser's writable stream: the content only reaches the file on close */
function createFakeFile() {
  const written: (string | Uint8Array<ArrayBuffer>)[] = [];
  const file = { content: null as string | null, blob: null as Blob | null };
  const writable = {
    write: vi.fn(async (data: string | Uint8Array<ArrayBuffer>) => {
      written.push(data);
    }),
    close: vi.fn(async () => {
      file.blob = new Blob(written);
      file.content = written.join('');
    }),
    abort: vi.fn(async () => {}),
  };
  const createWritable = vi.fn(async (_options?: unknown) => writable);
  const getFile = vi.fn(async () => file.blob ?? new Blob());
  const remove = vi.fn(async () => {});
  return {
    file,
    written,
    writable,
    createWritable,
    getFile,
    remove,
    handle: { createWritable, getFile, remove } as unknown as FileSystemFileHandle,
  };
}

function startDownload({ fileHandle, ...meta }: Record<string, unknown>) {
  const replyToMessage = vi.fn();
  const worker = new JobWorker(replyToMessage);
  const buildPayload = (jobMeta: unknown) =>
    ({
      org: { uniqueId: 'org-1' },
      job: { id: 'job-1', type: 'BulkDownload', meta: jobMeta },
      apiVersion: 'v66.0',
    }) as unknown as AsyncJobWorkerMessagePayload;
  const finished = worker.handleMessage(
    'BulkDownload',
    buildPayload({
      fileFormat: 'csv',
      fields: FIELDS,
      records: [],
      nextRecordsUrl: 'cursor-1',
      hasAllRecords: false,
      isTooling: false,
      totalRecordCount: 100,
      useBulkApi: false,
      soql: 'SELECT Id FROM Account',
      destination: fileHandle ? { fileHandle, format: meta.fileFormat ?? 'csv' } : null,
      ...meta,
    }),
  );
  return {
    finished,
    replyToMessage,
    cancel: () => worker.handleMessage('CancelJob', buildPayload(null)),
    /** The reply that settled the job */
    getResult: () => {
      const [, response, error] = replyToMessage.mock.calls[replyToMessage.mock.calls.length - 1];
      return { response, error };
    },
  };
}

function getBufferedContent(records: SalesforceRecord[]) {
  return prepareCsvFile(flattenRecords(records, FIELDS), FIELDS).text();
}

describe('incremental download', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    Object.assign(platform, { isDesktop: false, isExtension: false, isCanvas: false });
  });

  it.each([
    ['comma', '1.1'],
    ['semicolon', '1,1'],
  ])('writes the same bytes as the buffered export with a %s delimiter', async (_, formattedNumber) => {
    vi.spyOn(Number.prototype, 'toLocaleString').mockReturnValue(formattedNumber);
    const loaded = AWKWARD_RECORDS.slice(0, 2);
    vi.mocked(queryMore)
      .mockResolvedValueOnce(buildPage(AWKWARD_RECORDS.slice(2, 4), 'cursor-2'))
      .mockResolvedValueOnce(buildPage([], 'cursor-3'))
      .mockResolvedValueOnce(buildPage(AWKWARD_RECORDS.slice(4)));
    const { file, handle } = createFakeFile();

    const download = startDownload({ records: loaded, fileHandle: handle, isTooling: true });
    await download.finished;

    expect(file.content).toBe(await getBufferedContent(AWKWARD_RECORDS));
    expect(vi.mocked(queryMore).mock.calls.map(([, cursor, isTooling]) => [cursor, isTooling])).toEqual([
      ['cursor-1', true],
      ['cursor-2', true],
      ['cursor-3', true],
    ]);
    expect(download.getResult()).toEqual({
      response: expect.objectContaining({ results: { savedToFile: true, truncatedCells: 0 } }),
      error: undefined,
    });
    vi.mocked(Number.prototype.toLocaleString).mockRestore();
  });

  it.each([
    ['no records at all', [], { nextRecordsUrl: null }],
    ['only the selected records', AWKWARD_RECORDS.slice(1, 3), { hasAllRecords: true }],
  ])('writes the header and %s without querying', async (_, records, meta) => {
    const { file, handle } = createFakeFile();

    await startDownload({ records, fileHandle: handle, ...meta }).finished;

    expect(file.content).toBe(await getBufferedContent(records));
    expect(queryMore).not.toHaveBeenCalled();
  });

  it('leaves the records of the grid as they were, in both download paths', async () => {
    const loaded = AWKWARD_RECORDS.slice();
    const snapshot = structuredClone(loaded);

    for (const fileHandle of [createFakeFile().handle, null]) {
      vi.mocked(queryMore).mockResolvedValueOnce(buildPage([buildRecord('7')]));
      await startDownload({ records: loaded, fileHandle }).finished;
    }

    expect(loaded).toEqual(snapshot);
  });

  it('reports progress without the records, query or file handle', async () => {
    vi.mocked(queryMore).mockResolvedValueOnce(buildPage([buildRecord('2')]));

    const download = startDownload({
      records: [buildRecord('1')],
      totalRecordCount: -1,
      fileHandle: createFakeFile().handle,
    });
    await download.finished;

    for (const [, response] of download.replyToMessage.mock.calls) {
      expect(Object.keys(response.job.meta)).not.toEqual(expect.arrayContaining(['records']));
      expect(response.job.meta.soql).toBeUndefined();
      expect(response.job.meta.destination).toBeUndefined();
    }
    expect(download.replyToMessage.mock.calls.map(([, response]) => response.results?.progress).filter(Boolean)).toContainEqual(
      expect.objectContaining({ current: 2, total: 0, percent: -1 }),
    );
  });

  it('does not query the next page until the current one is written', async () => {
    const { writable, written, handle } = createFakeFile();
    const pendingWrites: (() => void)[] = [];
    writable.write.mockImplementation((data) => {
      written.push(data);
      return new Promise<void>((resolve) => pendingWrites.push(resolve));
    });
    vi.mocked(queryMore)
      .mockResolvedValueOnce(buildPage([buildRecord('2')], 'cursor-2'))
      .mockResolvedValueOnce(buildPage([buildRecord('3')]));

    const download = startDownload({ records: [buildRecord('1')], fileHandle: handle });
    // The header, the loaded records, then each page: one write at a time, and the query stays one page behind it
    for (const expectedQueryCount of [0, 0, 1, 2]) {
      await vi.waitFor(() => expect(pendingWrites).toHaveLength(1));
      expect(queryMore).toHaveBeenCalledTimes(expectedQueryCount);
      pendingWrites.shift()?.();
    }
    await download.finished;

    expect(writable.close).toHaveBeenCalledTimes(1);
  });

  it('splits a large page into several writes', async () => {
    const records = Array.from({ length: 2000 }, (_, i) => buildRecord(String(i), { Note__c: 'x'.repeat(500) }));
    const { file, written, handle } = createFakeFile();

    await startDownload({ records, nextRecordsUrl: null, fileHandle: handle }).finished;

    expect(written.length).toBeGreaterThan(2);
    expect(Math.max(...written.map((data) => data.length))).toBeLessThan(300 * 1024);
    expect(file.content).toBe(await getBufferedContent(records));
  });

  it('aborts the file when canceled during a query, without waiting for the response', async () => {
    const { file, writable, handle } = createFakeFile();
    vi.mocked(queryMore).mockReturnValue(new Promise(() => {}));

    const download = startDownload({ records: [buildRecord('1')], fileHandle: handle });
    await vi.waitFor(() => expect(queryMore).toHaveBeenCalled());
    await download.cancel();
    await download.finished;

    expect(vi.mocked(queryMore).mock.calls[0][3]?.aborted).toBe(true);
    expect(download.getResult().error).toBe(JOB_CANCELED_ERROR_MESSAGE);
    expect(writable.abort).toHaveBeenCalledTimes(1);
    expect(writable.close).not.toHaveBeenCalled();
    expect(file.content).toBeNull();
  });

  it('aborts the file when canceled during a write that never finishes', async () => {
    const { writable, handle } = createFakeFile();
    writable.write.mockReturnValue(new Promise(() => {}));
    writable.abort.mockReturnValue(new Promise(() => {}));

    const download = startDownload({ records: [buildRecord('1')], fileHandle: handle });
    await vi.waitFor(() => expect(writable.write).toHaveBeenCalled());
    await download.cancel();
    await download.finished;

    expect(download.getResult().error).toBe(JOB_CANCELED_ERROR_MESSAGE);
    expect(writable.abort).toHaveBeenCalledTimes(1);
    expect(writable.close).not.toHaveBeenCalled();
    expect(queryMore).not.toHaveBeenCalled();
  });

  it.each([
    ['the query cursor expired', new Error('invalid query locator'), 'invalid query locator'],
    ['the session ended', new Error('Session expired'), 'Session expired'],
  ])('aborts the file and does not restart when %s', async (_, queryError, expectedMessage) => {
    const { file, writable, createWritable, handle } = createFakeFile();
    vi.mocked(queryMore)
      .mockResolvedValueOnce(buildPage([buildRecord('2')], 'cursor-2'))
      .mockRejectedValueOnce(queryError);

    const download = startDownload({ records: [buildRecord('1')], fileHandle: handle });
    await download.finished;

    expect(download.getResult().error).toBe(expectedMessage);
    expect(writable.abort).toHaveBeenCalledTimes(1);
    expect(file.content).toBeNull();
    expect(createWritable).toHaveBeenCalledTimes(1);
    expect(queryMore).toHaveBeenCalledTimes(2);
  });

  it('removes the empty file the picker left behind, once the temporary file is discarded', async () => {
    const { writable, remove, handle } = createFakeFile();
    let finishAbort: () => void = () => {};
    writable.abort.mockReturnValue(new Promise((resolve) => (finishAbort = resolve)));
    vi.mocked(queryMore).mockRejectedValueOnce(new Error('invalid query locator'));

    const download = startDownload({ records: [buildRecord('1')], fileHandle: handle });
    await download.finished;

    expect(download.getResult().error).toBe('invalid query locator');
    expect(remove).not.toHaveBeenCalled();
    finishAbort();
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
  });

  it('keeps a file that has content when the download fails', async () => {
    const { getFile, remove, handle } = createFakeFile();
    getFile.mockResolvedValue(new Blob(['content']));
    vi.mocked(queryMore).mockRejectedValueOnce(new Error('invalid query locator'));

    await startDownload({ records: [buildRecord('1')], fileHandle: handle }).finished;

    await vi.waitFor(() => expect(getFile).toHaveBeenCalled());
    expect(remove).not.toHaveBeenCalled();
  });

  it('does not remove the file of a successful download', async () => {
    const { getFile, remove, handle } = createFakeFile();

    await startDownload({ nextRecordsUrl: null, fileHandle: handle }).finished;

    expect(getFile).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('can be canceled while the file is still being opened, and discards it once it is', async () => {
    const { writable, createWritable, remove, handle } = createFakeFile();
    let openFile: () => void = () => {};
    createWritable.mockReturnValue(new Promise((resolve) => (openFile = () => resolve(writable))));

    const download = startDownload({ records: [buildRecord('1')], fileHandle: handle });
    await vi.waitFor(() => expect(createWritable).toHaveBeenCalled());
    await download.cancel();
    await download.finished;

    expect(download.getResult().error).toBe(JOB_CANCELED_ERROR_MESSAGE);
    expect(writable.abort).not.toHaveBeenCalled();
    openFile();
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    expect(writable.abort).toHaveBeenCalledTimes(1);
    expect(writable.write).not.toHaveBeenCalled();
  });

  it('opens the file exclusively and explains when another download holds it', async () => {
    const { createWritable, handle } = createFakeFile();
    createWritable.mockRejectedValue(new DOMException('locked', 'NoModificationAllowedError'));

    const download = startDownload({ fileHandle: handle });
    await download.finished;

    expect(createWritable).toHaveBeenCalledWith({ mode: 'exclusive' });
    expect(download.getResult().error).toBe('The file could not be saved, another download is still writing to it.');
  });

  it('fails when the query ends without saying it is complete', async () => {
    const { writable, handle } = createFakeFile();
    vi.mocked(queryMore).mockResolvedValueOnce({ queryResults: { records: [], done: false } } as unknown as QueryResults);

    const download = startDownload({ fileHandle: handle });
    await download.finished;

    expect(download.getResult().error).toContain('before the query was complete');
    expect(writable.close).not.toHaveBeenCalled();
  });

  it.each([
    ['createWritable', 'NotAllowedError', 'permission to write to the file was lost'],
    ['write', 'QuotaExceededError', 'there is not enough disk space'],
    ['close', 'NotFoundError', 'the file or its folder no longer exists'],
  ] as const)('explains a failure of %s', async (method, errorName, expectedReason) => {
    const { writable, createWritable, handle } = createFakeFile();
    const target = method === 'createWritable' ? createWritable : writable[method];
    target.mockRejectedValue(new DOMException('failed', errorName));

    const download = startDownload({ nextRecordsUrl: null, fileHandle: handle });
    await download.finished;

    expect(download.getResult().error).toBe(`The file could not be saved, ${expectedReason}.`);
    expect(writable.abort).toHaveBeenCalledTimes(method === 'createWritable' ? 0 : 1);
  });

  describe.each(['json', 'xlsx'] as const)('as %s', (fileFormat) => {
    function getBufferedFile(records: SalesforceRecord[]) {
      return fileFormat === 'json' ? prepareJsonFile(records) : prepareExcelFile(flattenRecords(records, FIELDS), FIELDS);
    }

    /** A workbook embeds the time it was written, so both are built at the same instant */
    async function getBytes(blob: Blob | null) {
      return new Uint8Array(await (blob as Blob).arrayBuffer());
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-15T12:00:00Z') });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ['pages, including an empty one', AWKWARD_RECORDS.slice(0, 2), [AWKWARD_RECORDS.slice(2, 4), [], AWKWARD_RECORDS.slice(4)]],
      ['no records', [], []],
      [
        'more records than the column widths are sampled from',
        Array.from({ length: 300 }, (_, i) => buildRecord(`a${i}`)),
        [Array.from({ length: 300 }, (_, i) => buildRecord(`b${i}`)), [buildRecord('c', { Name: 'x'.repeat(50) })]],
      ],
    ])('writes the same bytes as the buffered export with %s', async (_, loaded, pages) => {
      pages.forEach((records, i) => {
        vi.mocked(queryMore).mockResolvedValueOnce(buildPage(records, i < pages.length - 1 ? `cursor-${i + 2}` : undefined));
      });
      const { file, handle } = createFakeFile();

      const download = startDownload({
        fileFormat,
        records: loaded,
        nextRecordsUrl: pages.length ? 'cursor-1' : null,
        fileHandle: handle,
      });
      await download.finished;

      expect(download.getResult().error).toBeUndefined();
      expect(queryMore).toHaveBeenCalledTimes(pages.length);
      expect(await getBytes(file.blob)).toEqual(await getBytes(await getBufferedFile([...loaded, ...pages.flat()])));
    });

    it('aborts the file when a later page fails', async () => {
      vi.mocked(queryMore).mockRejectedValueOnce(new Error('invalid query locator'));
      const { writable, handle } = createFakeFile();

      const download = startDownload({ fileFormat, records: [buildRecord('1')], fileHandle: handle });
      await download.finished;

      expect(download.getResult().error).toBe('invalid query locator');
      expect(writable.abort).toHaveBeenCalledTimes(1);
      expect(writable.close).not.toHaveBeenCalled();
    });

    it('explains a failed write', async () => {
      const { writable, handle } = createFakeFile();
      writable.write.mockRejectedValue(new DOMException('failed', 'QuotaExceededError'));

      const download = startDownload({ fileFormat, records: [buildRecord('1')], nextRecordsUrl: null, fileHandle: handle });
      await download.finished;

      expect(download.getResult().error).toBe('The file could not be saved, there is not enough disk space.');
      expect(writable.abort).toHaveBeenCalledTimes(1);
    });

    it('can be canceled during a write that never finishes', async () => {
      const { writable, handle } = createFakeFile();
      writable.write.mockReturnValue(new Promise(() => {}));

      const download = startDownload({ fileFormat, records: [buildRecord('1')], nextRecordsUrl: null, fileHandle: handle });
      await vi.waitFor(() => expect(writable.write).toHaveBeenCalled());
      await download.cancel();
      await download.finished;

      expect(download.getResult().error).toBe(JOB_CANCELED_ERROR_MESSAGE);
      expect(writable.close).not.toHaveBeenCalled();
    });
  });

  it('reports how many Excel cells were truncated', async () => {
    const download = startDownload({
      fileFormat: 'xlsx',
      records: [buildRecord('1', { Note__c: 'x'.repeat(40_000) })],
      nextRecordsUrl: null,
      fileHandle: createFakeFile().handle,
    });
    await download.finished;

    expect(download.getResult().response.results).toEqual({ savedToFile: true, truncatedCells: 1 });
  });

  it('does not start an Excel file that cannot hold every record', async () => {
    const { createWritable, remove, handle } = createFakeFile();

    const download = startDownload({ fileFormat: 'xlsx', totalRecordCount: 1_048_576, fileHandle: handle });
    await download.finished;

    expect(download.getResult().error).toContain('more rows than an Excel sheet can hold');
    expect(createWritable).not.toHaveBeenCalled();
    expect(queryMore).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['csv', true, 'csv'],
    ['json', true, 'json'],
    ['xlsx', false, 'xlsx'],
    ['xlsx', true, null],
    ['xlsx-load-template', false, null],
    ['gdrive', false, null],
  ] as const)('writes %s with subqueries=%s page by page as %s', (fileFormat, includeSubquery, expected) => {
    expect(getIncrementalDownloadFormat(fileFormat, includeSubquery)).toBe(expected);
  });

  describe('destination', () => {
    const fileHandle = {} as FileSystemFileHandle;

    it.each(['isDesktop', 'isExtension', 'isCanvas'] as const)('is not supported when %s', (key) => {
      vi.stubGlobal('showSaveFilePicker', vi.fn());
      expect(supportsIncrementalDownload()).toBe(true);
      platform[key] = true;
      expect(supportsIncrementalDownload()).toBe(false);
      vi.unstubAllGlobals();
    });

    it('is not supported without a file picker', async () => {
      expect(supportsIncrementalDownload()).toBe(false);
      await expect(requestDownloadDestination('records.csv', 'csv')).resolves.toBe('unavailable');
    });

    it.each([
      ['the chosen file', () => Promise.resolve(fileHandle), fileHandle],
      ['canceled when the picker is closed', () => Promise.reject(new DOMException('closed', 'AbortError')), 'canceled'],
      ['unavailable when the browser refuses', () => Promise.reject(new DOMException('blocked', 'SecurityError')), 'unavailable'],
    ])('returns %s', async (_, picker, expected) => {
      vi.stubGlobal('showSaveFilePicker', vi.fn(picker));
      await expect(requestDownloadDestination('records.csv', 'csv')).resolves.toBe(expected);
      vi.unstubAllGlobals();
    });
  });
});
