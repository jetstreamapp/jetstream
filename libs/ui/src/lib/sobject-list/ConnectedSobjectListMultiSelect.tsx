/* eslint-disable @typescript-eslint/no-explicit-any */
import { DescribeGlobalSObjectResult, Maybe, RecentHistoryItemType, SalesforceOrgUi, SelectionSetSurface } from '@jetstream/types';
import { recentHistoryItemsDb } from '@jetstream/ui/db';
import { useLiveQuery } from 'dexie-react-hooks';
import { forwardRef, Fragment, useImperativeHandle, useMemo, useState } from 'react';
import { AutoFullHeightContainerProps } from '../layout/AutoFullHeightContainer';
import { SelectionSetConfig } from '../selection-sets/SelectionSetsPopover';
import { filterSobjects, getDefaultSobjectFilters, getHasFiltersApplied, ObjectFilterValues } from './SobjectListFilter';
import { SobjectListHeader } from './SobjectListHeader';
import { SobjectListMultiSelect } from './SobjectListMultiSelect';
import { useConnectedSobjects } from './useConnectedSobjects';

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
  recentItemsEnabled?: boolean;
  recentItemsKey?: RecentHistoryItemType;
  filterFn?: (sobject: DescribeGlobalSObjectResult | null) => boolean;
  /**
   * Set to `false` while the caller is still loading data that its `filterFn` depends on (e.g. an async
   * describe). Objects are not fetched until this is `true`, so the list is never populated using a
   * filter that is not ready yet. Objects that are already loaded are kept, and reloaded once it is `true` again.
   */
  filterReady?: boolean;
  /** Change this when the data that `filterFn` uses was updated in the background, to apply it to the loaded objects */
  filterVersion?: number;
  onSobjects: (sobjects: DescribeGlobalSObjectResult[] | null) => void;
  onSelectedSObjects: (selectedSObjects: string[]) => void;
  /**
   * The user refreshed the list, and every cached describe for the org was dropped.
   * Selected objects are kept if they still exist, so anything loaded for them (e.g. fields) should be reloaded.
   */
  onRefresh?: () => void;
  /** When true, object list is read-only (selection and refresh disabled). */
  disabled?: boolean;
  /** The tool this list is in - adds the saved selections button, which the list configures for objects itself */
  selectionSetSurface?: SelectionSetSurface;
  autoFillContainerProps?: AutoFullHeightContainerProps;
}

export const ConnectedSobjectListMultiSelect = forwardRef<any, ConnectedSobjectListMultiSelectProps>(
  (
    {
      label = 'Objects',
      selectedOrg,
      sobjects,
      selectedSObjects,
      allowSelectAll,
      recentItemsEnabled,
      recentItemsKey,
      filterFn = filterSobjectFn,
      filterReady = true,
      filterVersion,
      onSobjects,
      onSelectedSObjects,
      onRefresh,
      disabled = false,
      selectionSetSurface,
      autoFillContainerProps,
    },
    ref,
  ) => {
    const [selectedFilters, setSelectedFilters] = useState<ObjectFilterValues>(() => getDefaultSobjectFilters());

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

    const { loading, errorMessage, updatedAt, refresh } = useConnectedSobjects({
      selectedOrg,
      sobjects,
      // Independent of `disabled`: a read-only list should still populate its data unless the caller pre-supplies objects
      shouldLoad: !sobjects,
      filterReady,
      filterVersion,
      filterFn,
      onSobjects,
      onReloaded: (loadedSobjects, { isBackground }) => {
        // Unselecting changes what the user is about to act on, so that has to follow from something they did
        if (isBackground) {
          return;
        }
        const names = new Set(loadedSobjects.map(({ name }) => name));
        if (!selectedSObjects.every((name) => names.has(name))) {
          onSelectedSObjects(selectedSObjects.filter((name) => names.has(name)));
        }
      },
      onRefresh: () => onRefresh?.(),
    });

    useImperativeHandle<any, ConnectedSobjectListMultiSelectRef>(ref, () => ({ refresh }), [refresh]);

    return (
      <Fragment>
        <SobjectListHeader
          label={label}
          updatedAt={updatedAt}
          isReloading={loading && !!sobjects?.length}
          refreshDisabled={disabled || loading || !filterReady}
          onFiltersChange={setSelectedFilters}
          onRefresh={refresh}
        />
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
          autoFillContainerProps={autoFillContainerProps}
          onSelected={onSelectedSObjects}
          errorReattempt={refresh}
        />
      </Fragment>
    );
  },
);

export default ConnectedSobjectListMultiSelect;
