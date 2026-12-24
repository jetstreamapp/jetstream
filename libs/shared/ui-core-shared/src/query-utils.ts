import { convertFiltersToWhereClause } from '@jetstream/shared/ui-utils';
import { expandFieldSetsFromColumns, groupByFlat, walkSubqueries } from '@jetstream/shared/utils';
import {
  ErrorResult,
  ExpressionType,
  Field,
  FieldType,
  Maybe,
  QueryResultsColumn,
  SalesforceRecord,
  SoqlQueryFormatOptions,
} from '@jetstream/types';
import { HavingClause, Query, Subquery, WhereClause, composeQuery, getFlattenedFields } from '@jetstreamapp/soql-parser-js';
import { formatISO } from 'date-fns/formatISO';
import { isValid as isDateValid } from 'date-fns/isValid';
import { parseISO } from 'date-fns/parseISO';
import isNil from 'lodash/isNil';
import isNumber from 'lodash/isNumber';
import isString from 'lodash/isString';

export interface EditFromErrors {
  hasErrors: boolean;
  generalErrors: string[];
  fieldErrors: Record<string, string | undefined>;
}

const DATE_FIELD_TYPES = new Set<FieldType>(['date', 'datetime']);
const TIME_FIELD_TYPES = new Set<FieldType>(['time']);
const NUMBER_TYPES = new Set<FieldType>(['int', 'double', 'currency', 'percent']);

export function composeSoqlQuery(
  query: Query,
  soqlQueryFormatOptions: SoqlQueryFormatOptions,
  whereExpression: ExpressionType,
  havingClauses?: ExpressionType,
) {
  const composedQuery: Query = {
    ...query,
    where: convertFiltersToWhereClause<WhereClause>(whereExpression),
    having: havingClauses ? convertFiltersToWhereClause<HavingClause>(havingClauses) : undefined,
  };
  try {
    return composeQuery(composedQuery, { format: true, formatOptions: soqlQueryFormatOptions });
  } catch (ex) {
    // The formatter puts each IN value on its own line and overflows the call stack with 100K+ values.
    // This runs while the user edits filters, so fall back to unformatted SOQL instead of crashing the page.
    if (ex instanceof RangeError) {
      return composeQuery(composedQuery, { format: false });
    }
    throw ex;
  }
}

/**
 * Ensure all data is in correct format
 * If a text input has invalid characters, it will be set to NaN to allow invalid detection in validateEditForm
 *
 * returns cloned object
 *
 * @param sobjectFields
 * @param record
 */
export function transformEditForm(sobjectFields: Field[], record: SalesforceRecord): SalesforceRecord {
  record = { ...record };
  const fieldsByName = groupByFlat(sobjectFields, 'name');
  Object.keys(record).forEach((fieldName) => {
    const field = fieldsByName[fieldName];
    const value = record[fieldName];
    if (value === undefined) {
      // undefined means "not modified" - it must not be treated as a cleared value or override the original record on clone
      delete record[fieldName];
      return;
    }
    if (NUMBER_TYPES.has(field.type) && !isNumber(value) && value) {
      record[fieldName] = Number.parseFloat(value);
    } else if (NUMBER_TYPES.has(field.type) && !isNumber(value) && !value) {
      // ensure value is not empty string, as that ends up being coerced to 0
      record[fieldName] = null;
    } else if (DATE_FIELD_TYPES.has(field.type) && isString(value) && value) {
      // Only transform when the value is a parseable ISO date; otherwise leave it untouched so an
      // unparseable value surfaces as a Salesforce validation error rather than throwing here.
      const parsedValue = parseISO(value);
      if (isDateValid(parsedValue)) {
        if (field.type === 'date') {
          record[fieldName] = formatISO(parsedValue, { representation: 'date' });
        } else {
          // this converts to UTC
          record[fieldName] = parsedValue.toISOString();
        }
      }
    } else if (TIME_FIELD_TYPES.has(field.type) && isString(value) && value) {
      // Without Z, salesforce will modify the timezone
      record[fieldName] = `${value}Z`;
    }
  });
  return record;
}

/**
 * Combine original record and modified record and set all non-creatable fields to undefined
 */
export function combineRecordsForClone(
  sobjectFields: Field[],
  initialRecord: SalesforceRecord,
  modifiedRecord: SalesforceRecord,
): SalesforceRecord {
  const clonedRecord = { ...initialRecord, ...modifiedRecord };
  sobjectFields.forEach((field) => {
    if (!field.createable) {
      clonedRecord[field.name] = undefined;
    } else if (clonedRecord[field.name] === null) {
      clonedRecord[field.name] = undefined;
    }
  });
  // Record includes a bunch of related record data so we can show the name of the related record
  // but this will cause errors on record action, so we need to remove it
  Object.keys(clonedRecord).forEach((fieldName) => {
    if (typeof clonedRecord[fieldName] === 'object' && clonedRecord[fieldName] !== null && fieldName !== 'attributes') {
      clonedRecord[fieldName] = undefined;
    }
  });
  return JSON.parse(JSON.stringify(clonedRecord));
}

/**
 * Validate all input fields that have been modified
 *
 * @param sobjectFields
 * @param record
 */
export function validateEditForm(sobjectFields: Field[], record: SalesforceRecord): EditFromErrors {
  const fieldsByName = groupByFlat(sobjectFields, 'name');
  const output: EditFromErrors = { hasErrors: false, generalErrors: [], fieldErrors: {} };
  output.fieldErrors = Object.keys(record).reduce((fieldErrors: Record<string, string>, fieldName) => {
    const field = fieldsByName[fieldName];
    const value = record[fieldName];
    if (field) {
      if (!field.nillable && value === null) {
        output.hasErrors = true;
        fieldErrors[fieldName] = 'Complete this field';
      } else if (NUMBER_TYPES.has(field.type) && !isNil(value) && value !== '' && !Number.isFinite(value)) {
        output.hasErrors = true;
        fieldErrors[fieldName] = 'Enter a valid value';
      }
    }
    return fieldErrors;
  }, {});
  return output;
}

export function handleEditFormErrorResponse(result: ErrorResult, includeFieldErrorsInGeneral = true): EditFromErrors {
  const output: EditFromErrors = { hasErrors: false, generalErrors: [], fieldErrors: {} };

  result.errors.forEach((error) => {
    output.hasErrors = true;
    if (error.fields.length) {
      error.fields.forEach((field) => {
        if (error.statusCode === 'REQUIRED_FIELD_MISSING') {
          output.fieldErrors[field] = 'Complete this field';
        } else {
          output.fieldErrors[field] = error.message;
        }
      });
      if (includeFieldErrorsInGeneral) {
        output.generalErrors.push(`${error.statusCode}: ${error.message}`);
      }
    } else {
      output.generalErrors.push(`${error.statusCode}: ${error.message}`);
    }
  });
  return output;
}

/**
 * Get an object with the subquery relationship path as the key and the flattened fields for each child part
 * Recurses into nested subqueries, e.x. `{ Contacts: [...], 'Contacts.Cases': [...] }`
 *
 * Pass the columns Salesforce returned so a subquery using `FIELDS()` lists the fields it expanded to.
 */
export function getFlattenSubqueryFlattenedFieldMap(
  query: Maybe<Query | Subquery>,
  columns?: Maybe<QueryResultsColumn[]>,
): Record<string, string[]> {
  const output: Record<string, string[]> = {};
  for (const { subquery, relationshipPath } of walkSubqueries(expandFieldSetsFromColumns(query?.fields, columns))) {
    output[relationshipPath] = getFlattenedFields(subquery);
  }
  return output;
}
