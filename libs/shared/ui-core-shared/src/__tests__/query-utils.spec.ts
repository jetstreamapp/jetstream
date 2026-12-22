import { ExpressionType, Field, SoqlQueryFormatOptions } from '@jetstream/types';
import { Query } from '@jetstreamapp/soql-parser-js';
import { combineRecordsForClone, composeSoqlQuery, transformEditForm } from '../query-utils';

const query: Query = { sObject: 'Account', fields: [{ type: 'Field', field: 'Id' }] };

const formatOptions: SoqlQueryFormatOptions = {
  numIndent: 1,
  fieldMaxLineLength: 60,
  fieldSubqueryParensOnOwnLine: true,
  whereClauseOperatorsIndented: true,
  newLineAfterKeywords: false,
};

function getInFilter(values: string[]): ExpressionType {
  return {
    action: 'AND',
    rows: [
      {
        key: 0,
        selected: { resource: 'Name', resourceGroup: 'Account', resourceType: 'TEXTAREA', function: null, operator: 'in', value: values },
      },
    ],
  };
}

describe('composeSoqlQuery', () => {
  it('should format the query with each IN value on its own line when the list is long', () => {
    const soql = composeSoqlQuery(query, { ...formatOptions, fieldMaxLineLength: 10 }, getInFilter(['value-1', 'value-2']));

    expect(soql.split('\n').map((line) => line.trim())).toEqual(expect.arrayContaining([`WHERE Name IN (`, `'value-1',`, `'value-2'`]));
  });

  it('should return an unformatted query instead of throwing when an IN list is too large to format', () => {
    const values = Array.from({ length: 200_000 }, (_, i) => `${i}`);

    const soql = composeSoqlQuery(query, formatOptions, getInFilter(values));

    const expectedValues = values.map((value) => `'${value}'`).join(', ');
    // Compare as a boolean so a failure does not print a multi-megabyte diff
    expect(soql === `SELECT Id FROM Account WHERE Name IN (${expectedValues})`).toBe(true);
  });
});

const fields = [
  { name: 'Name', type: 'string', createable: true },
  { name: 'Amount', type: 'currency', createable: true },
] as Field[];

describe('transformEditForm', () => {
  it('drops fields that are undefined because they are not modified', () => {
    expect(transformEditForm(fields, { Name: 'Acme', Amount: undefined })).toEqual({ Name: 'Acme' });
    expect(Object.keys(transformEditForm(fields, { Name: undefined, Amount: undefined }))).toEqual([]);
  });

  it('still clears a number the user emptied', () => {
    expect(transformEditForm(fields, { Amount: '' })).toEqual({ Amount: null });
    expect(transformEditForm(fields, { Amount: null })).toEqual({ Amount: null });
  });

  it('keeps the original values of unmodified fields when cloning', () => {
    const modifiedRecord = transformEditForm(fields, { Name: undefined, Amount: undefined });

    expect(combineRecordsForClone(fields, { Name: 'Acme', Amount: 5000 }, modifiedRecord)).toEqual({ Name: 'Acme', Amount: 5000 });
  });
});
