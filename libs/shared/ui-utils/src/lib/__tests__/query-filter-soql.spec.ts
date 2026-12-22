import { ExpressionConditionType, ExpressionType } from '@jetstream/types';
import { composeQuery, HavingClause } from '@jetstreamapp/soql-parser-js';
import { describe, expect, it } from 'vitest';
import { convertFiltersToWhereClause } from '../shared-ui-utils';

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
