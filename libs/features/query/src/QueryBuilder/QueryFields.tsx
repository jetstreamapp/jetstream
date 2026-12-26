import { logger } from '@jetstream/shared/client-logger';
import { CachedMetadata, getDescribeCacheVersion } from '@jetstream/shared/data';
import {
  fetchFields,
  getFieldKey,
  getListItemsFromFieldWithRelatedItems,
  sortQueryFields,
  useCachedMetadataUpdates,
  useNonInitialEffect,
} from '@jetstream/shared/ui-utils';
import { ROOT_FIELD_SETS_KEY } from '@jetstream/shared/utils';
import { FieldSetType, FieldWrapper, Maybe, QueryFields, QueryFieldWithPolymorphic } from '@jetstream/types';
import { AutoFullHeightContainer, fireToast, SobjectFieldList } from '@jetstream/ui';
import { fromQueryState } from '@jetstream/ui-core';
import {
  getQueryFieldBaseKey,
  getQueryFieldKey,
  getSelectedFieldsFromQueryFields,
  getVisibleQueryFields,
  initQueryFieldStateItem,
  isGroupableField,
  removeInFlightQueryFields,
} from '@jetstream/ui-core/shared';
import { applicationCookieState, selectedOrgState } from '@jetstream/ui/app-state';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import isEmpty from 'lodash/isEmpty';
import { Fragment, FunctionComponent, useCallback, useEffect, useRef } from 'react';
import { loadedSobjectsState, reloadQueryFieldsState } from './reload-query-fields.state';

export interface QueryFieldsProps {
  selectedSObject: Maybe<string>;
  isTooling: boolean;
  /** Change this after the describe cache was invalidated to reload the fields. Selected fields are kept. */
  reloadKey?: number;
  onSelectionChanged: (fields: QueryFieldWithPolymorphic[]) => void;
}

