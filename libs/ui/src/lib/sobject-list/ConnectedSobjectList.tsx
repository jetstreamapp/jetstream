import { useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { DescribeGlobalSObjectResult, Maybe, RecentHistoryItemType, SalesforceOrgUi } from '@jetstream/types';
import { recentHistoryItemsDb } from '@jetstream/ui/db';
import { useLiveQuery } from 'dexie-react-hooks';
import { Fragment, FunctionComponent, useMemo, useState } from 'react';
import { SobjectList } from './SobjectList';
import { filterSobjects, getDefaultSobjectFilters, getHasFiltersApplied, ObjectFilterValues } from './SobjectListFilter';
import { SobjectListHeader } from './SobjectListHeader';
import { useConnectedSobjects } from './useConnectedSobjects';

export function filterSobjectFn(sobject: DescribeGlobalSObjectResult): boolean {
  return sobject.queryable && !sobject.name.endsWith('CleanInfo');
}

export function filterToolingSobjectFn(sobject: DescribeGlobalSObjectResult): boolean {
  return sobject.queryable && sobject.label !== 'Entity';
}

export interface ConnectedSobjectListProps {
  label?: string;
  selectedOrg: SalesforceOrgUi;
  sobjects: Maybe<DescribeGlobalSObjectResult[]>;
  selectedSObject: Maybe<DescribeGlobalSObjectResult>;
  isTooling?: boolean;
  /**
   * Clear objects and selection when `isTooling` changes (default).
   * Disable when the parent also changes `isTooling` programmatically (e.g. restoring a query) and handles user-initiated changes itself.
   */
  resetOnToolingChange?: boolean;
  initialSearchTerm?: string;
  recentItemsEnabled?: boolean;
  recentItemsKey?: RecentHistoryItemType;
  filterFn?: (sobject: DescribeGlobalSObjectResult) => boolean;
  onSobjects: (sobjects: DescribeGlobalSObjectResult[] | null) => void;
  onSelectedSObject: (selectedSObject: DescribeGlobalSObjectResult | null) => void;
  onSearchTermChange?: (searchTerm: string) => void;
  /**
   * The user refreshed the list and the selected object still exists, so it stays selected.
   * The cached describes for the org were dropped, reload anything that was loaded for the object (e.g. fields).
   */
  onRefreshSelected?: () => void;
}

export const ConnectedSobjectList: FunctionComponent<ConnectedSobjectListProps> = ({
  label = 'Objects',
  selectedOrg,
  sobjects,
  selectedSObject,
  isTooling,
  resetOnToolingChange = true,
  initialSearchTerm,
  recentItemsEnabled,
  recentItemsKey,
  filterFn = isTooling ? filterToolingSobjectFn : filterSobjectFn,
  onSobjects,
  onSelectedSObject,
  onSearchTermChange,
  onRefreshSelected,
}) => {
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

  const { loading, errorMessage, updatedAt, refresh } = useConnectedSobjects({
    selectedOrg,
    isTooling,
    sobjects,
    shouldLoad: !sobjects?.length,
    filterFn,
    onSobjects,
    onReloaded: (loadedSobjects, { isBackground }) => {
      // Changing the selected object discards what the user did with it, so that has to follow from something they did
      if (!isBackground && selectedSObject && !loadedSobjects.some(({ name }) => name === selectedSObject.name)) {
        onSelectedSObject(null);
      }
    },
    onRefresh: (loadedSobjects) => {
      if (selectedSObject && loadedSobjects.some(({ name }) => name === selectedSObject.name)) {
        onRefreshSelected?.();
      }
    },
  });

  useNonInitialEffect(() => {
    if (selectedOrg && resetOnToolingChange) {
      onSobjects(null);
      onSelectedSObject(null);
      // The objects are loaded by useConnectedSobjects
    }
  }, [isTooling]);

  return (
    <Fragment>
      <SobjectListHeader
        label={label}
        updatedAt={updatedAt}
        isReloading={loading && !!sobjects?.length}
        refreshDisabled={loading}
        onFiltersChange={setSelectedFilters}
        onRefresh={refresh}
      />
      <SobjectList
        isTooling={isTooling}
        sobjects={sobjectsFiltered}
        selectedSObject={selectedSObject}
        loading={loading}
        errorMessage={errorMessage}
        initialSearchTerm={initialSearchTerm}
        recentItemsEnabled={recentItemsEnabled}
        recentItems={recentItemsFiltered}
        onSelected={onSelectedSObject}
        errorReattempt={refresh}
        onSearchTermChange={onSearchTermChange}
      />
    </Fragment>
  );
};

export default ConnectedSobjectList;
