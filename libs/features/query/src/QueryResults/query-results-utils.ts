import { isFieldSetFunction, REGEX } from '@jetstream/shared/utils';
import { QueryResult } from '@jetstream/types';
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

/** The result columns a query field already accounts for, lower cased */
function getColumnNamesForQueryField(field: QueryFieldType): string[] {
  switch (field.type) {
    case 'Field':
      return [field.field.toLowerCase()];
    case 'FieldFunctionExpression': {
      // e.x. toLabel(Status__c) returns a Status__c column, or a column named after its alias when it has one
      const columnName = field.alias || (typeof field.parameters[0] === 'string' ? field.parameters[0] : null);
      return columnName ? [columnName.toLowerCase()] : [];
    }
    case 'FieldSubquery':
      return [field.subquery.relationshipName.toLowerCase()];
    default:
      return [];
  }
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
  const listedColumns = new Set(remainingFields.flatMap(getColumnNamesForQueryField));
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
