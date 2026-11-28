import { getErrorMessage } from '@jetstream/shared/utils';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AnalyzedApexLog } from '../types/apex-log-analysis.types';
import { apexLogParserClient, getLogTextCacheKey } from '../worker/apex-log-parser-client';

export type AnalyzedApexLogStatus = 'idle' | 'loading' | 'success' | 'error';

interface State {
  cacheKey: string | null;
  status: AnalyzedApexLogStatus;
  analysis: AnalyzedApexLog | null;
  errorMessage: string | null;
}

const IDLE_STATE: State = { cacheKey: null, status: 'idle', analysis: null, errorMessage: null };

export interface UseAnalyzedApexLogOptions {
  logText: string | null | undefined;
  /** Stable id for the log (e.g. ApexLog Id); a hash of the text is used when omitted */
  cacheKey?: string | null;
  /** Parsing is lazy: nothing happens until this is true */
  enabled: boolean;
}

/**
 * Lazily parses a log on demand. A newer log (or disabling) supersedes an in-flight parse, whose result is ignored.
 */
export function useAnalyzedApexLog({ logText, cacheKey: providedCacheKey, enabled }: UseAnalyzedApexLogOptions) {
  // Hashing a large log is not free, so the key is only computed once analysis is requested
  const cacheKey = useMemo(() => {
    if (!logText || !enabled) {
      return null;
    }
    // The length guards against a caller pairing an id with text from a different log
    return providedCacheKey ? `id:${providedCacheKey}:${logText.length}` : getLogTextCacheKey(logText);
  }, [logText, providedCacheKey, enabled]);

  const [state, setState] = useState<State>(() => {
    const cached = cacheKey ? apexLogParserClient.getCached(cacheKey) : undefined;
    return cached ? { cacheKey, status: 'success', analysis: cached, errorMessage: null } : IDLE_STATE;
  });
  const latestRequest = useRef(0);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    if (!enabled || !logText || !cacheKey) {
      return;
    }
    const requestId = ++latestRequest.current;
    const cached = apexLogParserClient.getCached(cacheKey);
    if (cached) {
      setState({ cacheKey, status: 'success', analysis: cached, errorMessage: null });
      return;
    }
    setState({ cacheKey, status: 'loading', analysis: null, errorMessage: null });
    apexLogParserClient
      .analyze(cacheKey, logText)
      .then((analysis) => {
        if (requestId === latestRequest.current) {
          setState({ cacheKey, status: 'success', analysis, errorMessage: null });
        }
      })
      .catch((ex) => {
        if (requestId === latestRequest.current) {
          setState({ cacheKey, status: 'error', analysis: null, errorMessage: getErrorMessage(ex) });
        }
      });
    return () => {
      // Invalidate this request so a stale result is never applied
      if (requestId === latestRequest.current) {
        latestRequest.current++;
      }
    };
  }, [enabled, logText, cacheKey, retryCount]);

  const retry = useCallback(() => setRetryCount((count) => count + 1), []);

  // Never surface a result that belongs to a different log than the one currently requested
  const isCurrent = state.cacheKey === cacheKey;
  return {
    status: isCurrent ? state.status : ('idle' as AnalyzedApexLogStatus),
    analysis: isCurrent ? state.analysis : null,
    errorMessage: isCurrent ? state.errorMessage : null,
    retry,
  };
}
