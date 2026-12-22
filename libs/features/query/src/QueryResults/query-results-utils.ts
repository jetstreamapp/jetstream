import { getErrorMessage, getListedColumnNames, isFieldSetFunction, REGEX } from '@jetstream/shared/utils';
import { ErrorResult, QueryResult, SalesforceRecord, SobjectCollectionResponse } from '@jetstream/types';
import { getField, isFieldSubquery, FieldType as QueryFieldType } from '@jetstreamapp/soql-parser-js';

/**
 * SOQL for the records a lookup column points at. FIELDS(STANDARD) gives a useful starting set of columns
 * without knowing anything about the object, but the Tooling API does not support it.
 * Anything that is not a well-formed Id is dropped, since the values are written into the SOQL as-is.
 */
export function buildRelatedRecordsSoql(sobject: string, recordIds: string[], isTooling: boolean) {
  const fields = isTooling ? 'Id' : 'FIELDS(STANDARD)';
  const idList = recordIds
    .filter((recordId) => REGEX.SFDC_ID.test(recordId))
    .map((recordId) => `'${recordId}'`)
    .join(', ');
  return `SELECT ${fields} FROM ${sobject} WHERE Id IN (${idList})`;
}

/**
 * The Bulk API rejects FIELDS(), so it is replaced with the columns it expanded to in the results.
 * Only fields of the queried object are added - related and subquery fields are already listed explicitly.
 * Call this before subqueries are removed so their columns are not mistaken for fields of the queried object.
 */
export function replaceFieldSetsWithColumns(queryFields: QueryFieldType[], columns: string[]): QueryFieldType[] {
  if (!queryFields.some(isFieldSetFunction)) {
    return queryFields;
  }
  const remainingFields = queryFields.filter((field) => !isFieldSetFunction(field));
  const listedColumns = getListedColumnNames(remainingFields);
  const expandedColumns = columns.filter((column) => !column.includes('.') && !listedColumns.has(column.toLowerCase()));
  return [...expandedColumns.map((column) => getField(column)), ...remainingFields];
}

export function getTotalRecordCount(queryResult: QueryResult<unknown>, records: unknown[]) {
  if (queryResult.done) {
    // A COUNT() query returns no records, so totalSize is the only place the count exists
    return records.length || Math.max(queryResult.totalSize, 0);
  }
  // Big objects report -1 as totalSize
  return queryResult.totalSize < 0 ? queryResult.totalSize + 1 : queryResult.totalSize;
}

/**
 * Applies `columnOrder` to a subquery's own fields.
 *
 * The displayed columns are a flattened view of the query, so a subquery containing TYPEOF or FIELDS()
 * shows more columns than it has AST fields. Applying that permutation to the fields array would
 * reorder against the wrong list, so bail unless it maps onto the fields 1:1.
 */
export function applyColumnOrderToFields(subqueryFields: QueryFieldType[], columnOrder: number[]): QueryFieldType[] | null {
  if (columnOrder.length !== subqueryFields.length) {
    return null;
  }
  const reordered = columnOrder.map((index) => subqueryFields[index]);
  return reordered.every(Boolean) ? reordered : null;
}

/**
 * Returns a copy of `fields` with the subquery at `relationshipPathSegments` having its own fields reordered.
 * Recurses one relationship segment at a time so nested subqueries can be targeted.
 * Returns null when the path does not resolve, so the caller can leave the query alone.
 */
export function reorderSubqueryFields(
  fields: QueryFieldType[],
  relationshipPathSegments: string[],
  columnOrder: number[],
): QueryFieldType[] | null {
  const [relationshipName, ...remainingSegments] = relationshipPathSegments;
  if (!relationshipName) {
    return null;
  }
  let didResolve = false;
  const updatedFields = fields.map((field) => {
    if (!isFieldSubquery(field) || field.subquery.relationshipName.toLowerCase() !== relationshipName.toLowerCase()) {
      return field;
    }
    const subqueryFields = field.subquery.fields || [];
    const nestedFields = remainingSegments.length
      ? reorderSubqueryFields(subqueryFields, remainingSegments, columnOrder)
      : applyColumnOrderToFields(subqueryFields, columnOrder);
    if (!nestedFields) {
      return field;
    }
    didResolve = true;
    return { ...field, subquery: { ...field.subquery, fields: nestedFields } };
  });
  return didResolve ? updatedFields : null;
}

function buildFailedBatchResults(records: SalesforceRecord[], message: string): ErrorResult[] {
  return records.map(({ Id }) => ({ id: Id, success: false, errors: [{ message, statusCode: 'UNKNOWN_EXCEPTION', fields: [] }] }));
}

/**
 * Update records one batch per request, returning one result per record in submit order.
 *
 * Once any batch was saved, a batch whose request fails is reported as failed records rather than thrown - otherwise the
 * caller would treat records that were already updated in Salesforce as unsaved. Throws when nothing was saved.
 */
export async function updateRecordsInBatches(
  batches: SalesforceRecord[][],
  updateBatch: (records: SalesforceRecord[]) => Promise<SobjectCollectionResponse>,
  { serialMode }: { serialMode: boolean },
): Promise<SobjectCollectionResponse> {
  const outcomes: PromiseSettledResult<SobjectCollectionResponse>[] = [];
  if (serialMode) {
    for (const batch of batches) {
      const [outcome] = await Promise.allSettled([updateBatch(batch)]);
      outcomes.push(outcome);
      if (outcome.status === 'rejected') {
        break;
      }
    }
  } else {
    outcomes.push(...(await Promise.allSettled(batches.map(updateBatch))));
  }

  const firstFailure = outcomes.find((outcome) => outcome.status === 'rejected');
  if (firstFailure && !outcomes.some((outcome) => outcome.status === 'fulfilled')) {
    throw firstFailure.reason;
  }

  return batches.flatMap((batch, i) => {
    const outcome = outcomes[i];
    if (!outcome) {
      return buildFailedBatchResults(batch, 'Not saved because an earlier batch failed.');
    }
    return outcome.status === 'fulfilled' ? outcome.value : buildFailedBatchResults(batch, getErrorMessage(outcome.reason));
  });
}
