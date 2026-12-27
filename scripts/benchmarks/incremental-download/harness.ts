/**
 * Browser half of the incremental CSV benchmark. Drives the real `WorkerAdapter` job adapter and the real `queryMore`
 * client, with only the HTTP transport replaced by a deterministic in-page fake.
 */
import { AxiosAdapterConfig } from '@jetstream/shared/data';
import { openWorkbook } from '@jetstreamapp/simple-excel';
import { WorkerAdapter } from '../../../libs/shared/ui-core/src/jobs/JobWorker';

const PAGE_SIZE = 2000;
const LOADED_RECORDS = 2000;
const WIDE_FIELD_COUNT = 30;

type Shape = 'narrow' | 'wide';

export interface BenchmarkOptions {
  shape: Shape;
  total: number;
  mode: 'buffered' | 'incremental';
  format: 'csv' | 'json' | 'xlsx';
  /** Force a garbage collection every few pages and record what is still referenced. Slows the run, so timings are off. */
  sampleHeap: boolean;
}

function getFields(shape: Shape) {
  if (shape === 'narrow') {
    return ['Id', 'Name'];
  }
  return ['Id', 'Name', 'Owner.Name', ...Array.from({ length: WIDE_FIELD_COUNT }, (_, i) => `Field_${i}__c`)];
}

function buildRecord(shape: Shape, index: number) {
  const id = `001${String(index).padStart(15, '0')}`;
  const record: Record<string, unknown> = {
    attributes: { type: 'Account', url: `/services/data/v66.0/sobjects/Account/${id}` },
    Id: id,
    Name: index % 50 === 0 ? `Quoted "name", ${index}\nsecond line – ünïcode 🚀` : `Account ${index}`,
  };
  if (shape === 'wide') {
    record.Owner = { attributes: { type: 'User' }, Name: `Owner ${index % 100}` };
    for (let i = 0; i < WIDE_FIELD_COUNT; i++) {
      record[`Field_${i}__c`] = i % 10 === 0 ? null : `value ${i} of record ${index}`;
    }
  }
  return record;
}

/** Round trips through JSON so that strings are flat and unshared, as they are after parsing a real response */
function buildPage(shape: Shape, start: number, end: number) {
  return JSON.parse(JSON.stringify(Array.from({ length: end - start }, (_, i) => buildRecord(shape, start + i))));
}

let requestCount = 0;
let maxLiveHeap = 0;
let loadedRecords: Record<string, unknown>[] = [];

/** Stands in for the grid: these stay referenced for the whole run, so they are part of the memory baseline */
function loadGrid({ shape, total }: BenchmarkOptions) {
  loadedRecords = buildPage(shape, 0, Math.min(LOADED_RECORDS, total));
}

function installFakeQueryMore({ shape, total, sampleHeap }: BenchmarkOptions) {
  AxiosAdapterConfig.adapter = async (config) => {
    requestCount++;
    if (sampleHeap && requestCount % 20 === 0) {
      window.gc?.();
      maxLiveHeap = Math.max(maxLiveHeap, (performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize);
    }
    const start = Number(new URLSearchParams(config.params).get('nextRecordsUrl'));
    const end = Math.min(start + PAGE_SIZE, total);
    const done = end >= total;
    const queryResults = { done, nextRecordsUrl: done ? undefined : String(end), records: buildPage(shape, start, end), totalSize: total };
    // A macrotask, as a network response would be
    await new Promise((resolve) => setTimeout(resolve));
    return { data: { data: { queryResults } }, status: 200, statusText: 'OK', headers: {}, config };
  };
}

/** A workbook embeds the time it was written, so its content is compared rather than its bytes */
async function getComparableContent(file: File) {
  if (!file.name.endsWith('.xlsx')) {
    return file.arrayBuffer();
  }
  const workbook = await openWorkbook(file);
  const rows: unknown[] = [];
  for await (const row of workbook.sheet('Records').rows()) {
    rows.push(row);
  }
  await workbook.close();
  return new TextEncoder().encode(JSON.stringify(rows));
}

async function sha256(file: File) {
  const digest = await crypto.subtle.digest('SHA-256', await getComparableContent(file));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function run(options: BenchmarkOptions) {
  const { shape, total, mode, format } = options;
  requestCount = 0;
  maxLiveHeap = 0;
  installFakeQueryMore(options);

  const root = await navigator.storage.getDirectory();
  const fileHandle = await root.getFileHandle(`${mode}-${shape}-${total}.${format}`, { create: true });

  let startedAt = 0;
  let firstWriteMs: number | null = null;
  const createWritable = fileHandle.createWritable.bind(fileHandle);
  fileHandle.createWritable = async (createOptions) => {
    const writable = await createWritable(createOptions);
    const write = writable.write.bind(writable);
    writable.write = (chunk) => {
      firstWriteMs ??= performance.now() - startedAt;
      return write(chunk);
    };
    return writable;
  };

  let maxFrameGapMs = 0;
  let lastTick = performance.now();
  const ticker = setInterval(() => {
    const now = performance.now();
    maxFrameGapMs = Math.max(maxFrameGapMs, now - lastTick);
    lastTick = now;
  }, 16);
  let longTaskMs = 0;
  const observer = new PerformanceObserver((list) => list.getEntries().forEach(({ duration }) => (longTaskMs += duration)));
  observer.observe({ type: 'longtask' });

  const worker = new WorkerAdapter();
  startedAt = performance.now();
  lastTick = startedAt;

  const fileData = await new Promise<Blob | undefined>((resolve, reject) => {
    worker.onmessage = ({ data: message }) => {
      const { data, error } = message as any;
      if (error) {
        reject(new Error(error));
        return;
      }
      if (data.lastActivityUpdate) {
        return;
      }
      resolve(data.results.fileData);
    };
    worker.postMessage({
      name: 'BulkDownload',
      data: {
        org: { uniqueId: 'benchmark-org' } as any,
        apiVersion: 'v66.0',
        job: {
          id: 'benchmark',
          type: 'BulkDownload',
          meta: {
            serverUrl: '',
            sObject: 'Account',
            soql: '',
            isTooling: false,
            fields: getFields(shape),
            records: loadedRecords,
            totalRecordCount: total,
            nextRecordsUrl: total > loadedRecords.length ? String(loadedRecords.length) : null,
            hasAllRecords: false,
            fileFormat: format,
            fileName: `benchmark.${format}`,
            useBulkApi: false,
            includeSubquery: false,
            destination: mode === 'incremental' ? { fileHandle, format } : null,
          },
        } as any,
      },
    });
  });

  // The buffered path hands back a Blob, so write it out to leave both paths with a file on disk
  if (fileData) {
    const writable = await fileHandle.createWritable();
    await writable.write(fileData);
    await writable.close();
  }

  const completionMs = performance.now() - startedAt;
  maxFrameGapMs = Math.max(maxFrameGapMs, performance.now() - lastTick);
  clearInterval(ticker);
  observer.disconnect();
  const file = await fileHandle.getFile();
  return {
    requestCount,
    maxLiveHeap,
    bytes: file.size,
    firstWriteMs: firstWriteMs ?? completionMs,
    completionMs,
    maxFrameGapMs,
    longTaskMs,
    file,
  };
}

let lastFile: File;

Object.assign(window, {
  loadGrid,
  runBenchmark: async (options: BenchmarkOptions) => {
    const { file, ...result } = await run(options);
    lastFile = file;
    return result;
  },
  hashLastFile: () => sha256(lastFile),
});
