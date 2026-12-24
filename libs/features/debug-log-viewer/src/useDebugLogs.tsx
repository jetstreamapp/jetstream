import { logger } from '@jetstream/shared/client-logger';
import { query } from '@jetstream/shared/data';
import { getApexLogsQuery, useInterval, useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { getErrorMessage, groupByFlat } from '@jetstream/shared/utils';
import { ApexLog, SalesforceOrgUi, UseDebugLogsOptions } from '@jetstream/types';
import orderBy from 'lodash/orderBy';
import { useCallback, useEffect, useRef, useState } from 'react';

const DEFAULT_POLL_INTERVAL = 10000; // 10 seconds
const MAX_POLL_ATTEMPTS = 25;

/**
 * Polls for debug logs in the selected org. When `org` is null (no org selected, or the org has a connection problem)
 * nothing is fetched, so the viewer can still be used to analyze local log files.
 */
export function useDebugLogs(org: SalesforceOrgUi | null, { limit, pollInterval, userId }: UseDebugLogsOptions) {
  pollInterval = pollInterval || DEFAULT_POLL_INTERVAL;
  const isMounted = useRef(true);
  /** Used so that if multiple requests come in at about the same time, we can ignore results from intermediate requests as they may not be valid */
  const currentFetchToken = useRef<number>(0);
  const numPollErrors = useRef<number>(0);
  const [isPaused, setIsPaused] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [logs, setLogs] = useState<ApexLog[]>([]);
  /** If provided, will only fetch the most resent logs */
  const [asOfId, setAsOfId] = useState<string | null>(null);
  const [lastChecked, setLastChecked] = useState<Date>();

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const fetchLogs = useCallback(
    async (clearPrevious?: boolean) => {
      // Incremented before the org check so a pending request for the previous org is ignored once there is no org
      const fetchToken = ++currentFetchToken.current;
      if (!org) {
        setLoading(false);
        return;
      }
      try {
        setLoading(true);
        setErrorMessage(null);
        const { queryResults } = await query<ApexLog>(
          org,
          getApexLogsQuery({
            asOfId,
            limit,
            userId,
          }),
        );
        if (isMounted.current && fetchToken === currentFetchToken.current) {
          if (clearPrevious) {
            setLogs(queryResults.records);
          } else {
            setLogs((logs) =>
              orderBy(
                Object.values({ ...groupByFlat(logs, 'Id'), ...groupByFlat(queryResults.records, 'Id') }),
                ['LastModifiedDate'],
                ['desc'],
              ),
            );
          }
          // The limit is for consecutive failures, and a manual refresh that succeeds resumes polling
          numPollErrors.current = 0;
          setLoading(false);
          setLastChecked(new Date());
        } else if (fetchToken !== currentFetchToken.current) {
          logger.info('[APEX LOGS][LOG RESULTS] ignoring results, currentFetchToken is not valid');
        }
      } catch (ex) {
        if (isMounted.current && fetchToken === currentFetchToken.current) {
          numPollErrors.current++;
          // TODO: what should we do if we cannot fetch logs?
          setErrorMessage(getErrorMessage(ex));
          setLoading(false);
        }
      }
    },
    [org, asOfId, limit, userId],
  );

  const handlePoll = useCallback(() => {
    // Polling over a request that is still running would discard its results
    if (!isPaused && !loading) {
      fetchLogs();
    }
  }, [isPaused, loading, fetchLogs]);

  const togglePause = useCallback(() => {
    setIsPaused((prevValue) => !prevValue);
  }, []);

  useInterval(handlePoll, !org || numPollErrors.current > MAX_POLL_ATTEMPTS ? null : pollInterval);

  // Results are merged into the existing list, so a different org or user filter starts from an empty list
  useNonInitialEffect(() => {
    setLogs([]);
    setAsOfId(null);
  }, [org, userId]);

  // Runs on mount as well, otherwise the list stays empty until the first poll
  useEffect(() => {
    fetchLogs();
    setErrorMessage(null);
    numPollErrors.current = 0;
  }, [fetchLogs, org]);

  return { togglePause, fetchLogs, isPaused, loading, lastChecked, logs, pollInterval, errorMessage };
}
