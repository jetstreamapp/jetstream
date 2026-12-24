import { QueryFieldWithPolymorphic, QueryResultsColumn } from '@jetstream/types';
import { composeQuery, parseQuery } from '@jetstreamapp/soql-parser-js';
import { describe, expect, it } from 'vitest';
import { buildSelectedQueryFields, expandFieldSetsFromColumns, isFieldCoveredByFieldSet, mergeFieldSets } from '../utils';

function makeField(field: string, custom?: boolean): QueryFieldWithPolymorphic {
  return { field, polymorphicObj: undefined, metadata: custom === undefined ? undefined : ({ name: field, custom } as any) } as any;
}

function makeColumn(columnFullPath: string, childColumnPaths?: QueryResultsColumn[]): QueryResultsColumn {
  return { columnFullPath, columnName: columnFullPath.split('.').pop() || columnFullPath, childColumnPaths } as QueryResultsColumn;
}

describe('mergeFieldSets', () => {
  it('keeps a set on its own or merged with itself', () => {
    expect(mergeFieldSets(undefined, 'CUSTOM')).toBe('CUSTOM');
    expect(mergeFieldSets('STANDARD', 'STANDARD')).toBe('STANDARD');
  });

  it('combines two different sets into ALL, since a query allows one FIELDS()', () => {
    expect(mergeFieldSets('STANDARD', 'CUSTOM')).toBe('ALL');
    expect(mergeFieldSets('ALL', 'STANDARD')).toBe('ALL');
  });
});

describe('isFieldCoveredByFieldSet', () => {
  it('matches standard and custom fields to their set', () => {
    expect(isFieldCoveredByFieldSet(makeField('Name', false), 'STANDARD')).toBe(true);
    expect(isFieldCoveredByFieldSet(makeField('Custom__c', true), 'STANDARD')).toBe(false);
    expect(isFieldCoveredByFieldSet(makeField('Custom__c', true), 'CUSTOM')).toBe(true);
  });

  it('never covers a related field', () => {
    expect(isFieldCoveredByFieldSet(makeField('Owner.Name', false), 'ALL')).toBe(false);
  });

  it('only treats a field without metadata as covered by ALL', () => {
    expect(isFieldCoveredByFieldSet(makeField('Unknown'), 'STANDARD')).toBe(false);
    expect(isFieldCoveredByFieldSet(makeField('Unknown'), 'CUSTOM')).toBe(false);
    expect(isFieldCoveredByFieldSet(makeField('Unknown'), 'ALL')).toBe(true);
  });
});

describe('buildSelectedQueryFields', () => {
  function compose(...args: Parameters<typeof buildSelectedQueryFields>) {
    return composeQuery({ sObject: 'Opportunity', fields: buildSelectedQueryFields(...args) });
  }

  it('drops covered fields and keeps the rest', () => {
    expect(compose('STANDARD', [makeField('Id', false), makeField('Custom__c', true)])).toBe(
      'SELECT FIELDS(STANDARD), Custom__c FROM Opportunity',
    );
  });

  it('keeps a covered field that has an aliased function, which is a separate column', () => {
    const fieldFunctions = {
      StageName: [
        { fn: 'toLabel', alias: 'StageLabel' },
        { fn: 'FORMAT', alias: null },
      ],
      Name: [{ fn: 'toLabel', alias: null }],
    };
    expect(compose('STANDARD', [makeField('StageName', false), makeField('Name', false)], fieldFunctions)).toBe(
      'SELECT FIELDS(STANDARD), toLabel(StageName) StageLabel FROM Opportunity',
    );
  });
});

describe('expandFieldSetsFromColumns', () => {
  it('replaces FIELDS() in place with the result columns and keeps subqueries, expanding them too', () => {
    const query = parseQuery('SELECT Owner.Name, FIELDS(STANDARD), (SELECT FIELDS(STANDARD) FROM Contacts) FROM Account');
    const columns = [
      makeColumn('Owner.Name'),
      makeColumn('Id'),
      makeColumn('Name'),
      makeColumn('Contacts', [makeColumn('Contacts.Id'), makeColumn('Contacts.Email')]),
    ];
    const fields = expandFieldSetsFromColumns(query.fields, columns);

    expect(composeQuery({ ...query, fields })).toBe('SELECT Owner.Name, Id, Name, (SELECT Id, Email FROM Contacts) FROM Account');
    expect(composeQuery(query)).toBe('SELECT Owner.Name, FIELDS(STANDARD), (SELECT FIELDS(STANDARD) FROM Contacts) FROM Account');
  });

  // Salesforce returns no column for the alias, only the records have it
  it('keeps an aliased function next to the field FIELDS() returned', () => {
    const query = parseQuery('SELECT FIELDS(STANDARD), toLabel(StageName) StageLabel FROM Opportunity');
    const fields = expandFieldSetsFromColumns(query.fields, [makeColumn('Id'), makeColumn('StageName')]);

    expect(composeQuery({ ...query, fields })).toBe('SELECT Id, StageName, toLabel(StageName) StageLabel FROM Opportunity');
  });

  it('does not turn a column named after an alias into a field', () => {
    const query = parseQuery('SELECT FIELDS(STANDARD), toLabel(StageName) StageLabel FROM Opportunity');
    const fields = expandFieldSetsFromColumns(query.fields, [makeColumn('Id'), makeColumn('StageName'), makeColumn('StageLabel')]);

    expect(composeQuery({ ...query, fields })).toBe('SELECT Id, StageName, toLabel(StageName) StageLabel FROM Opportunity');
  });

  it('keeps functions and TYPEOF as written instead of listing their columns as plain fields', () => {
    const soql = 'SELECT convertCurrency(Amount), TYPEOF What WHEN Account THEN Name ELSE Id END, FIELDS(CUSTOM) FROM Opportunity';
    const query = parseQuery(soql);
    const columns = [makeColumn('Amount'), makeColumn('What.Name'), makeColumn('What.Id'), makeColumn('Custom__c')];
    const fields = expandFieldSetsFromColumns(query.fields, columns);

    expect(composeQuery({ ...query, fields })).toBe(soql.replace('FIELDS(CUSTOM)', 'Custom__c'));
  });

  it('leaves FIELDS() in place when there are no columns to expand it into', () => {
    const soql = 'SELECT Id, (SELECT FIELDS(STANDARD) FROM Contacts) FROM Account';
    const query = parseQuery(soql);

    expect(composeQuery({ ...query, fields: expandFieldSetsFromColumns(query.fields, [makeColumn('Id'), makeColumn('Contacts')]) })).toBe(
      soql,
    );
    expect(composeQuery({ ...query, fields: expandFieldSetsFromColumns(query.fields, undefined) })).toBe(soql);
  });

  it('matches FIELDS() and subqueries regardless of casing', () => {
    const query = parseQuery('SELECT fields(standard), (SELECT Id FROM contacts) FROM Account');
    const fields = expandFieldSetsFromColumns(query.fields, [makeColumn('Id'), makeColumn('Contacts', [makeColumn('Contacts.Id')])]);

    expect(composeQuery({ ...query, fields })).toBe('SELECT Id, (SELECT Id FROM contacts) FROM Account');
  });

  it('leaves a query without FIELDS() as it was', () => {
    const query = parseQuery('SELECT Id, Name FROM Account');
    expect(composeQuery({ ...query, fields: expandFieldSetsFromColumns(query.fields, [makeColumn('Name'), makeColumn('Id')]) })).toBe(
      'SELECT Id, Name FROM Account',
    );
  });
});
