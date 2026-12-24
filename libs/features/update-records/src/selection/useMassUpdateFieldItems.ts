import { logger } from '@jetstream/shared/client-logger';
import { describeSObject, query } from '@jetstream/shared/data';
import {
  getListItemsFromFieldWithRelatedItems,
  getPolymorphicTargetListItems,
  isFieldPathRemoved,
  isPolymorphicReference,
  isPolymorphicTargetItem,
  PolymorphicTargetMeta,
  reloadListItems,
  setChildItemsForParent,
  sortQueryFields,
  tracker,
  useNonInitialEffect,
} from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { DescribeSObjectResult, Field, ListItem, Maybe, SalesforceOrgUi } from '@jetstream/types';
import {
  DEFAULT_FIELD_CONFIGURATION,
  getValidationSoqlQuery,
  isValidRow,
  MetadataRow,
  MetadataRowConfiguration,
  TransformationCriteria,
  TransformationOption,
  TransformationOptions,
  ValidationResults,
} from '@jetstream/ui-core';
import { useAtom, useAtomValue } from 'jotai';
import { useCallback, useEffect, useReducer, useRef } from 'react';
import * as fromMassUpdateState from '../mass-update-records.state';

type Action =
  | { type: 'RESET' }
  | { type: 'CLEAR_DEPLOYMENT_RESULTS' }
  | { type: 'OBJECTS_SELECTED'; payload: { sobjects: string[] } }
  | { type: 'OBJECTS_REMOVED'; payload: { sobjects: string[] } }
  | { type: 'FIELD_SELECTION_CHANGED'; payload: { sobject: string; selectedField: string; configIndex: number } }
  | { type: 'COMMON_FIELD_SELECTED'; payload: { selectedField: string; configIndex: number } }
  | { type: 'COMMON_OPTION_SELECTED'; payload: { option: TransformationOption; staticValue?: string; configIndex: number } }
  | { type: 'COMMON_CRITERIA_SELECTED'; payload: { criteria: TransformationCriteria; whereClause?: string; configIndex: number } }
  | {
      type: 'TRANSFORMATION_OPTION_CHANGED';
      payload: { sobject: string; transformationOptions: TransformationOptions; configIndex: number };
    }
  | { type: 'RECORD_LIMIT_CHANGED'; payload: { sobject: string; limit: Maybe<number> } }
  | { type: 'ADD_FIELD'; payload: { sobject: string } }
  | { type: 'REMOVE_FIELD'; payload: { sobject: string; configIndex: number } }
  | { type: 'METADATA_LOADED'; payload: { sobject: string; metadata: DescribeSObjectResult } }
  | { type: 'METADATA_RELOADED'; payload: { sobject: string; metadata: DescribeSObjectResult; valueFields: ListItem[] } }
  | { type: 'CHILD_FIELDS_LOADED'; payload: { sobject: string; parentId: string; childFields: ListItem[] } }
  | { type: 'METADATA_ERROR'; payload: { sobject: string; error: string } }
  | { type: 'START_VALIDATION'; payload: { sobject: string; pendingResults: ValidationResults } }
  | {
      type: 'FINISH_VALIDATION';
      payload: {
        sobject: string;
        /** Same object that the validation was started with, which identifies it */
        pendingResults: ValidationResults;
        impactedRecords: Maybe<number>;
        error: Maybe<string>;
      };
    };

interface State {
  rowsMap: Map<string, MetadataRow>;
  allRowsValid: boolean;
  loading: boolean;
}

/** Always a new object, since it identifies the validation */
function getPendingValidationResults(): ValidationResults {
  return { error: null, isValid: false };
}

function getUpdateableFieldItems(metadata: DescribeSObjectResult): ListItem[] {
  return sortQueryFields(metadata.fields)
    .filter((field) => field.updateable)
    .map((field) => ({
      id: field.name,
      value: field.name,
      label: field.label,
      secondaryLabel: field.name,
      secondaryLabelOnNewLine: true,
      tertiaryLabel: field.type,
      meta: field,
    }));
}

