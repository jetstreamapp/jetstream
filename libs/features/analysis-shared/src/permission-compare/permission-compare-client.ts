import { logger } from '@jetstream/shared/client-logger';
import { comparePermissionExportBlobs } from './compare-permission-export-blobs';
import type { PermissionExportComparison } from './compare-permission-exports';

export interface PermissionCompareRequest {
  baselineBlob: Uint8Array;
  currentBlob: Uint8Array;
}

export type PermissionCompareResponse = { success: true; result: PermissionExportComparison } | { success: false; error: string };

/**
 * Decodes and diffs two saved runs off the main thread. The worker is discarded afterwards so the two
 * decompressed exports do not stay in memory. Falls back to the main thread where the worker cannot load.
 */
export function comparePermissionExportsInWorker(request: PermissionCompareRequest): Promise<PermissionExportComparison> {
  const onMainThread = () => comparePermissionExportBlobs(request.baselineBlob, request.currentBlob);
  if (typeof Worker === 'undefined') {
    return onMainThread();
  }
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./permission-compare.worker.ts', import.meta.url), {
        type: 'module',
        name: 'jetstream-permission-compare',
      });
    } catch (ex) {
      logger.warn('[PERMISSION COMPARE] Worker unavailable, comparing on main thread', ex);
      onMainThread().then(resolve, reject);
      return;
    }
    worker.onmessage = (event: MessageEvent<PermissionCompareResponse>) => {
      worker.terminate();
      if (event.data.success) {
        resolve(event.data.result);
      } else {
        reject(new Error(event.data.error));
      }
    };
    worker.onerror = (event) => {
      worker.terminate();
      // A module that never loads surfaces as an error event with no message or filename
      if (!event.message && !event.filename) {
        onMainThread().then(resolve, reject);
      } else {
        reject(new Error(event.message || 'The comparison stopped unexpectedly'));
      }
    };
    worker.postMessage(request);
  });
}
