import { ExpressionConditionType, ExpressionType, QueryFilterOperator } from '@jetstream/types';
import { composeQuery, HavingClause, WhereClause } from '@jetstreamapp/soql-parser-js';
import { describe, expect, it } from 'vitest';
import { convertFiltersToWhereClause, getOperatorFromWhereClause } from '../shared-ui-utils';
import { escapeSoqlString, unescapeSoqlString } from '../soql-string-utils';

function createRow(key: number, selected: Partial<ExpressionConditionType['selected']>): ExpressionConditionType {
  return {
    key,
    selected: { resource: 'Id', resourceGroup: null, function: null, operator: 'eq', value: '', ...selected },
  };
}

describe('convertFiltersToWhereClause', () => {
  it('includes the function for conditions inside and outside of a group', () => {
    const having: ExpressionType = {
      action: 'AND',
      rows: [
        createRow(0, { resource: 'Amount', function: 'SUM', operator: 'gt', value: '100', resourceMeta: { type: 'currency' } }),
        {
          key: 1,
          action: 'OR',
          rows: [
            createRow(2, { resource: 'Id', function: 'COUNT', operator: 'gt', value: '5', resourceMeta: { type: 'id' } }),
            createRow(3, { resource: 'Name', operator: 'doesNotContain', value: 'x', resourceMeta: { type: 'string' } }),
          ],
        },
      ],
    };

    const soql = composeQuery({
      fields: [{ type: 'Field', field: 'Name' }],
      sObject: 'Account',
      groupBy: { field: 'Name' },
      having: convertFiltersToWhereClause<HavingClause>(having),
    });

    expect(soql).toContain(`HAVING SUM(Amount) > 100 AND (COUNT(Id) > 5 OR (NOT Name LIKE '%x%'))`);
  });
});

describe('convertFiltersToWhereClause values', () => {
  function composeWhere(selected: Partial<ExpressionConditionType['selected']>) {
    const soql = composeQuery({
      fields: [{ type: 'Field', field: 'Id' }],
      sObject: 'Account',
      where: convertFiltersToWhereClause<WhereClause>({
        action: 'AND',
        rows: [createRow(0, { resource: 'Name', resourceMeta: { type: 'string' }, ...selected })],
      }),
    });
    return soql.split(' WHERE ')[1];
  }

  it.each<[Partial<ExpressionConditionType['selected']>, string]>([
    [{ operator: 'eq', value: '50%' }, `Name = '50%'`],
    [{ operator: 'contains', value: '50%' }, String.raw`Name LIKE '%50\%%'`],
    [{ operator: 'contains', value: String.raw`a\_b` }, String.raw`Name LIKE '%a\\_b%'`],
    [{ operator: 'contains', value: String.raw`a\_b'c`, hasLikeEscapes: true }, String.raw`Name LIKE '%a\_b\'c%'`],
    [{ operator: 'eq', value: String.raw`a\_b`, hasLikeEscapes: true }, `Name = 'a_b'`],
    [{ operator: 'in', value: ' a \n\nb\nnull' }, `Name IN ('a', 'b', 'null')`],
    [{ operator: 'in', value: [' a ', ''] }, `Name IN (' a ', null)`],
  ])('writes %j as %s', (selected, expected) => {
    expect(composeWhere(selected)).toBe(expected);
  });
});

describe('unescapeSoqlString', () => {
  it.each([[`100%`], [`O'Brien`], [String.raw`C:\temp`], [String.raw`\'`], [String.raw`\\%`], ['a\nb\tc'], ['']])(
    'reverses escapeSoqlString for %s',
    (value) => {
      expect(unescapeSoqlString(escapeSoqlString(value))).toBe(value);
    },
  );
});

describe('getOperatorFromWhereClause', () => {
  it.each<[string, QueryFilterOperator]>([
    [`'%'`, 'contains'],
    [`'%a%'`, 'contains'],
    [`%a%`, 'contains'],
    [`'%a'`, 'endsWith'],
    [String.raw`'%100\%'`, 'endsWith'],
    [String.raw`'%C:\\%'`, 'contains'],
    [`'a%'`, 'startsWith'],
  ])('uses the wildcards in LIKE %s', (value, expected) => {
    expect(getOperatorFromWhereClause('LIKE', value)).toBe(expected);
  });
});
