import { normalizeRecipe, to18 } from '@jetstream/data-migration-engine';
import type { DescribeSObjectResult } from '@jetstream/types';
import { parseQuery } from '@jetstreamapp/soql-parser-js';
import { describe, expect, it, vi } from 'vitest';
import { getQuerySelection } from '../query-selection';

vi.mock('@jetstream/ui-core', () => ({ isValidWhereClause: () => true }));

const IDS = [to18('001000000000001'), to18('001000000000002')];

const lookup = (name: string, ...referenceTo: string[]) => ({ name, type: 'reference', referenceTo });
const relationship = (relationshipName: string, childSObject: string, field: string) => ({ relationshipName, childSObject, field });
const OBJECTS: Record<string, { childRelationships: object[]; fields: object[]; queryable?: boolean }> = {
  Account: {
    childRelationships: [
      relationship('Contacts', 'Contact', 'AccountId'),
      relationship('Opportunities', 'Opportunity', 'AccountId'),
      relationship('Tasks', 'Task', 'WhatId'),
      relationship('Histories', 'AccountHistory', 'AccountId'),
      relationship('Hidden__r', 'Hidden__c', 'Account__c'),
      relationship('Twice__r', 'Contact', 'AccountId'),
      relationship('Twice__r', 'Contact', 'Other__c'),
      relationship('Broken__r', 'Broken__c', 'Account__c'),
    ],
    fields: [],
  },
  Contact: {
    childRelationships: [relationship('Cases', 'Case', 'ContactId'), relationship('Events', 'Event', 'WhoId')],
    fields: [lookup('AccountId', 'Account')],
  },
  Opportunity: { childRelationships: [], fields: [lookup('AccountId', 'Account')] },
  Case: { childRelationships: [], fields: [lookup('ContactId', 'Contact')] },
  Task: { childRelationships: [], fields: [lookup('WhatId', 'Account', 'Opportunity')] },
  Event: { childRelationships: [], fields: [lookup('WhoId', 'Contact', 'Lead')] },
  Hidden__c: { childRelationships: [], fields: [] },
};
const describeObject = vi.fn(async (sobject: string) => {
  if (!OBJECTS[sobject]) {
    throw new Error('No connection');
  }
  return { queryable: true, name: sobject, ...OBJECTS[sobject] } as unknown as DescribeSObjectResult;
});

const convert = (soql: string | null, { sobject = 'Account', recordIds = IDS } = {}) =>
  getQuerySelection(
    { orgUniqueId: 'org', sobject, recordIds, includesDeleted: false, parsedQuery: soql ? parseQuery(soql) : null },
    describeObject,
  );

const withSubquery = (subquery: string) => convert(`SELECT Id, (${subquery}) FROM Account`);

