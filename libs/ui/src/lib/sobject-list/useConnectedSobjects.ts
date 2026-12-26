import { logger } from '@jetstream/shared/client-logger';
import { describeGlobal, getDescribeCacheVersion, invalidateDescribeCache } from '@jetstream/shared/data';
import { useCachedMetadataUpdates, useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { getErrorMessage, orderObjectsBy } from '@jetstream/shared/utils';
import { DescribeGlobalSObjectResult, Maybe, SalesforceOrgUi } from '@jetstream/types';
import { useCallback, useEffect, useRef, useState } from 'react';

interface LoadedListInfo {
  /** When the objects were retrieved from Salesforce */
  updatedAt: number;
  describeCacheVersion: number;
}

/**
 * Pages own their object list and can keep it after they unmount, so this is tracked for the list itself instead of the
 * component. There is no entry for a list that was not loaded here, e.g. from restoring a query.
 */
const loadedListInfo = new WeakMap<DescribeGlobalSObjectResult[], LoadedListInfo>();

export interface UseConnectedSobjectsOptions {
  selectedOrg: SalesforceOrgUi;
  isTooling?: boolean;
  sobjects: Maybe<DescribeGlobalSObjectResult[]>;
  /** Load the objects when this is true and nothing else is loading */
  shouldLoad: boolean;
  /** `filterFn` depends on data that is still loading. The objects are loaded, or loaded again, once this is `true` */
  filterReady?: boolean;
  /** Change this when the data that `filterFn` uses was updated in the background, to apply it to the loaded objects */
  filterVersion?: number;
  filterFn: (sobject: DescribeGlobalSObjectResult) => boolean;
  onSobjects: (sobjects: DescribeGlobalSObjectResult[]) => void;
  /**
   * Called after `onSobjects` when the list was reloaded instead of loaded for the first time.
   * With `isBackground`, the list changed in Salesforce and was updated without the user asking for it.
   */
  onReloaded: (sobjects: DescribeGlobalSObjectResult[], options: { isBackground: boolean }) => void;
  /** Called after the user refreshed the list and it was reloaded successfully */
  onRefresh?: (sobjects: DescribeGlobalSObjectResult[]) => void;
}

/**
 * Loads the objects for the connected object lists.
 * The current objects are kept while they are reloaded and if reloading them fails.
 */
export function useConnectedSobjects({
  selectedOrg,
  isTooling = false,
  sobjects,
  shouldLoad,
  filterReady = true,
  filterVersion = 0,
  filterFn,
  onSobjects,
  onReloaded,
  onRefresh,
}: UseConnectedSobjectsOptions) {
  const isMounted = useRef(true);
  const latestRequestId = useRef(0);
  const wasFilterReloaded = useRef(false);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // The page can re-render while a request is in flight, e.g. because the user changed the selection
  const latestProps = useRef({ sobjects, onReloaded, onRefresh });
  useEffect(() => {
    latestProps.current = { sobjects, onReloaded, onRefresh };
  });

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const loadObjects = useCallback(
    async ({ isRefresh = false, isBackground = false }: { isRefresh?: boolean; isBackground?: boolean } = {}) => {
      // The org or api can change while the describe is in flight - a superseded request must not
      // publish the prior org's objects. `selectedOrg` cannot be re-read for this because it is
      // captured in this closure, so requests are tracked by id instead.
      const requestId = ++latestRequestId.current;
      const isSuperseded = () => !isMounted.current || requestId !== latestRequestId.current;
      try {
        if (!isBackground) {
          setLoading(true);
          setErrorMessage(null);
        }
        if (isRefresh) {
          await invalidateDescribeCache(selectedOrg);
          if (isSuperseded()) {
            return;
          }
        }
        const describeCacheVersion = getDescribeCacheVersion(selectedOrg);
        const { data, cache } = await describeGlobal(selectedOrg, isTooling);
        if (isSuperseded()) {
          return;
        }
        const isReload = !!latestProps.current.sobjects?.length;
        const loadedSobjects = orderObjectsBy(data.sobjects.filter(filterFn), 'label');
        loadedListInfo.set(loadedSobjects, { updatedAt: cache?.age ?? Date.now(), describeCacheVersion });
        onSobjects(loadedSobjects);
        if (isReload) {
          latestProps.current.onReloaded(loadedSobjects, { isBackground });
        }
        if (isRefresh) {
          latestProps.current.onRefresh?.(loadedSobjects);
        }
      } catch (ex) {
        if (isBackground) {
          logger.warn('Error updating objects in the background', ex);
          return;
        }
        logger.error(ex);
        if (isSuperseded()) {
          return;
        }
        setErrorMessage(getErrorMessage(ex));
      } finally {
        // The newest request owns the loading state - a superseded one clearing it would let the
        // load effect fire again while that newer describe is still in flight
        if (!isBackground && !isSuperseded()) {
          setLoading(false);
        }
      }
    },
    [filterFn, isTooling, onSobjects, selectedOrg],
  );

  // The load effect below waits for `loading`, so a pending describe for the prior org or api has to be dropped here
  // for the new one to load
  useNonInitialEffect(() => {
    latestRequestId.current++;
    setLoading(false);
    setErrorMessage(null);
  }, [selectedOrg?.uniqueId, isTooling]);

  useEffect(() => {
    if (filterReady && selectedOrg && !loading && !errorMessage && shouldLoad) {
      loadObjects();
    }
  }, [filterReady, selectedOrg, loading, errorMessage, shouldLoad, loadObjects]);

  // The objects are out of date if they are from an earlier visit and the org changed since, or if the filter was reloaded
  useEffect(() => {
    if (filterReady && selectedOrg && sobjects?.length) {
      const describeCacheVersion = loadedListInfo.get(sobjects)?.describeCacheVersion ?? 0;
      if (wasFilterReloaded.current || describeCacheVersion !== getDescribeCacheVersion(selectedOrg)) {
        loadObjects();
      }
    }
    wasFilterReloaded.current = !filterReady;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterReady]);

  useNonInitialEffect(() => {
    if (filterReady && sobjects?.length) {
      // A load that is in progress uses the prior filter, so it is replaced and this one takes over the loading state
      loadObjects({ isBackground: !loading });
    }
  }, [filterVersion]);

  useCachedMetadataUpdates({
    org: selectedOrg,
    getMetadata: () => (sobjects?.length ? [{ type: 'describeGlobal', isTooling }] : []),
    onChanged: () => {
      // A load that is in progress must not be superseded, it is what clears the loading state
      if (filterReady && !loading) {
        loadObjects({ isBackground: true });
      }
    },
  });

  return {
    loading,
    errorMessage,
    updatedAt: sobjects ? loadedListInfo.get(sobjects)?.updatedAt : undefined,
    refresh: useCallback(() => loadObjects({ isRefresh: true }), [loadObjects]),
  };
}
