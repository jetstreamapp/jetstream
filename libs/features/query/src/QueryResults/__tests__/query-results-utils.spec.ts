import { SalesforceRecord, SobjectCollectionResponse } from '@jetstream/types';
import { composeQuery, parseQuery } from '@jetstreamapp/soql-parser-js';
import { describe, expect, it, vi } from 'vitest';
import {
  applyColumnOrderToFields,
  buildRelatedRecordsSoql,
  getTotalRecordCount,
  reorderSubqueryFields,
  replaceFieldSetsWithColumns,
  updateRecordsInBatches,
} from '../query-results-utils';

function subqueryFieldNamesFor(fields: any[], relationshipName: string): string[] {
  const match = fields.find((field) => field.type === 'FieldSubquery' && field.subquery.relationshipName === relationshipName);
  return (match?.subquery.fields || []).map((field: any) => field.field ?? field.rawValue ?? field.type);
}

describe('applyColumnOrderToFields', () => {
  const fields = parseQuery('SELECT Id, Name, Email FROM Contact').fields || [];

  it('reorders when the permutation maps onto the fields 1:1', () => {
    const reordered = applyColumnOrderToFields(fields, [2, 0, 1]);

    expect((reordered || []).map((field: any) => field.field)).toEqual(['Email', 'Id', 'Name']);
  });

  it('bails when the column order has more entries than the subquery has fields', () => {
    // A subquery containing TYPEOF/FIELDS() renders more columns than it has AST fields
    expect(applyColumnOrderToFields(fields, [0, 1, 2, 3])).toBeNull();
  });

  it('bails when the column order has fewer entries than the subquery has fields', () => {
    expect(applyColumnOrderToFields(fields, [1, 0])).toBeNull();
  });

  it('bails on an out of range index rather than dropping the entry', () => {
    expect(applyColumnOrderToFields(fields, [0, 1, 7])).toBeNull();
  });
});

describe('reorderSubqueryFields', () => {
  it('reorders a top level subquery by relationship path', () => {
    const { fields } = parseQuery('SELECT Id, (SELECT Id, Email FROM Contacts) FROM Account');

    const result = reorderSubqueryFields(fields || [], ['Contacts'], [1, 0]);

    expect(subqueryFieldNamesFor(result || [], 'Contacts')).toEqual(['Email', 'Id']);
  });

  it('reorders a nested subquery without touching its parent', () => {
    const { fields } = parseQuery('SELECT Id, (SELECT Id, Name, (SELECT Id, Subject FROM Cases) FROM Contacts) FROM Account');

    const result = reorderSubqueryFields(fields || [], ['Contacts', 'Cases'], [1, 0]);
    const contacts = (result || []).find((field: any) => field.type === 'FieldSubquery') as any;

    expect(subqueryFieldNamesFor(contacts.subquery.fields, 'Cases')).toEqual(['Subject', 'Id']);
    // The parent keeps its own field order
    expect(contacts.subquery.fields.slice(0, 2).map((field: any) => field.field)).toEqual(['Id', 'Name']);
  });

  it('returns null when the relationship path does not resolve', () => {
    const { fields } = parseQuery('SELECT Id, (SELECT Id, Email FROM Contacts) FROM Account');

    expect(reorderSubqueryFields(fields || [], ['Bogus'], [1, 0])).toBeNull();
    expect(reorderSubqueryFields(fields || [], [], [1, 0])).toBeNull();
  });

  it('leaves a TYPEOF subquery alone rather than reordering against the flattened column list', () => {
    // 2 AST fields but 4 displayed columns, so the grid emits a 4 entry permutation
    const { fields } = parseQuery(
      'SELECT Id, (SELECT Id, TYPEOF What WHEN Account THEN Name, Industry ELSE Subject END FROM Tasks) FROM Contact',
    );

    expect(reorderSubqueryFields(fields || [], ['Tasks'], [3, 2, 1, 0])).toBeNull();
  });
});

describe('getTotalRecordCount', () => {
  it('uses totalSize for a COUNT() query, which returns no records', () => {
    const queryResult = { totalSize: 1788, done: true, records: [] };

    expect(getTotalRecordCount(queryResult, queryResult.records)).toBe(1788);
  });

  it('returns 0 when nothing matched', () => {
    const queryResult = { totalSize: 0, done: true, records: [] };

    expect(getTotalRecordCount(queryResult, queryResult.records)).toBe(0);
  });

  it('uses the loaded records once every page is fetched', () => {
    const records = [{ Id: '001000000000001' }, { Id: '001000000000002' }];

    expect(getTotalRecordCount({ totalSize: 2, done: true, records }, records)).toBe(2);
  });

  it('uses the loaded records for a fully fetched big object query, which reports -1 as totalSize', () => {
    const records = [{ Id: '001000000000001' }, { Id: '001000000000002' }];

    expect(getTotalRecordCount({ totalSize: -1, done: true, records }, records)).toBe(2);
  });

  it('does not report a negative count for a big object query with no records', () => {
    const queryResult = { totalSize: -1, done: true, records: [] };

    expect(getTotalRecordCount(queryResult, queryResult.records)).toBe(0);
  });

  it('uses totalSize while more pages remain', () => {
    const records = [{ Id: '001000000000001' }];

    expect(getTotalRecordCount({ totalSize: 5000, done: false, records }, records)).toBe(5000);
  });
});

