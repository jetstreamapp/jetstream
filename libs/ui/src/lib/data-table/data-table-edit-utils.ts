import { Field, Maybe, SobjectCollectionResponse } from '@jetstream/types';
import { ColumnWithFilter, RowSalesforceRecordWithKey } from './data-table-types';
import { mapSaveErrorsToRow, summarizeRowErrors, validateRow } from './grid/validate-cell-value';

/**
 * Pure helpers for the unsaved edits of the Salesforce records table. Loading records and saving are both slow and
 * can overlap with editing, so neither may assume that the rows are still the ones it started with.
 */

/**
 * Recompute a row's client-validation state from its touched-and-changed cells, preserving any
 * record-level errors from a prior save. Returns a NEW row object (the GridCell memo keys on row
 * identity) with fresh `_fieldErrors`/`_fieldWarnings` and a derived `_saveError` summary.
 */
export function applyValidationToRow(
  row: RowSalesforceRecordWithKey,
  fieldMetadata: Maybe<Record<string, Field>>,
): RowSalesforceRecordWithKey {
  const { fieldErrors, fieldWarnings } = validateRow(row, fieldMetadata);
  const recordErrors = row._recordErrors ?? [];
  return {
    ...row,
    _fieldErrors: fieldErrors,
    _fieldWarnings: fieldWarnings,
    _recordErrors: recordErrors,
    _saveError: summarizeRowErrors(fieldErrors, recordErrors),
  };
}

export function isRowDirty(row: RowSalesforceRecordWithKey): boolean {
  return row._touchedColumns.size > 0 && Array.from(row._touchedColumns).some((col) => row[col] !== row._record[col]);
}

/** Copy the unsaved edits of `previousRows` onto the rows that were rebuilt from the same records. */
export function carryOverEdits(
  rebuiltRows: RowSalesforceRecordWithKey[],
  previousRows: RowSalesforceRecordWithKey[],
): RowSalesforceRecordWithKey[] {
  const editedRowsByKey = new Map(previousRows.filter(isRowDirty).map((row) => [row._key, row]));
  if (!editedRowsByKey.size) {
    return rebuiltRows;
  }
  return rebuiltRows.map((row) => {
    const editedRow = editedRowsByKey.get(row._key);
    if (!editedRow) {
      return row;
    }
    const { _touchedColumns, _fieldErrors, _fieldWarnings, _recordErrors, _saveError } = editedRow;
    const editedValues = Object.fromEntries(Array.from(_touchedColumns, (column) => [column, editedRow[column]]));
    return { ...row, ...editedValues, _touchedColumns, _fieldErrors, _fieldWarnings, _recordErrors, _saveError };
  });
}

/**
 * Apply the results of a save to the current rows: commit the saved values of successful rows and map errors onto failed
 * ones. `savedRows` are the rows as they were submitted, in the same order as `results`. A cell that was edited again while
 * the save was in flight stays dirty.
 *
 * Saved values are written to each row's `_record` in place, because the host exports those same record objects.
 */
export function applySaveResultsToRows({
  currentRows,
  savedRows,
  results,
  columns,
  fieldMetadata,
}: {
  currentRows: RowSalesforceRecordWithKey[];
  savedRows: RowSalesforceRecordWithKey[];
  results: SobjectCollectionResponse;
  columns: ColumnWithFilter<RowSalesforceRecordWithKey>[];
  fieldMetadata: Maybe<Record<string, Field>>;
}): RowSalesforceRecordWithKey[] {
  const outcomeByKey = new Map(savedRows.map((savedRow, i) => [savedRow._key, { savedRow, result: results[i] }]));

  return currentRows.map((row) => {
    const { savedRow, result } = outcomeByKey.get(row._key) ?? {};
    if (!savedRow) {
      const hasStaleErrors = row._saveError || row._recordErrors?.length || Object.keys(row._fieldErrors ?? {}).length;
      return hasStaleErrors && !isRowDirty(row)
        ? { ...row, _touchedColumns: new Set<string>(), _fieldErrors: {}, _fieldWarnings: {}, _recordErrors: [], _saveError: null }
        : row;
    }
    if (!result) {
      return row;
    }
    if (!result.success) {
      // The edit was discarded while it was being saved, so there is nothing left to correct
      if (!isRowDirty(row)) {
        return row;
      }
      const { fieldErrors, recordErrors } = mapSaveErrorsToRow(result, columns);
      return {
        ...row,
        _fieldErrors: fieldErrors,
        _fieldWarnings: {},
        _recordErrors: recordErrors,
        _saveError: summarizeRowErrors(fieldErrors, recordErrors),
      };
    }
    const updatedRow: RowSalesforceRecordWithKey = { ...row, _touchedColumns: new Set(row._touchedColumns), _recordErrors: [] };
    for (const column of savedRow._touchedColumns) {
      if (!(column in updatedRow)) {
        continue;
      }
      updatedRow._record[column] = savedRow[column];
      if (!updatedRow._touchedColumns.has(column) || updatedRow[column] === savedRow[column]) {
        updatedRow[column] = savedRow[column];
        updatedRow._touchedColumns.delete(column);
      }
    }
    return applyValidationToRow(updatedRow, fieldMetadata);
  });
}

/** The saved values by row key, for records that were copied before the save finished. */
export function getSavedValuesByKey(savedRows: RowSalesforceRecordWithKey[], results: SobjectCollectionResponse) {
  return new Map(
    savedRows
      .filter((_, i) => results[i]?.success)
      .map((row) => [row._key, Object.fromEntries(Array.from(row._touchedColumns, (column) => [column, row[column]]))]),
  );
}
