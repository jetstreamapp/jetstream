import { ExpressionType, SoqlQueryFormatOptions } from '@jetstream/types';
import { Query } from '@jetstreamapp/soql-parser-js';
import { composeSoqlQuery } from '../query-utils';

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