describe('buildRelatedRecordsSoql', () => {
  const recordIds = ['001000000000001AAA', '001000000000002AAA'];

  it('selects the standard fields for the provided ids', () => {
    const soql = buildRelatedRecordsSoql('Account', recordIds, false);
    expect(soql).toBe("SELECT FIELDS(STANDARD) FROM Account WHERE Id IN ('001000000000001AAA', '001000000000002AAA')");
    expect(parseQuery(soql).sObject).toBe('Account');
  });

  it('drops values that are not well-formed ids', () => {
    expect(buildRelatedRecordsSoql('Account', ['001000000000001AAA', "001' OR Id != '"], false)).toBe(
      "SELECT FIELDS(STANDARD) FROM Account WHERE Id IN ('001000000000001AAA')",
    );
  });

  it('selects only the id for tooling queries', () => {
    expect(buildRelatedRecordsSoql('ApexClass', recordIds, true)).toBe(
      "SELECT Id FROM ApexClass WHERE Id IN ('001000000000001AAA', '001000000000002AAA')",
    );
  });
});

describe('replaceFieldSetsWithColumns', () => {
  function replace(soql: string, columns: string[]) {
    const query = parseQuery(soql);
    return composeQuery({ ...query, fields: replaceFieldSetsWithColumns(query.fields || [], columns) });
  }

  it('replaces FIELDS() with the columns it expanded to', () => {
    expect(replace('SELECT FIELDS(STANDARD) FROM Account', ['Id', 'Name'])).toBe('SELECT Id, Name FROM Account');
  });

  it('does not repeat fields that are already listed and keeps related fields', () => {
    expect(replace('SELECT FIELDS(STANDARD), Owner.Name, Custom__c FROM Account', ['Id', 'custom__c', 'Owner.Name'])).toBe(
      'SELECT Id, Owner.Name, Custom__c FROM Account',
    );
  });

  it('leaves a query without FIELDS() untouched', () => {
    expect(replace('SELECT Id FROM Account', ['Id', 'Name'])).toBe('SELECT Id FROM Account');
  });

  it('does not repeat a field that is listed inside a function', () => {
    expect(replace('SELECT FIELDS(STANDARD), toLabel(Status__c), FORMAT(Amount__c) FROM Account', ['Id', 'Status__c', 'Amount__c'])).toBe(
      'SELECT Id, toLabel(Status__c), FORMAT(Amount__c) FROM Account',
    );
  });

  it('does not repeat the alias of a function', () => {
    expect(replace('SELECT FIELDS(STANDARD), toLabel(Industry) IndustryLabel FROM Account', ['Id', 'Industry', 'IndustryLabel'])).toBe(
      'SELECT Id, Industry, toLabel(Industry) IndustryLabel FROM Account',
    );
  });

  it('does not add a subquery column as a field, whatever its casing', () => {
    expect(replace('SELECT FIELDS(STANDARD), (SELECT Id FROM contacts) FROM Account', ['Id', 'Contacts'])).toBe(
      'SELECT Id, (SELECT Id FROM contacts) FROM Account',
    );
  });
});

describe('updateRecordsInBatches', () => {
  const batches = [[{ Id: '1' }, { Id: '2' }], [{ Id: '3' }], [{ Id: '4' }]] as SalesforceRecord[][];
  const succeed = (records: SalesforceRecord[]) => records.map(({ Id }) => ({ id: Id, success: true, errors: [] })) as any;

  /** Fails the request of any batch that contains one of the ids */
  function buildUpdateBatch(failingIds: string[]) {
    return vi.fn(async (records: SalesforceRecord[]): Promise<SobjectCollectionResponse> => {
      if (records.some(({ Id }) => failingIds.includes(Id))) {
        throw new Error('Request timed out');
      }
      return succeed(records);
    });
  }

  it.each([true, false])('returns the results of every batch in submit order (serialMode: %s)', async (serialMode) => {
    const results = await updateRecordsInBatches(batches, buildUpdateBatch([]), { serialMode });

    expect(results).toEqual(succeed(batches.flat()));
  });

  it('reports the records of a failed request while keeping what other batches saved', async () => {
    const results = await updateRecordsInBatches(batches, buildUpdateBatch(['1']), { serialMode: false });

    expect(results.map(({ success }) => success)).toEqual([false, false, true, true]);
    expect(results[1]).toEqual({
      id: '2',
      success: false,
      errors: [{ message: 'Request timed out', statusCode: 'UNKNOWN_EXCEPTION', fields: [] }],
    });
  });

  it('stops at the first failed request in serial mode and reports the remaining records as not saved', async () => {
    const updateBatch = buildUpdateBatch(['3']);
    const results = await updateRecordsInBatches(batches, updateBatch, { serialMode: true });

    expect(updateBatch).toHaveBeenCalledTimes(2);
    expect(results.map(({ success }) => success)).toEqual([true, true, false, false]);
    expect(results[3]).toMatchObject({ id: '4', errors: [{ message: 'Not saved because an earlier batch failed.' }] });
  });

  it.each([true, false])('throws when nothing was saved (serialMode: %s)', async (serialMode) => {
    await expect(updateRecordsInBatches(batches, buildUpdateBatch(['1', '3', '4']), { serialMode })).rejects.toThrow('Request timed out');
  });
});
