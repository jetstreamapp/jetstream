/* eslint-disable @typescript-eslint/no-explicit-any */
import { logger } from '@jetstream/shared/client-logger';
import { clearCacheForOrg, describeGlobal } from '@jetstream/shared/data';
import { useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { getErrorMessage, NOOP, orderObjectsBy } from '@jetstream/shared/utils';
import { DescribeGlobalSObjectResult, Maybe, RecentHistoryItemType, SalesforceOrgUi, SelectionSetSurface } from '@jetstream/types';
import { recentHistoryItemsDb } from '@jetstream/ui/db';
import { formatRelative } from 'date-fns/formatRelative';
import { useLiveQuery } from 'dexie-react-hooks';
import { forwardRef, Fragment, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import Grid from '../grid/Grid';
import { SelectionSetConfig } from '../selection-sets/SelectionSetsPopover';
import Icon from '../widgets/Icon';
import Tooltip from '../widgets/Tooltip';
import {
  filterSobjects,
  getDefaultSobjectFilters,
  getHasFiltersApplied,
  ObjectFilterValues,
  SobjectFieldListFilter,
} from './SobjectListFilter';
import { SobjectListMultiSelect } from './SobjectListMultiSelect';

// Store global state so that if a user leaves and comes back and items are restored
// we know the most recent known value to start with instead of no value
let _lastRefreshed: string;

function filterSobjectFn(sobject: DescribeGlobalSObjectResult): boolean {
  return sobject.queryable && !sobject.name.endsWith('CleanInfo');
}

export interface ConnectedSobjectListMultiSelectRef {
  refresh: () => void;
}

export interface ConnectedSobjectListMultiSelectProps {
  label?: string;
  selectedOrg: SalesforceOrgUi;
  sobjects: Maybe<DescribeGlobalSObjectResult[]>;
  selectedSObjects: string[];
  allowSelectAll?: boolean;
  retainSelectionOnRefresh?: boolean;
  recentItemsEnabled?: boolean;
  recentItemsKey?: RecentHistoryItemType;
  filterFn?: (sobject: DescribeGlobalSObjectResult | null) => boolean;
  /**
   * Set to `false` while the caller is still loading data that its `filterFn` depends on (e.g. an async
   * describe). Objects are not fetched until this is `true`, so the list is never populated using a
   * filter that is not ready yet.
   */
  filterReady?: boolean;
  onSobjects: (sobjects: DescribeGlobalSObjectResult[] | null) => void;
  onSelectedSObjects: (selectedSObjects: string[]) => void;
  onRefresh?: () => void;
  /** When true, object list is read-only (selection and refresh disabled). */
  disabled?: boolean;
  /** The tool this list is in - adds the saved selections button, which the list configures for objects itself */
  selectionSetSurface?: SelectionSetSurface;
}

export const ConnectedSobjectListMultiSelect = forwardRef<any, ConnectedSobjectListMultiSelectProps>(
  (
    {
      label = 'Objects',
      selectedOrg,
      sobjects,
      selectedSObjects,
      allowSelectAll,
      retainSelectionOnRefresh,
      recentItemsEnabled,
      recentItemsKey,
      filterFn = filterSobjectFn,
      filterReady = true,
      onSobjects,
      onSelectedSObjects,
      onRefresh,
      disabled = false,
      selectionSetSurface,
    },
    ref,
  ) => {
    const isMounted = useRef(true);
    // Incremented for every load and on org change so responses for a previous org/request are ignored
    const latestRequestId = useRef(0);
    const [loading, setLoading] = useState<boolean>(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [lastRefreshed, setLastRefreshed] = useState<string>(_lastRefreshed);

    const [selectedFilters, setSelectedFilters] = useState<ObjectFilterValues>(() => getDefaultSobjectFilters());

    useImperativeHandle<any, { refresh: () => void }>(ref, () => ({
      refresh() {
        handleRefresh();
      },
    }));

    useEffect(() => {
      isMounted.current = true;
      return () => {
        isMounted.current = false;
      };
    }, []);

    useEffect(() => {
      _lastRefreshed = lastRefreshed;
    }, [lastRefreshed]);

    const recentItems = useLiveQuery(async () => {
      if (recentItemsEnabled && recentItemsKey && sobjects) {
        return recentHistoryItemsDb.getRecentHistoryFromRecords({ orgUniqueId: selectedOrg.uniqueId, recentItemsKey, records: sobjects });
      }
      return null;
    }, [sobjects]);

    const { sobjectsFiltered, recentItemsFiltered } = useMemo(() => {
      if (!sobjects || !recentItems || !getHasFiltersApplied(selectedFilters)) {
        return {
          sobjectsFiltered: sobjects,
          recentItemsFiltered: recentItems,
        };
      }
      const sobjectsFiltered = filterSobjects(sobjects, selectedFilters);
      const recentItemsFiltered = filterSobjects(recentItems, selectedFilters);
      return { sobjectsFiltered, recentItemsFiltered };
    }, [recentItems, selectedFilters, sobjects]);

    const selectionSets = useMemo<SelectionSetConfig<DescribeGlobalSObjectResult> | undefined>(
      () => (selectionSetSurface ? { itemType: 'sobject', surface: selectionSetSurface, org: selectedOrg } : undefined),
      [selectionSetSurface, selectedOrg],
    );

    const loadObjects = useCallback(async () => {
      const requestId = ++latestRequestId.current;
      const isSuperseded = () => !isMounted.current || requestId !== latestRequestId.current;
      try {
        setLoading(true);
        const resultsWithCache = await describeGlobal(selectedOrg);
        const results = resultsWithCache.data;
        if (isSuperseded()) {
          return;
        }
        if (resultsWithCache.cache) {
          const cache = resultsWithCache.cache;
          setLastRefreshed(`Last updated from Salesforce ${formatRelative(cache.age, new Date())}`);
        }
        onSobjects(orderObjectsBy(results.sobjects.filter(filterFn), 'label'));
      } catch (ex) {
        logger.error(ex);
        if (isSuperseded()) {
          return;
        }
        setErrorMessage(getErrorMessage(ex));
      }
      setLoading(false);
    }, [filterFn, onSobjects, selectedOrg]);

    // The load effect below waits for `loading`, so a pending describe for the prior org has to be dropped here for the
    // new org to load
    useNonInitialEffect(() => {
      latestRequestId.current++;
      setLoading(false);
      setErrorMessage(null);
    }, [selectedOrg?.uniqueId]);

    // Auto-load is independent of `disabled`: a read-only list should still populate its data (the
    // `!sobjects` guard skips the fetch when a caller pre-supplies objects); `disabled` only gates interaction.
    useEffect(() => {
      if (filterReady && selectedOrg && !loading && !errorMessage && !sobjects) {
        loadObjects().then(NOOP);
      }
    }, [filterReady, selectedOrg, loading, errorMessage, sobjects, onSobjects, loadObjects]);

    async function handleRefresh() {
      const requestIdBeforeRefresh = latestRequestId.current;
      try {
        await clearCacheForOrg(selectedOrg);
        // The org changed while the cache was cleared, this closure would load the prior org's objects
        if (requestIdBeforeRefresh !== latestRequestId.current) {
          return;
        }
        onSobjects(null);
        if (!retainSelectionOnRefresh) {
          onSelectedSObjects([]);
        }
        await loadObjects();
        if (isMounted.current) {
          onRefresh && onRefresh();
        }
      } catch {
        // error
      }
    }

    return (
      <Fragment>
        <Grid>
          <h2 className="slds-text-heading_medium slds-grow slds-text-align_center">
            {label}
            <SobjectFieldListFilter onChange={setSelectedFilters} />
          </h2>
          <div>
            <Tooltip id={`sobject-list-refresh-tooltip`} content={lastRefreshed}>
              <button
                className="slds-button slds-button_icon slds-button_icon-container"
                disabled={disabled || loading || !filterReady}
                onClick={handleRefresh}
              >
                <Icon type="utility" icon="refresh" description={`Reload objects`} className="slds-button__icon" omitContainer />
              </button>
            </Tooltip>
          </div>
        </Grid>
        <SobjectListMultiSelect
          sobjects={sobjectsFiltered}
          selectedSObjects={selectedSObjects}
          loading={loading || !filterReady}
          errorMessage={errorMessage}
          allowSelectAll={allowSelectAll}
          disabled={disabled}
          recentItemsEnabled={recentItemsEnabled}
          recentItems={recentItemsFiltered}
          selectionSets={selectionSets}
          selectionSetItems={sobjects}
          onSelected={onSelectedSObjects}
          errorReattempt={() => setErrorMessage(null)}
        />
      </Fragment>
    );
  },
);

export default ConnectedSobjectListMultiSelect;
