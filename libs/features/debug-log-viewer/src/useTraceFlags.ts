import { logger } from '@jetstream/shared/client-logger';
import { query } from '@jetstream/shared/data';
import {
  createDebugLevel,
  deleteDebugLevel as deleteDebugLevelRequest,
  deleteTraceFlag as deleteTraceFlagRequest,
  getAllTraceFlagsQuery,
  getAutomatedProcessUserQuery,
  getDebugLevelQuery,
  isUserTraceFlag,
  searchActiveUsersQuery,
  updateDebugLevel,
  upsertTraceFlag,
  UpsertTraceFlagOptions,
} from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { DebugLevel, DebugLevelCategoryLevels, SalesforceOrgUi, TraceFlagQueryRecord, TraceFlagRecord } from '@jetstream/types';
import { differenceInMinutes } from 'date-fns/differenceInMinutes';
import { parseISO } from 'date-fns/parseISO';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isTraceFlagActive } from './trace-flag.utils';

export interface TraceFlagUser {
  Id: string;
  Name: string;
  Username: string;
  Profile?: { Name: string } | null;
}

export interface SaveDebugLevelInput {
  /** Omit to create a new debug level */
  id?: string | null;
  developerName: string;
  masterLabel: string;
  levels: DebugLevelCategoryLevels;
}

export type UseTraceFlagsResult = ReturnType<typeof useTraceFlags>;

interface LoadedTraceFlagData {
  orgUniqueId: string | null;
  traceFlags: TraceFlagRecord[];
  debugLevels: DebugLevel[];
}

const EMPTY_LOADED_DATA: LoadedTraceFlagData = { orgUniqueId: null, traceFlags: [], debugLevels: [] };

export async function searchActiveUsers(org: SalesforceOrgUi, searchTerm: string): Promise<TraceFlagUser[]> {
  const { queryResults } = await query<TraceFlagUser>(org, searchActiveUsersQuery(searchTerm));
  return queryResults.records;
}

export async function getAutomatedProcessUser(org: SalesforceOrgUi): Promise<TraceFlagUser | null> {
  const { queryResults } = await query<TraceFlagUser>(org, getAutomatedProcessUserQuery());
  return queryResults.records[0] ?? null;
}

/**
 * Loads every user trace flag + debug level in the org and exposes mutations that refresh the data afterwards.
 * Mutations throw so callers can show the Salesforce error next to the action that failed.
 */