describe('getQuerySelection', () => {
  it('starts from exactly the selected records, whatever the query filtered on', async () => {
    const result = await convert("SELECT Name, Owner.Name FROM Account WHERE Industry = 'Energy' LIMIT 5", {
      recordIds: [...IDS, '001000000000001'],
    });
    expect(result).toEqual({
      sourceOrgUniqueId: 'org',
      sobject: 'Account',
      recordCount: 2,
      roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root', ids: IDS }, children: [] }],
      notCarriedOver: [],
      includesDeleted: false,
    });
  });

  it.each([[[]], [['nonsense']]])('never makes a selection of all records from the Ids %j', async (recordIds) => {
    const { roots, notCarriedOver } = await convert('SELECT Id FROM Account', { recordIds });
    expect(roots).toEqual([]);
    expect(notCarriedOver).toHaveLength(1);
  });

  it('says so when the object itself cannot be migrated', async () => {
    const { roots, notCarriedOver } = await convert('SELECT Id FROM User', { sobject: 'User' });
    expect(roots).toEqual([]);
    expect(notCarriedOver[0].reason).toContain('cannot be created by a migration');
  });

  it('says so when the query could not be parsed', async () => {
    const { roots, notCarriedOver } = await convert(null);
    expect(roots).toHaveLength(1);
    expect(notCarriedOver).toEqual([{ name: 'Subqueries', reason: 'the query could not be read' }]);
  });

  it('carries over subqueries and the ones nested in them', async () => {
    const { roots, notCarriedOver } = await convert(
      'SELECT Id, (SELECT Id, (SELECT Id FROM Cases WHERE IsClosed = false) FROM contacts), (SELECT Id FROM Account.Opportunities) FROM Account',
    );
    expect(notCarriedOver).toEqual([]);
    expect(roots[0].children).toEqual([
      {
        id: 'root>child:Contact.AccountId',
        sobject: 'Contact',
        via: { kind: 'child', field: 'AccountId' },
        children: [
          {
            id: 'root>child:Contact.AccountId>child:Case.ContactId',
            sobject: 'Case',
            via: { kind: 'child', field: 'ContactId', where: 'IsClosed = FALSE' },
            children: [],
          },
        ],
      },
      { id: 'root>child:Opportunity.AccountId', sobject: 'Opportunity', via: { kind: 'child', field: 'AccountId' }, children: [] },
    ]);
    // Nothing is lost when the recipe is stored
    expect(normalizeRecipe({ id: 'recipe', name: 'Test', roots }).roots).toEqual(roots);
  });

  it.each([
    [
      "WHERE (Name = 'c.x' OR Email = null) AND CreatedDate = LAST_N_DAYS:30 ORDER BY CreatedDate DESC NULLS LAST, Name LIMIT 3",
      {
        where: "(Name = 'c.x' OR Email = NULL) AND CreatedDate = LAST_N_DAYS:30",
        orderBy: 'CreatedDate DESC NULLS LAST, Name',
        limitPerParent: 3,
      },
    ],
    ['WHERE Id IN (SELECT ContactId FROM Case)', { where: 'Id IN (SELECT ContactId FROM Case)' }],
    ["c WHERE Name = 'c.x'", { where: "Name = 'c.x'" }],
    ['LIMIT 1 OFFSET 0', { limitPerParent: 1 }],
  ])('keeps the filter, order and limit of a subquery: %s', async (clauses, expected) => {
    const { roots, notCarriedOver } = await withSubquery(`SELECT Id FROM Contacts ${clauses}`);
    expect(notCarriedOver).toEqual([]);
    expect(roots[0].children[0].via).toEqual({ kind: 'child', field: 'AccountId', ...expected });
  });

  it.each([
    ['Contacts LIMIT 5 OFFSET 2', 'OFFSET'],
    ['Contacts USING SCOPE mine', 'USING SCOPE'],
    ['Contacts LIMIT 0', 'LIMIT 0'],
    ["Contacts c WHERE c.Name = 'A'", 'prefix "c."'],
    ['Contacts ORDER BY Contacts.Name LIMIT 1', 'prefix "Contacts."'],
    ['Histories', 'system-managed'],
    ['Hidden__r', 'cannot be read by Account__c'],
    ['Twice__r', 'no single relationship'],
    ['Unknown__r', 'no single relationship'],
    ['Broken__r', 'No connection'],
  ])('leaves out a subquery that cannot be read exactly and says why: %s', async (from, reason) => {
    const { roots, notCarriedOver } = await withSubquery(`SELECT Id FROM ${from}`);
    expect(roots[0].children).toEqual([]);
    expect(roots[0].via).toEqual({ kind: 'root', ids: IDS });
    expect(notCarriedOver).toEqual([{ name: from.split(' ')[0], reason: expect.stringContaining(reason) }]);
  });

  it('carries over children whose lookup can be to several objects', async () => {
    const { roots, notCarriedOver } = await convert(
      "SELECT Id, (SELECT Id FROM Tasks WHERE Status = 'Open' LIMIT 2), (SELECT Id, (SELECT Id FROM Events) FROM Contacts) FROM Account",
    );
    expect(notCarriedOver).toEqual([]);
    expect(roots[0].children).toMatchObject([
      { sobject: 'Task', via: { kind: 'child', field: 'WhatId', where: "Status = 'Open'", limitPerParent: 2 } },
      { sobject: 'Contact', children: [{ sobject: 'Event', via: { kind: 'child', field: 'WhoId' } }] },
    ]);
  });

  it('lists what is nested in a subquery that is left out, and keeps the others', async () => {
    const { roots, notCarriedOver } = await convert(
      'SELECT Id, (SELECT Id, (SELECT Id FROM Cases) FROM Contacts LIMIT 0), (SELECT Id FROM Opportunities) FROM Account',
    );
    expect(roots[0].children.map(({ sobject }) => sobject)).toEqual(['Opportunity']);
    expect(notCarriedOver.map(({ name }) => name)).toEqual(['Contacts', 'Contacts.Cases']);
  });
});