export const QueryFieldsComponent: FunctionComponent<QueryFieldsProps> = ({
  selectedSObject,
  isTooling,
  reloadKey,
  onSelectionChanged,
}) => {
  const [{ serverUrl }] = useAtom(applicationCookieState);
  const isMounted = useRef(true);
  // Incremented to abandon the fields that are being loaded for the selected object
  const latestLoadId = useRef(0);
  const backgroundReload = useRef({ isRunning: false, isRequestedAgain: false });
  const [queryFieldsMap, setQueryFieldsMap] = useAtom(fromQueryState.queryFieldsMapState);
  const [queryFieldsKey, setQueryFieldsKey] = useAtom(fromQueryState.queryFieldsKey);
  const [queryFieldsDescribeVersion, setQueryFieldsDescribeVersion] = useAtom(fromQueryState.queryFieldsDescribeVersion);
  const reloadQueryFields = useSetAtom(reloadQueryFieldsState);
  const loadedSobjects = useAtomValue(loadedSobjectsState);
  const rootFieldSet = useAtomValue(fromQueryState.selectedFieldSetsState)[ROOT_FIELD_SETS_KEY] ?? null;
  const setFieldSetForPath = useSetAtom(fromQueryState.setFieldSetForPath);
  const setFilterFields = useSetAtom(fromQueryState.filterQueryFieldsState);
  const setOrderByFields = useSetAtom(fromQueryState.orderByQueryFieldsState);
  const setGroupByFields = useSetAtom(fromQueryState.groupByQueryFieldsState);
  const setChildRelationships = useSetAtom(fromQueryState.queryChildRelationships);
  const selectedOrg = useAtomValue(selectedOrgState);
  const baseKey = selectedSObject ? getQueryFieldBaseKey(selectedSObject) : '';

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const queryBaseFields = useCallback(
    async (fieldKey: string, baseFieldKey: string, sobject: string, isAbandoned: () => boolean) => {
      const describeCacheVersion = getDescribeCacheVersion(selectedOrg);
      let baseQueryFields = initQueryFieldStateItem(baseFieldKey, sobject, { loading: true });
      try {
        baseQueryFields = { ...(await fetchFields(selectedOrg, baseQueryFields, baseFieldKey, isTooling)), loading: false };
      } catch (ex) {
        logger.warn('Query SObject error', ex);
        baseQueryFields = { ...baseQueryFields, loading: false, hasError: true };
      }

      // A newer org/object was selected, or the component went away, while this fetch was in flight.
      // Writing now would replace the current object's fields with fields nobody asked for.
      if (isAbandoned()) {
        return;
      }

      if (!baseQueryFields.hasError) {
        // set filter fields and order by fields
        const fields = Object.values(baseQueryFields.fields).map(({ metadata }) => metadata);
        setFilterFields(getListItemsFromFieldWithRelatedItems(sortQueryFields(fields.filter((field) => field.filterable))));
        setOrderByFields(getListItemsFromFieldWithRelatedItems(sortQueryFields(fields.filter((field) => field.sortable))));
        setGroupByFields(getListItemsFromFieldWithRelatedItems(sortQueryFields(fields.filter(isGroupableField))));
        setChildRelationships(baseQueryFields.childRelationships || []);
        if (baseQueryFields.fields.Id) {
          baseQueryFields.selectedFields.add('Id');
        }
      }

      const updatedQueryFieldsMap = { [baseFieldKey]: baseQueryFields };
      setQueryFieldsMap(updatedQueryFieldsMap);
      // Only claim the key once the fields behind it actually landed, otherwise an abandoned fetch
      // leaves the key pointing at fields that were never loaded
      setQueryFieldsKey(fieldKey);
      setQueryFieldsDescribeVersion(describeCacheVersion);
      if (baseQueryFields.fields.Id) {
        emitSelectedFieldsChanged(updatedQueryFieldsMap);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedOrg, isTooling],
  );

  /** Load the fields of the selected object, or reload them if they were loaded before the org changed. Replaces a prior call. */
  async function loadFields({ isBackground = false }: { isBackground?: boolean } = {}) {
    if (!selectedSObject) {
      return;
    }
    const loadId = ++latestLoadId.current;
    const isAbandoned = () => loadId !== latestLoadId.current;
    const fieldKey = getQueryFieldKey(selectedOrg, selectedSObject);
    const baseFields = queryFieldsMap[baseKey];

    // Anything already in the map under this exact org + object was loaded (or restored) previously
    if (fieldKey !== queryFieldsKey || isEmpty(baseFields) || baseFields.loading || baseFields.hasError) {
      setChildRelationships([]);
      setQueryFieldsMap({ [baseKey]: initQueryFieldStateItem(baseKey, selectedSObject, { loading: true }) });
      queryBaseFields(fieldKey, baseKey, selectedSObject, isAbandoned);
    } else if (queryFieldsDescribeVersion !== getDescribeCacheVersion(selectedOrg)) {
      // The fields were loaded before the org changed, e.g. fields were created on another page
      const isComplete = await reloadQueryFields({ org: selectedOrg, sobject: selectedSObject, isTooling, isAbandoned });
      if (!isComplete && !isBackground) {
        fireToast({ message: 'Some fields could not be reloaded from Salesforce, the list may be out of date.', type: 'warning' });
      }
    }
  }

  // Fetch fields for base object if the selected object changes
  useEffect(() => {
    loadFields();
    return () => {
      latestLoadId.current++;
      if (baseKey) {
        setQueryFieldsMap((priorFieldsMap) => removeInFlightQueryFields(priorFieldsMap, baseKey));
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedOrg, selectedSObject, isTooling]);

  // Separate from the effect above, a lookup that is being expanded has to finish loading since the object is still the same
  useNonInitialEffect(() => {
    loadFields();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);

  // Until the base object is loaded, the filter and order by lists can still have the lookups of the prior object, and
  // loading again would restart the load that is in progress
  const isBaseObjectLoaded =
    !!selectedSObject &&
    queryFieldsKey === getQueryFieldKey(selectedOrg, selectedSObject) &&
    !!queryFieldsMap[baseKey] &&
    !queryFieldsMap[baseKey].loading &&
    !queryFieldsMap[baseKey].hasError;

  useCachedMetadataUpdates({
    org: selectedOrg,
    getMetadata: () =>
      isBaseObjectLoaded ? loadedSobjects.map((sobject): CachedMetadata => ({ type: 'describeSObject', sobject, isTooling })) : [],
    onChanged: reloadInBackground,
  });

  // The page can re-render while a reload is running, and the next one has to use the current object and fields
  const latestReload = useRef({ isBaseObjectLoaded, loadFields });
  useEffect(() => {
    latestReload.current = { isBaseObjectLoaded, loadFields };
  });

  /**
   * Every loaded object is reported separately, and all of them at once when the cache was cleared or expired. A reload
   * describes all of the objects, so starting one for each report would send a request for every pair of objects.
   */
  async function reloadInBackground() {
    const reload = backgroundReload.current;
    reload.isRequestedAgain = true;
    if (reload.isRunning) {
      return;
    }
    reload.isRunning = true;
    try {
      while (reload.isRequestedAgain && isMounted.current && latestReload.current.isBaseObjectLoaded) {
        reload.isRequestedAgain = false;
        await latestReload.current.loadFields({ isBackground: true });
      }
    } catch (ex) {
      logger.warn('Error updating fields in the background', ex);
    } finally {
      reload.isRunning = false;
      reload.isRequestedAgain = false;
    }
  }

  const queryRelatedFields = useCallback(
    async (fieldKey: string, relatedFieldsPlaceholder: QueryFields) => {
      let relatedQueryFields: QueryFields;
      try {
        relatedQueryFields = { ...(await fetchFields(selectedOrg, relatedFieldsPlaceholder, fieldKey, isTooling)), loading: false };
      } catch (ex) {
        logger.warn('Query SObject error', ex);
        relatedQueryFields = { ...relatedFieldsPlaceholder, loading: false, hasError: true };
      }
      if (!isMounted.current) {
        return;
      }
      // Replace only this key - sibling expansions may have resolved, and the base object may have
      // been swapped out entirely, while this fetch was in flight
      setQueryFieldsMap((priorFieldsMap) =>
        priorFieldsMap[fieldKey] ? { ...priorFieldsMap, [fieldKey]: relatedQueryFields } : priorFieldsMap,
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedOrg, isTooling],
  );

  function emitSelectedFieldsChanged(fieldsMap: Record<string, QueryFields> = queryFieldsMap) {
    const fields: QueryFieldWithPolymorphic[] = getSelectedFieldsFromQueryFields(fieldsMap);

    onSelectionChanged(fields);
  }

  function handleToggleFieldExpand(parentKey: string, field: FieldWrapper, relatedSobject: string) {
    const key = getFieldKey(parentKey, field.metadata);
    const existingFields = queryFieldsMap[key];
    // if field is already initialized
    if (existingFields && existingFields.sobject === relatedSobject) {
      // Toggle against the published map rather than this render's snapshot - a sibling fetch may
      // have resolved into it since, and rewriting the snapshot would undo that
      setQueryFieldsMap((priorFieldsMap) => {
        const currentFields = priorFieldsMap[key] || existingFields;
        return { ...priorFieldsMap, [key]: { ...currentFields, expanded: !currentFields.expanded } };
      });
      return;
    }
    // this is a new expansion that we have not seen, we need to fetch the fields and init the object
    const relatedFieldsPlaceholder = initQueryFieldStateItem(key, relatedSobject, {
      loading: true,
      isPolymorphic: Array.isArray(field.relatedSobject),
    });
    setQueryFieldsMap((priorFieldsMap) => ({ ...priorFieldsMap, [key]: relatedFieldsPlaceholder }));
    // fetch fields and update once resolved
    queryRelatedFields(key, relatedFieldsPlaceholder);
  }

  function handleErrorReattempt(key: string) {
    if (!queryFieldsMap[key]) {
      return;
    }
    if (key === baseKey) {
      loadFields();
      return;
    }
    const relatedFieldsPlaceholder = { ...queryFieldsMap[key], loading: true, hasError: false };
    setQueryFieldsMap((priorFieldsMap) => ({ ...priorFieldsMap, [key]: relatedFieldsPlaceholder }));

    queryRelatedFields(key, relatedFieldsPlaceholder);
  }

  function handleFieldSelection(key: string, field: FieldWrapper) {
    if (queryFieldsMap[key]) {
      const clonedFieldsMapItem = queryFieldsMap[key];
      if (clonedFieldsMapItem.selectedFields.has(field.name)) {
        clonedFieldsMapItem.selectedFields.delete(field.name);
      } else {
        clonedFieldsMapItem.selectedFields.add(field.name);
      }
      setQueryFieldsMap(queryFieldsMap);
      emitSelectedFieldsChanged(queryFieldsMap);
    }
  }

  /**
   * @param key sobject key
   * @param value select all = true/false
   * @param impactedKeys children may have filtered data locally, so keys are passed in to specify the specific fields
   */
  function handleFieldSelectAll(key: string, value: boolean, impactedKeys: string[]) {
    if (queryFieldsMap[key]) {
      const clonedQueryFieldsMap = { ...queryFieldsMap };
      if (value) {
        // keep existing fields and add newly selected fields
        clonedQueryFieldsMap[key] = {
          ...clonedQueryFieldsMap[key],
          selectedFields: new Set(Array.from(clonedQueryFieldsMap[key].selectedFields).concat(impactedKeys)),
        };
      } else {
        // remove visible fields from list (this could be all or only some of the fields)
        const selectedFields = new Set(clonedQueryFieldsMap[key].selectedFields);
        impactedKeys.forEach((field) => selectedFields.delete(field));
        clonedQueryFieldsMap[key] = { ...clonedQueryFieldsMap[key], selectedFields };
      }
      setQueryFieldsMap(clonedQueryFieldsMap);
      emitSelectedFieldsChanged(clonedQueryFieldsMap);
    }
  }

  function handleFieldFilterChanged(key: string, filterTerm: string) {
    if (queryFieldsMap[key] && queryFieldsMap[key].filterTerm !== filterTerm) {
      const clonedQueryFieldsMap = { ...queryFieldsMap };
      clonedQueryFieldsMap[key] = {
        ...clonedQueryFieldsMap[key],
        filterTerm: filterTerm || '',
        visibleFields: getVisibleQueryFields(queryFieldsMap, clonedQueryFieldsMap[key].fields, filterTerm),
      };
      setQueryFieldsMap(clonedQueryFieldsMap);
    }
  }

  function handleFieldSetChange(fieldSet: FieldSetType | null) {
    setFieldSetForPath(ROOT_FIELD_SETS_KEY, fieldSet);
  }

  function handleOnUnselectAll() {
    setFieldSetForPath(ROOT_FIELD_SETS_KEY, null);
    const clonedQueryFieldsMap = { ...queryFieldsMap };
    Object.keys(clonedQueryFieldsMap).forEach((key) => {
      clonedQueryFieldsMap[key] = { ...clonedQueryFieldsMap[key], selectedFields: new Set() };
    });
    setQueryFieldsMap(clonedQueryFieldsMap);
    emitSelectedFieldsChanged(clonedQueryFieldsMap);
  }

  return (
    // eslint-disable-next-line react/jsx-no-useless-fragment
    <Fragment>
      {selectedSObject && queryFieldsMap[baseKey] && (
        <AutoFullHeightContainer bottomBuffer={10}>
          <SobjectFieldList
            serverUrl={serverUrl}
            org={selectedOrg}
            isTooling={isTooling}
            level={0}
            itemKey={baseKey}
            queryFieldsMap={queryFieldsMap}
            sobject={selectedSObject}
            errorReattempt={handleErrorReattempt}
            onToggleExpand={handleToggleFieldExpand}
            onSelectField={handleFieldSelection}
            onSelectAll={handleFieldSelectAll}
            onUnselectAll={handleOnUnselectAll}
            fieldSet={rootFieldSet}
            onFieldSetChange={handleFieldSetChange}
            onFilterChanged={handleFieldFilterChanged}
          />
        </AutoFullHeightContainer>
      )}
    </Fragment>
  );
};

export default QueryFieldsComponent;