export function useTraceFlags(org: SalesforceOrgUi | null | undefined) {
  const isMounted = useRef(true);
  // Incremented for every load (and on org change) so responses for a previous org/request are ignored
  const requestCounter = useRef(0);
  // Tagged with the org it was loaded for so another org's data is never returned while the new org loads
  const [loadedData, setLoadedData] = useState<LoadedTraceFlagData>(EMPTY_LOADED_DATA);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Changes once a minute so "active" counts stay correct while the page is open without refetching
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    isMounted.current = true;
    const intervalId = window.setInterval(() => setNow(new Date()), 60_000);
    return () => {
      isMounted.current = false;
      window.clearInterval(intervalId);
    };
  }, []);

  const refresh = useCallback(async () => {
    const requestId = ++requestCounter.current;
    if (!org) {
      setLoading(false);
      setErrorMessage(null);
      return;
    }
    const isCurrentRequest = () => isMounted.current && requestId === requestCounter.current;
    try {
      setLoading(true);
      setErrorMessage(null);
      const [traceFlagResults, debugLevelResults] = await Promise.all([
        query<TraceFlagQueryRecord>(org, getAllTraceFlagsQuery(), true),
        query<DebugLevel>(org, getDebugLevelQuery(), true),
      ]);
      if (!isCurrentRequest()) {
        return;
      }
      setLoadedData({
        orgUniqueId: org.uniqueId,
        traceFlags: traceFlagResults.queryResults.records.filter(isUserTraceFlag),
        debugLevels: [...debugLevelResults.queryResults.records].sort((first, second) =>
          first.DeveloperName.localeCompare(second.DeveloperName, undefined, { sensitivity: 'base' }),
        ),
      });
      setNow(new Date());
    } catch (ex) {
      logger.warn('[TRACE FLAGS][LOAD ERROR]', ex);
      if (isCurrentRequest()) {
        setErrorMessage(getErrorMessage(ex));
      }
    } finally {
      if (isCurrentRequest()) {
        setLoading(false);
      }
    }
  }, [org]);

  useEffect(() => {
    // Loading the org's data from Salesforce is the external sync, refresh() only flags the loading state up front
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refresh();
  }, [refresh]);

  const isLoadedForOrg = !!org && loadedData.orgUniqueId === org.uniqueId;
  const traceFlags = isLoadedForOrg ? loadedData.traceFlags : EMPTY_LOADED_DATA.traceFlags;
  const debugLevels = isLoadedForOrg ? loadedData.debugLevels : EMPTY_LOADED_DATA.debugLevels;

  const saveTraceFlag = useCallback(
    async (options: UpsertTraceFlagOptions) => {
      if (!org) {
        throw new Error('An org must be selected');
      }
      const results = await upsertTraceFlag(org, options);
      await refresh();
      return results;
    },
    [org, refresh],
  );

  /**
   * Keeps the debug level and adds `additionalMinutes` to an active flag's remaining time, or restarts an expired flag
   * for `additionalMinutes`. Either way the total is capped at the Salesforce 24 hour limit.
   */
  const renewTraceFlag = useCallback(
    async (traceFlag: TraceFlagRecord, additionalMinutes: number) => {
      const remainingMinutes = Math.max(0, differenceInMinutes(parseISO(traceFlag.ExpirationDate), new Date()));
      return saveTraceFlag({
        tracedEntityId: traceFlag.TracedEntityId,
        logType: traceFlag.LogType,
        debugLevelId: traceFlag.DebugLevelId,
        durationMinutes: remainingMinutes + additionalMinutes,
        existingTraceFlagId: traceFlag.Id,
      });
    },
    [saveTraceFlag],
  );

  const deleteTraceFlag = useCallback(
    async (traceFlagId: string) => {
      if (!org) {
        throw new Error('An org must be selected');
      }
      await deleteTraceFlagRequest(org, traceFlagId);
      await refresh();
    },
    [org, refresh],
  );

  /** Creates or updates a debug level and resolves to its id */
  const saveDebugLevel = useCallback(
    async ({ id, developerName, masterLabel, levels }: SaveDebugLevelInput): Promise<string> => {
      if (!org) {
        throw new Error('An org must be selected');
      }
      let debugLevelId = id;
      if (debugLevelId) {
        await updateDebugLevel(org, debugLevelId, { DeveloperName: developerName, MasterLabel: masterLabel, ...levels });
      } else {
        const debugLevel = await createDebugLevel(org, { developerName, masterLabel, levels });
        debugLevelId = debugLevel.Id;
      }
      await refresh();
      return debugLevelId;
    },
    [org, refresh],
  );

  const deleteDebugLevel = useCallback(
    async (debugLevelId: string) => {
      if (!org) {
        throw new Error('An org must be selected');
      }
      await deleteDebugLevelRequest(org, debugLevelId);
      await refresh();
    },
    [org, refresh],
  );

  const activeTraceFlags = useMemo(() => traceFlags.filter((traceFlag) => isTraceFlagActive(traceFlag, now)), [traceFlags, now]);

  /** Latest expiration of the current user's own active trace flags, or null when they are not being traced */
  const currentUserExpiration = useMemo(() => {
    if (!org) {
      return null;
    }
    const expirations = activeTraceFlags
      .filter(({ TracedEntityId }) => TracedEntityId === org.userId)
      .map(({ ExpirationDate }) => parseISO(ExpirationDate));
    if (!expirations.length) {
      return null;
    }
    return new Date(Math.max(...expirations.map((expiration) => expiration.getTime())));
  }, [activeTraceFlags, org]);

  return {
    traceFlags,
    debugLevels,
    loading,
    errorMessage,
    /** Shared clock for "active" checks so every consumer agrees on which flags are active */
    now,
    activeTraceFlags,
    activeCount: activeTraceFlags.length,
    currentUserExpiration,
    refresh,
    saveTraceFlag,
    renewTraceFlag,
    deleteTraceFlag,
    saveDebugLevel,
    deleteDebugLevel,
  };
}