/** Clear the fields that do not exist anymore, so that the row is not valid until the user chose something else */
function removeMissingFields(
  fieldConfiguration: MetadataRowConfiguration,
  fieldNames: Set<string>,
  valueFields: ListItem[],
): MetadataRowConfiguration {
  const { selectedField, transformationOptions } = fieldConfiguration;
  const { alternateField, alternateFieldTarget } = transformationOptions;
  const updatedConfiguration = { ...fieldConfiguration };
  if (selectedField && !fieldNames.has(selectedField)) {
    updatedConfiguration.selectedField = null;
    updatedConfiguration.selectedFieldMetadata = null;
  }
  if (alternateField && isFieldPathRemoved(valueFields, alternateField, alternateFieldTarget)) {
    updatedConfiguration.transformationOptions = { ...transformationOptions, alternateField: null, alternateFieldTarget: null };
  }
  return updatedConfiguration;
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'RESET': {
      return {
        rowsMap: new Map(),
        allRowsValid: false,
        loading: false,
      };
    }
    case 'CLEAR_DEPLOYMENT_RESULTS': {
      const rowsMap = new Map(state.rowsMap);
      rowsMap.forEach((row) => {
        rowsMap.set(row.sobject, {
          ...row,
          deployResults: {
            status: 'Not Started',
            done: false,
            processingErrors: [],
            records: [],
            batchIdToIndex: {},
          },
        });
      });
      return { ...state, rowsMap };
    }
    case 'OBJECTS_SELECTED': {
      const { sobjects } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      sobjects.forEach((sobject) => {
        rowsMap.set(sobject, {
          isValid: false,
          sobject,
          loading: true,
          fields: [],
          valueFields: [],
          deployResults: {
            status: 'Not Started',
            done: false,
            processingErrors: [],
            records: [],
            batchIdToIndex: {},
          },
          configuration: [{ ...DEFAULT_FIELD_CONFIGURATION }],
        });
      });
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'OBJECTS_REMOVED': {
      const { sobjects } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      sobjects.forEach((sobject) => {
        rowsMap.delete(sobject);
      });
      return {
        ...state,
        rowsMap,
        allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid),
      };
    }
    case 'FIELD_SELECTION_CHANGED': {
      const { sobject, selectedField, configIndex } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const prevRow = state.rowsMap.get(sobject)!;
      const row: MetadataRow = { ...prevRow, validationResults: null, configuration: [...prevRow.configuration] };
      row.configuration[configIndex] = {
        ...row.configuration[configIndex],
        selectedField,
        transformationOptions: { ...row.configuration[configIndex].transformationOptions, staticValue: '' },
      };
      row.isValid = isValidRow(row);
      rowsMap.set(sobject, row);
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'COMMON_FIELD_SELECTED': {
      const { selectedField, configIndex } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      rowsMap.forEach((prevRow, key) => {
        const row: MetadataRow = { ...prevRow, validationResults: null, configuration: [...prevRow.configuration] };
        row.configuration[configIndex] = { ...row.configuration[configIndex], selectedField };
        row.isValid = isValidRow(row);
        rowsMap.set(key, row);
      });
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'COMMON_OPTION_SELECTED': {
      const { option, staticValue, configIndex } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      rowsMap.forEach((prevRow, key) => {
        const row: MetadataRow = { ...prevRow, validationResults: null, configuration: [...prevRow.configuration] };
        row.configuration[configIndex] = {
          ...row.configuration[configIndex],
          transformationOptions: {
            ...row.configuration[configIndex].transformationOptions,
            option,
            staticValue:
              option === 'staticValue' && staticValue ? staticValue : prevRow.configuration[configIndex].transformationOptions.staticValue,
          },
        };
        row.isValid = isValidRow(row);
        rowsMap.set(key, row);
      });
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'COMMON_CRITERIA_SELECTED': {
      const { criteria, whereClause, configIndex } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      rowsMap.forEach((prevRow, key) => {
        const row: MetadataRow = { ...prevRow, configuration: [...prevRow.configuration], validationResults: null };
        row.configuration[configIndex] = {
          ...row.configuration[configIndex],
          transformationOptions: {
            ...row.configuration[configIndex].transformationOptions,
            criteria,
          },
        };
        if (criteria === 'custom' && whereClause) {
          row.configuration[configIndex].transformationOptions.whereClause = whereClause;
        }
        row.isValid = isValidRow(row);
        rowsMap.set(key, row);
      });
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'TRANSFORMATION_OPTION_CHANGED': {
      const { sobject, transformationOptions, configIndex } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const prevRow = state.rowsMap.get(sobject)!;
      const row: MetadataRow = { ...prevRow, validationResults: null, configuration: [...prevRow.configuration] };
      row.configuration[configIndex] = { ...row.configuration[configIndex], transformationOptions };
      row.isValid = isValidRow(row);
      rowsMap.set(sobject, row);
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'RECORD_LIMIT_CHANGED': {
      const { sobject, limit } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const prevRow = state.rowsMap.get(sobject)!;
      // The prior validation counted a different set of records, so it has to be re-run
      const row: MetadataRow = { ...prevRow, limit, validationResults: null };
      row.isValid = isValidRow(row);
      rowsMap.set(sobject, row);
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'ADD_FIELD': {
      const { sobject } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const prevRow = state.rowsMap.get(sobject)!;
      const row: MetadataRow = { ...prevRow, configuration: [...prevRow.configuration] };
      row.configuration.push({ ...DEFAULT_FIELD_CONFIGURATION });
      row.isValid = false;
      rowsMap.set(sobject, row);
      return { ...state, rowsMap, allRowsValid: false };
    }
    case 'REMOVE_FIELD': {
      const { sobject, configIndex } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const prevRow = state.rowsMap.get(sobject)!;
      const row: MetadataRow = { ...prevRow, validationResults: null, configuration: [...prevRow.configuration] };
      row.configuration.splice(configIndex, 1);
      row.isValid = isValidRow(row);
      rowsMap.set(sobject, row);
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'METADATA_LOADED': {
      const { sobject, metadata } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      const existingRow = state.rowsMap.get(sobject);
      // the item could have been removed during the fetch process
      if (!existingRow) {
        return state;
      }
      rowsMap.set(sobject, {
        ...existingRow,
        loading: false,
        metadata,
        fields: getUpdateableFieldItems(metadata),
        valueFields: getListItemsFromFieldWithRelatedItems(sortQueryFields(metadata.fields)),
      });
      return {
        ...state,
        rowsMap,
        allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid),
      };
    }
    case 'METADATA_RELOADED': {
      const { sobject, metadata, valueFields } = action.payload;
      const existingRow = state.rowsMap.get(sobject);
      if (!existingRow) {
        return state;
      }
      const fields = getUpdateableFieldItems(metadata);
      const fieldNames = new Set(fields.map(({ id }) => id));
      const row: MetadataRow = {
        ...existingRow,
        loading: false,
        loadError: undefined,
        metadata,
        fields,
        valueFields,
        // The prior validation was for the prior version of the object, so it has to be re-run
        validationResults: null,
        configuration: existingRow.configuration.map((fieldConfiguration) =>
          removeMissingFields(fieldConfiguration, fieldNames, valueFields),
        ),
      };
      row.isValid = isValidRow(row);
      const rowsMap = new Map(state.rowsMap).set(sobject, row);
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'CHILD_FIELDS_LOADED': {
      const { sobject, parentId, childFields } = action.payload;
      const rowsMap = new Map(state.rowsMap);
      const existingRow = state.rowsMap.get(sobject);
      if (!existingRow) {
        return state;
      }

      // Add child items to the parent
      const valueFields = setChildItemsForParent(existingRow.valueFields, parentId, childFields);

      rowsMap.set(sobject, {
        ...existingRow,
        valueFields,
      });

      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'START_VALIDATION': {
      const { sobject, pendingResults } = action.payload;
      const existingRow = state.rowsMap.get(sobject);
      if (!existingRow) {
        return state;
      }
      const rowsMap = new Map(state.rowsMap);
      rowsMap.set(sobject, { ...existingRow, loading: true, validationResults: pendingResults });
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'FINISH_VALIDATION': {
      const { sobject, pendingResults, impactedRecords, error } = action.payload;
      const existingRow = state.rowsMap.get(sobject);
      // the item could have been removed during validation
      if (!existingRow) {
        return state;
      }
      const rowsMap = new Map(state.rowsMap);
      // The metadata was reloaded or the configuration changed during validation, so what was validated is not what is shown
      if (existingRow.validationResults !== pendingResults) {
        // A newer validation or the first load of the metadata stops loading on its own
        const isLoadingSomethingElse = !!existingRow.validationResults || !existingRow.metadata;
        rowsMap.set(sobject, { ...existingRow, loading: existingRow.loading && isLoadingSomethingElse });
        return { ...state, rowsMap };
      }
      const row: MetadataRow = {
        ...existingRow,
        loading: false,
        validationResults: { impactedRecords: impactedRecords ?? undefined, error, isValid: !error },
      };
      row.isValid = isValidRow(row);
      rowsMap.set(sobject, row);
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
    case 'METADATA_ERROR': {
      const { sobject, error } = action.payload;
      const existingRow = state.rowsMap.get(sobject);
      if (!existingRow) {
        return state;
      }
      const rowsMap = new Map(state.rowsMap);
      rowsMap.set(sobject, { ...existingRow, loading: false, loadError: error });
      return { ...state, rowsMap, allRowsValid: Array.from(rowsMap.values()).every((row) => row.isValid) };
    }
  }
}

export function useMassUpdateFieldItems(org: SalesforceOrgUi, selectedSObjects: string[]) {
  const isMounted = useRef(true);
  const currentSelectedObjects = useRef(new Set<string>());
  const currentOrg = useRef(org);

  const rows = useAtomValue(fromMassUpdateState.rowsState);
  const [_rowsMap, setRowsMap] = useAtom(fromMassUpdateState.rowsMapState);

  const [{ allRowsValid, rowsMap }, dispatch] = useReducer(reducer, {
    rowsMap: _rowsMap,
    allRowsValid: Array.from(_rowsMap.values()).every((row) => row.isValid),
    loading: false,
  });

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  // Has to be before the effect that loads the metadata, which relies on this
  useEffect(() => {
    currentOrg.current = org;
  }, [org]);

  useEffect(() => {
    setRowsMap(rowsMap);
  }, [rowsMap, setRowsMap]);

  useNonInitialEffect(() => {
    dispatch({ type: 'RESET' });
  }, [org]);

  const clearResults = useCallback(() => {
    dispatch({ type: 'CLEAR_DEPLOYMENT_RESULTS' });
  }, []);

  /** Check this before using a response, the same object can be selected in another org by then */
  const isSelected = useCallback(
    (sobject: string) => isMounted.current && currentOrg.current === org && currentSelectedObjects.current.has(sobject),
    [org],
  );

  /**
   * Fetch metadata for all selected objects
   * If the user changes selection while this is running, then the results will be ignored
   * or skipped depending on the timing of the change
   */
  const getObjectsMetadata = useCallback(
    async (sobjects: string[]) => {
      dispatch({ type: 'OBJECTS_SELECTED', payload: { sobjects } });

      for (const sobject of sobjects) {
        if (!isSelected(sobject)) {
          logger.log(`Skipping metadata fetch for ${sobject}, no longer selected.`);
          continue;
        }
        try {
          const metadata = await describeSObject(org, sobject);
          if (isSelected(sobject)) {
            dispatch({ type: 'METADATA_LOADED', payload: { sobject, metadata: metadata.data } });
          }
        } catch (ex) {
          tracker.error('Error fetching metadata for update records', ex);
          logger.warn('Could not fetch metadata for object', ex);
          if (isSelected(sobject)) {
            dispatch({ type: 'METADATA_ERROR', payload: { sobject, error: getErrorMessage(ex) } });
          }
        }
      }
    },
    [isSelected, org],
  );

  const validateRowRecords = useCallback(
    async (sobject: string) => {
      const pendingResults = getPendingValidationResults();
      try {
        const row = rowsMap.get(sobject);
        if (!row) {
          return;
        }
        dispatch({ type: 'START_VALIDATION', payload: { sobject, pendingResults } });
        const soql = getValidationSoqlQuery(row);
        if (!soql) {
          return;
        }
        const results = await query(org, soql);
        if (isMounted.current) {
          dispatch({
            type: 'FINISH_VALIDATION',
            payload: { sobject, pendingResults, impactedRecords: results.queryResults.totalSize, error: null },
          });
        }
      } catch (ex) {
        logger.warn('Could not fetch record count', ex);
        if (isMounted.current) {
          dispatch({ type: 'FINISH_VALIDATION', payload: { sobject, pendingResults, impactedRecords: null, error: getErrorMessage(ex) } });
        }
      }
    },
    [org, rowsMap],
  );

  const validateAllRowRecords = useCallback(async () => {
    const validations = rows.map((row) => ({ row, pendingResults: getPendingValidationResults() }));
    validations.forEach(({ row: { sobject }, pendingResults }) =>
      dispatch({ type: 'START_VALIDATION', payload: { sobject, pendingResults } }),
    );
    for (const { row, pendingResults } of validations) {
      if (!isMounted.current) {
        break;
      }
      const { sobject } = row;
      try {
        const soql = getValidationSoqlQuery(row);
        if (!soql) {
          return;
        }
        const results = await query(org, soql);
        if (isMounted.current) {
          dispatch({
            type: 'FINISH_VALIDATION',
            payload: { sobject, pendingResults, impactedRecords: results.queryResults.totalSize, error: null },
          });
        }
      } catch (ex) {
        logger.warn('Could not fetch record count', ex);
        if (isMounted.current) {
          dispatch({ type: 'FINISH_VALIDATION', payload: { sobject, pendingResults, impactedRecords: null, error: getErrorMessage(ex) } });
        }
      }
    }
  }, [org, rows]);

  const onFieldSelected = useCallback((configIndex: number, sobject: string, selectedField: string) => {
    dispatch({ type: 'FIELD_SELECTION_CHANGED', payload: { sobject, selectedField, configIndex } });
  }, []);

  const fetchChildFields = useCallback(
    async (item: ListItem): Promise<ListItem[]> => {
      if (isPolymorphicTargetItem(item)) {
        const { relationshipPath, sobject: relatedSobject } = item.meta as PolymorphicTargetMeta;
        const { data } = await describeSObject(org, relatedSobject);
        return getListItemsFromFieldWithRelatedItems(sortQueryFields(data.fields), item.id, relationshipPath);
      }
      const field = item.meta as Field;
      if (!Array.isArray(field.referenceTo) || field.referenceTo.length <= 0) {
        return [];
      }
      // Let the user pick which object to read from rather than silently traversing the first one.
      if (isPolymorphicReference(field)) {
        return getPolymorphicTargetListItems(field, item.id);
      }
      const { data } = await describeSObject(org, field.referenceTo[0]);
      return getListItemsFromFieldWithRelatedItems(sortQueryFields(data.fields), item.id);
    },
    [org],
  );

  const onLoadChildFields = useCallback(
    async (sobject: string, item: ListItem): Promise<ListItem[]> => {
      const childFields = await fetchChildFields(item);
      if (isSelected(sobject)) {
        dispatch({ type: 'CHILD_FIELDS_LOADED', payload: { sobject, parentId: item.id, childFields } });
      }
      return childFields;
    },
    [fetchChildFields, isSelected],
  );

  /** Load the metadata again for all selected objects. Everything the user configured is kept, except fields that are gone */
  const reloadMetadata = useCallback(async () => {
    for (const { sobject, valueFields: priorValueFields } of rows) {
      if (!isSelected(sobject)) {
        continue;
      }
      try {
        const { data: metadata } = await describeSObject(org, sobject);
        const valueFields = await reloadListItems(
          priorValueFields,
          getListItemsFromFieldWithRelatedItems(sortQueryFields(metadata.fields)),
          fetchChildFields,
        );
        if (isSelected(sobject)) {
          dispatch({ type: 'METADATA_RELOADED', payload: { sobject, metadata, valueFields } });
        }
      } catch (ex) {
        logger.warn('Could not reload metadata for object', ex);
        if (isSelected(sobject)) {
          tracker.error('Error reloading metadata for update records', ex);
          dispatch({ type: 'METADATA_ERROR', payload: { sobject, error: getErrorMessage(ex) } });
        }
      }
    }
  }, [fetchChildFields, isSelected, org, rows]);

  /** Handle added / removed sobjects */
  useEffect(() => {
    currentSelectedObjects.current = new Set(selectedSObjects || []);
    if (selectedSObjects) {
      const selectedSObjectsSet = new Set(selectedSObjects);
      const existingItemsSet = new Set(rows.map((row) => row.sobject));
      const newObjects: string[] = [];
      const removedObjects: string[] = [];
      // add new items
      selectedSObjects.forEach((sobject) => {
        if (!existingItemsSet.has(sobject)) {
          newObjects.push(sobject);
        }
      });
      // remove old items
      rows.forEach(({ sobject }) => {
        if (!selectedSObjectsSet.has(sobject)) {
          removedObjects.push(sobject);
        }
      });
      if (newObjects.length) {
        getObjectsMetadata(newObjects);
      }
      if (removedObjects.length) {
        dispatch({ type: 'OBJECTS_REMOVED', payload: { sobjects: removedObjects } });
      }
    }
  }, [getObjectsMetadata, rows, selectedSObjects]);

  function applyCommonField(configIndex: number, selectedField: string) {
    dispatch({ type: 'COMMON_FIELD_SELECTED', payload: { selectedField, configIndex } });
  }

  function applyCommonOption(configIndex: number, option: TransformationOption, staticValue?: string) {
    dispatch({ type: 'COMMON_OPTION_SELECTED', payload: { option, staticValue, configIndex } });
  }

  function applyCommonCriteria(configIndex: number, criteria: TransformationCriteria, whereClause?: string) {
    dispatch({ type: 'COMMON_CRITERIA_SELECTED', payload: { criteria, whereClause, configIndex } });
  }

  function handleOptionChange(configIndex: number, sobject: string, transformationOptions: TransformationOptions) {
    dispatch({ type: 'TRANSFORMATION_OPTION_CHANGED', payload: { sobject, transformationOptions, configIndex } });
  }

  function handleRecordLimitChange(sobject: string, limit: Maybe<number>) {
    dispatch({ type: 'RECORD_LIMIT_CHANGED', payload: { sobject, limit } });
  }

  function handleAddField(sobject: string) {
    dispatch({ type: 'ADD_FIELD', payload: { sobject } });
  }

  function handleRemoveField(sobject: string, configIndex: number) {
    dispatch({ type: 'REMOVE_FIELD', payload: { sobject, configIndex } });
  }

  return {
    reloadMetadata,
    clearResults,
    rows,
    allRowsValid,
    onFieldSelected,
    onLoadChildFields,
    applyCommonField,
    applyCommonOption,
    applyCommonCriteria,
    handleOptionChange,
    handleRecordLimitChange,
    handleAddField,
    handleRemoveField,
    validateAllRowRecords,
    validateRowRecords,
  };
}
