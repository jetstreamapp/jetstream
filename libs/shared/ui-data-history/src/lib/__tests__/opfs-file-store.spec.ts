import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DataHistoryFailureInfo,
  getDataHistoryErrorDetails,
  reportDataHistoryFailure,
  setDataHistoryFailureReporter,
} from '../failure-reporter';
import { OpfsFileStore } from '../file-store/opfs-file-store';

/**
 * Stands in for the real storage worker so the store can be driven through its `onerror` path without
 * OPFS (which jsdom does not implement) or a real module load.
 */
class StubWorker {
  static instances: StubWorker[] = [];

  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();

  constructor() {
    StubWorker.instances.push(this);
  }
}

const originalWorker = globalThis.Worker;

/**
 * Starts a request so there is a pending promise for the crash to reject, and hands back the worker
 * that request spawned.
 */
function startPendingRequest() {
  const store = new OpfsFileStore('u-0123456789abcdef');
  const pending = store.init();
  const worker = StubWorker.instances.at(-1);
  if (!worker) {
    throw new Error('Expected the store to spawn a worker');
  }
  return { store, pending, worker };
}

describe('OpfsFileStore worker error handling', () => {
  beforeEach(() => {
    StubWorker.instances = [];
    globalThis.Worker = StubWorker as unknown as typeof Worker;
  });

  afterEach(() => {
    globalThis.Worker = originalWorker;
  });

  it('reports the message and source location of an exception thrown inside the worker', async () => {
    const { pending, worker } = startPendingRequest();

    worker.onerror?.(
      new ErrorEvent('error', {
        message: 'Uncaught TypeError: handle.createSyncAccessHandle is not a function',
        filename: 'https://getjetstream.app/assets/history-storage.worker-abc123.js',
        lineno: 42,
        colno: 17,
      }),
    );

    await expect(pending).rejects.toThrow(
      'Data history storage worker error: Uncaught TypeError: handle.createSyncAccessHandle is not a function ' +
        '(https://getjetstream.app/assets/history-storage.worker-abc123.js:42:17)',
    );
  });

  // A module that fails to load fires a plain `error` Event with no message/filename/lineno/colno,
  // which is exactly the crash shape that used to report only "unknown".
  it('names the worker module when the error event carries no detail at all', async () => {
    const { pending, worker } = startPendingRequest();

    worker.onerror?.(new Event('error') as ErrorEvent);

    await expect(pending).rejects.toThrow('Data history storage worker error: worker module failed to load (./history-storage.worker.ts)');
  });

  it('attaches the crash detail to the rejected error so it reaches the error tracker', async () => {
    const { pending, worker } = startPendingRequest();

    worker.onerror?.(new ErrorEvent('error', { message: 'boom', filename: 'worker.js', lineno: 7, colno: 3 }));

    const error = await pending.catch((ex: unknown) => ex);
    expect(getDataHistoryErrorDetails(error)).toEqual({
      message: 'boom',
      filename: 'worker.js',
      lineno: 7,
      colno: 3,
      workerModule: undefined,
    });
  });

  it('terminates the crashed worker and spawns a fresh one for the next request', async () => {
    const { store, pending, worker } = startPendingRequest();

    worker.onerror?.(new Event('error') as ErrorEvent);
    await expect(pending).rejects.toThrow();
    expect(worker.terminate).toHaveBeenCalledTimes(1);

    const retry = store.init();
    expect(StubWorker.instances).toHaveLength(2);

    StubWorker.instances[1].onerror?.(new Event('error') as ErrorEvent);
    await expect(retry).rejects.toThrow();
  });
});

describe('OpfsFileStore worker error responses', () => {
  beforeEach(() => {
    StubWorker.instances = [];
    globalThis.Worker = StubWorker as unknown as typeof Worker;
  });

  afterEach(() => {
    globalThis.Worker = originalWorker;
    setDataHistoryFailureReporter(null);
  });

  /** Replies to the request the store just posted, the way the real worker does */
  function replyWithError(worker: StubWorker, response: { error: string; errorName?: string }) {
    const lastMessage = worker.postMessage.mock.calls.at(-1)?.[0] as { id: number } | undefined;
    if (!lastMessage) {
      throw new Error('Expected the store to post a request');
    }
    const { id } = lastMessage;
    worker.onmessage?.(new MessageEvent('message', { data: { id, success: false, ...response } }));
  }

  it('keeps the error name the worker sent, so an environment refusal is not reported as a defect', async () => {
    const reports: DataHistoryFailureInfo[] = [];
    setDataHistoryFailureReporter((info) => reports.push(info));
    const { pending, worker } = startPendingRequest();

    // Firefox refuses OPFS this way in private windows and when site data is blocked
    replyWithError(worker, { error: 'Security error when calling GetDirectory', errorName: 'SecurityError' });

    const error = await pending.catch((ex: unknown) => ex);
    expect(error).toMatchObject({ name: 'SecurityError', message: 'Security error when calling GetDirectory' });
    reportDataHistoryFailure({ operation: 'start-entry', error, backend: 'opfs' });
    expect(reports).toHaveLength(0);
  });

  it('falls back to a plain Error when the worker sent no name', async () => {
    const { pending, worker } = startPendingRequest();

    replyWithError(worker, { error: 'something broke' });

    await expect(pending).rejects.toMatchObject({ name: 'Error', message: 'something broke' });
  });
});
