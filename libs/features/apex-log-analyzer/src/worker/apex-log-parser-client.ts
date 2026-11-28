import { logger } from '@jetstream/shared/client-logger';
import type { AnalyzedApexLog } from '../types/apex-log-analysis.types';
import type { ApexLogParserRequest, ApexLogParserResponse } from './apex-log-parser-messages';

const MAX_CACHED_LOGS = 5;

interface PendingRequest {
  logText: string;
  resolve: (result: AnalyzedApexLog) => void;
  reject: (error: Error) => void;
}

/**
 * Parses logs off the main thread with a lazily spawned module worker.
 *
 * - Results are kept in a small LRU cache so toggling between logs is instant.
 * - Concurrent requests for the same key share one parse.
 * - If the worker cannot be created or its module fails to load (e.g. a restrictive CSP on some surface),
 *   parsing falls back to the main thread; the parser yields in time slices so the page stays responsive.
 */
class ApexLogParserClient {
  private worker: Worker | null = null;
  private workerUnavailable = typeof Worker === 'undefined';
  private nextRequestId = 1;
  private readonly pendingRequests = new Map<number, PendingRequest>();
  private readonly inflightByKey = new Map<string, Promise<AnalyzedApexLog>>();
  private readonly cache = new Map<string, AnalyzedApexLog>();

  getCached(cacheKey: string): AnalyzedApexLog | undefined {
    const cached = this.cache.get(cacheKey);
    if (cached) {
      // re-insert to mark as most recently used
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
    }
    return cached;
  }

  analyze(cacheKey: string, logText: string): Promise<AnalyzedApexLog> {
    const cached = this.getCached(cacheKey);
    if (cached) {
      return Promise.resolve(cached);
    }
    const inflight = this.inflightByKey.get(cacheKey);
    if (inflight) {
      return inflight;
    }
    const promise = this.parse(logText)
      .then((result) => {
        this.cache.set(cacheKey, result);
        while (this.cache.size > MAX_CACHED_LOGS) {
          const oldestKey = this.cache.keys().next().value as string;
          this.cache.delete(oldestKey);
        }
        return result;
      })
      .finally(() => {
        this.inflightByKey.delete(cacheKey);
      });
    this.inflightByKey.set(cacheKey, promise);
    return promise;
  }

  private parse(logText: string): Promise<AnalyzedApexLog> {
    if (this.workerUnavailable) {
      return parseOnMainThread(logText);
    }
    return new Promise<AnalyzedApexLog>((resolve, reject) => {
      try {
        const worker = this.getWorker();
        const requestId = this.nextRequestId++;
        this.pendingRequests.set(requestId, { logText, resolve, reject });
        const message: ApexLogParserRequest = { requestId, logText };
        worker.postMessage(message);
      } catch (ex) {
        logger.warn('[APEX LOG ANALYZER] Worker unavailable, parsing on main thread', ex);
        this.workerUnavailable = true;
        parseOnMainThread(logText).then(resolve, reject);
      }
    });
  }

  private getWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('./apex-log-parser.worker.ts', import.meta.url), {
        type: 'module',
        name: 'jetstream-apex-log-parser',
      });
      this.worker.onmessage = (event: MessageEvent<ApexLogParserResponse>) => {
        const response = event.data;
        const pending = this.pendingRequests.get(response.requestId);
        if (!pending) {
          return;
        }
        this.pendingRequests.delete(response.requestId);
        if (response.success) {
          pending.resolve(response.result);
        } else {
          pending.reject(new Error(response.error));
        }
      };
      this.worker.onerror = (event) => {
        // A module that never loads surfaces as an error event with no message or filename
        const moduleLoadFailed = !event.message && !event.filename;
        logger.warn('[APEX LOG ANALYZER] Parser worker error', { message: event.message, moduleLoadFailed });
        const pending = Array.from(this.pendingRequests.values());
        this.pendingRequests.clear();
        this.worker?.terminate();
        this.worker = null;
        if (moduleLoadFailed) {
          this.workerUnavailable = true;
          pending.forEach(({ logText, resolve, reject }) => parseOnMainThread(logText).then(resolve, reject));
        } else {
          const error = new Error(event.message || 'The log parser stopped unexpectedly');
          pending.forEach(({ reject }) => reject(error));
        }
      };
    }
    return this.worker;
  }
}

async function parseOnMainThread(logText: string): Promise<AnalyzedApexLog> {
  const { analyzeApexLog } = await import('./normalize-apex-log');
  return analyzeApexLog(logText);
}

export const apexLogParserClient = new ApexLogParserClient();

/** Fast, non-cryptographic cache key for log text that has no natural id (pasted or uploaded logs) */
export function getLogTextCacheKey(logText: string): string {
  // FNV-1a
  let hash = 0x811c9dc5;
  for (let i = 0; i < logText.length; i++) {
    hash ^= logText.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `text:${logText.length}:${(hash >>> 0).toString(36)}`;
}
