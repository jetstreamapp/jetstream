import type { DescribeSObjectResult, Field } from '@jetstream/types';
import { describe, expect, it } from 'vitest';
import { ROOT_NODE_ID } from '../data-migration-types';
import {
  buildFilteredQueries,
  buildRootIdQuery,
  chunkValues,
  formatSoqlMatchValue,
  getFieldMapping,
  getMatchFieldOptions,
  getRelatedObjectOptions,
  getSourceQueryFields,
  getTargetOrgBlockReason,
  mapRecordTypes,
  matchUsers,
  removeSelectionNode,
} from '../data-migration-utils';

function field(overrides: Partial<Field> & { name: string }): Field {
  return {
    label: overrides.name,
    type: 'string',
    createable: true,
    updateable: true,
    nillable: true,
    filterable: true,
    ...overrides,
  } as Field;
}

function describeResult(name: string, fields: Field[], extra: Partial<DescribeSObjectResult> = {}): DescribeSObjectResult {
  return { name, label: name, fields, recordTypeInfos: [], childRelationships: [], ...extra } as unknown as DescribeSObjectResult;
}

const sourceAccount = describeResult('Account', [
  field({ name: 'Id', type: 'id', createable: false }),
  field({ name: 'Name', nameField: true }),
  field({ name: 'External_Id__c', externalId: true }),
  field({ name: 'Formula__c', createable: false }),
  field({ name: 'OwnerId', type: 'reference', referenceTo: ['Group', 'User'] }),
  field({ name: 'ParentId', type: 'reference', referenceTo: ['Account'] }),
  field({ name: 'RecordTypeId', type: 'reference', referenceTo: ['RecordType'] }),
  field({ name: 'Source_Only__c' }),
  field({ name: 'Type_Changed__c', type: 'double' }),
  field({ name: 'BillingStreet', compoundFieldName: 'BillingAddress' }),
  field({ name: 'BillingAddress', type: 'address' }),
  field({ name: 'Master__c', type: 'reference', referenceTo: ['Region__c'] }),
]);

const targetAccount = describeResult(
  'Account',
  sourceAccount.fields
    .filter(({ name }) => name !== 'Source_Only__c')
    .map((item) => {
      if (item.name === 'Type_Changed__c') {
        return { ...item, type: 'string' } as Field;
      }
      return item.name === 'Master__c' ? ({ ...item, updateable: false } as Field) : item;
    }),
);

describe('getTargetOrgBlockReason', () => {
  it('blocks the same org, but allows production targets', () => {
    expect(getTargetOrgBlockReason({ uniqueId: 'a' } as any, { uniqueId: 'a', orgIsSandbox: true } as any)).toMatch(/different/);
    expect(getTargetOrgBlockReason({ uniqueId: 'a' } as any, { uniqueId: 'b', orgIsSandbox: false } as any)).toBeNull();
    expect(getTargetOrgBlockReason({ uniqueId: 'a' } as any, { uniqueId: 'b', orgIsSandbox: true } as any)).toBeNull();
  });
});

describe('getFieldMapping', () => {
  const mapping = getFieldMapping(sourceAccount, targetAccount);
  const roleByField = Object.fromEntries(mapping.copy.map(({ field: { name }, role }) => [name, role]));

  it('gives every copyable field the right role', () => {
    expect(roleByField).toEqual({
      Name: 'value',
      External_Id__c: 'value',
      // A lookup that can point at a user is remapped as a user, even when it can also point at a queue
      OwnerId: 'user',
      ParentId: 'lookup',
      RecordTypeId: 'recordType',
      // The parts of a compound field are copied, only the compound field itself is not
      BillingStreet: 'value',
      Master__c: 'lookup',
    });
  });

  it('explains why the other fields are not copied, and stays silent about read-only source fields', () => {
    expect(mapping.skipped.map(({ fieldName, reason }) => [fieldName, reason])).toEqual([
      ['Source_Only__c', 'Field does not exist in the target org'],
      ['Type_Changed__c', 'Field type differs (double in source, string in target)'],
      ['BillingAddress', 'Compound and binary fields are not copied'],
    ]);
  });

  it('knows which fields cannot be changed on an existing record', () => {
    expect(mapping.copy.find(({ field: { name } }) => name === 'Master__c')?.updateable).toBe(false);
    expect(mapping.copy.find(({ field: { name } }) => name === 'Name')?.updateable).toBe(true);
  });
});

describe('match fields', () => {
  it('offers identifying fields that exist in both orgs, external Ids first', () => {
    expect(getMatchFieldOptions(sourceAccount, targetAccount).map(({ name }) => name)).toEqual(['External_Id__c', 'Name']);
  });

  it('reads the name and match fields even when they are not copied', () => {
    const fields = getSourceQueryFields(sourceAccount, targetAccount);
    expect(fields[0]).toBe('Id');
    expect(fields).toEqual(expect.arrayContaining(['Name', 'External_Id__c', 'ParentId']));
    expect(fields).not.toContain('Formula__c');
  });

  it('reads a parent lookup that cannot be copied, since the parent records are found by following it', () => {
    const source = describeResult('Contact', [
      field({ name: 'Id', type: 'id', createable: false }),
      field({ name: 'Source_Only_Parent__c', type: 'reference', referenceTo: ['Account'] }),
    ]);
    const target = describeResult('Contact', [field({ name: 'Id', type: 'id', createable: false })]);

    expect(getFieldMapping(source, target).copy).toEqual([]);
    expect(getSourceQueryFields(source, target)).toContain('Source_Only_Parent__c');
  });

  it('quotes text and leaves numbers bare', () => {
    expect(formatSoqlMatchValue({ type: 'string' }, "O'Brien")).toBe("'O\\'Brien'");
    expect(formatSoqlMatchValue({ type: 'double' }, '42')).toBe('42');
    expect(formatSoqlMatchValue({ type: 'double' }, 'abc')).toBeNull();
    expect(formatSoqlMatchValue({ type: 'string' }, '')).toBeNull();
  });
});

describe('queries', () => {
  it('adds the limit unless the filter already has one', () => {
    expect(buildRootIdQuery('Account', { limit: 50 })).toBe('SELECT Id FROM Account LIMIT 50');
    expect(buildRootIdQuery('Account', { where: " WHERE Name LIKE 'A%' ", limit: 50 })).toBe(
      "SELECT Id FROM Account WHERE Name LIKE 'A%' LIMIT 50",
    );
    expect(buildRootIdQuery('Account', { where: 'Name != null ORDER BY Name LIMIT 5', limit: 50 })).toBe(
      'SELECT Id FROM Account WHERE Name != null ORDER BY Name LIMIT 5',
    );
  });

  it('splits long value lists and wide field lists, always keeping the Id', () => {
    const recordIds = Array.from({ length: 450 }, (_unused, index) => `'001${String(index).padStart(15, '0')}'`);
    const valueQueries = buildFilteredQueries('Account', ['Id', 'Name'], 'Id', recordIds);
    expect(valueQueries).toHaveLength(3);
    expect(valueQueries[0].startsWith('SELECT Id, Name FROM Account WHERE Id IN (')).toBe(true);

    const fieldNames = Array.from({ length: 400 }, (_unused, index) => `A_Long_Custom_Field_Name_${index}__c`);
    const fieldQueries = buildFilteredQueries('Account', fieldNames, 'Id', ["'001'"]);
    expect(fieldQueries.length).toBeGreaterThan(1);
    fieldQueries.forEach((soql) => {
      expect(soql.startsWith('SELECT Id, ')).toBe(true);
      expect(soql.length).toBeLessThan(8000);
    });
  });

  it('chunks by count and by length', () => {
    expect(chunkValues([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkValues(['aaaa', 'bbbb', 'cccc'], 10, 12)).toEqual([['aaaa', 'bbbb'], ['cccc']]);
  });

  it('measures the URL-encoded length, so non-Latin values are split into smaller chunks', () => {
    // Two characters each, but 12 once encoded
    expect(chunkValues(['дд', 'жж', 'яя'], 10, 30)).toEqual([['дд', 'жж'], ['яя']]);
    const names = Array.from({ length: 200 }, (_unused, index) => `'Компания ${index}'`);
    buildFilteredQueries('Account', ['Name'], 'Name', names).forEach((soql) => {
      expect(encodeURIComponent(soql).length).toBeLessThan(8000);
    });
  });
});

describe('matchUsers', () => {
  it('matches by username (with the sandbox suffix), then by a unique email', () => {
    const matches = matchUsers(
      [
        { Id: 's1', Username: 'jane@acme.com', Email: 'jane@acme.com' },
        { Id: 's2', Username: 'bob@acme.com', Email: 'bob@acme.com' },
        { Id: 's3', Username: 'nobody@acme.com', Email: 'nobody@acme.com.invalid' },
      ],
      [
        { Id: 't1', Username: 'jane@acme.com.uat', Email: 'jane@acme.com.invalid' },
        { Id: 't2', Username: 'robert@other.com', Email: 'BOB@acme.com' },
        { Id: 't3', Username: 'x@other.com', Email: 'nobody@acme.com.invalid' },
      ],
    );
    expect(matches).toEqual({ s1: 't1', s2: 't2' });
  });
});

describe('mapRecordTypes', () => {
  it('maps by developer name and ignores unavailable record types', () => {
    const source = describeResult('Account', [], {
      recordTypeInfos: [
        { developerName: 'Partner', recordTypeId: '012S1', available: true },
        { developerName: 'Retired', recordTypeId: '012S2', available: true },
      ],
    } as any);
    const target = describeResult('Account', [], {
      recordTypeInfos: [
        { developerName: 'Partner', recordTypeId: '012T1', available: true },
        { developerName: 'Retired', recordTypeId: '012T2', available: false },
      ],
    } as any);
    expect(mapRecordTypes(source, target)).toEqual({ '012S1': '012T1' });
  });
});

describe('related objects', () => {
  const describeWithChildren = describeResult('Account', sourceAccount.fields, {
    childRelationships: [
      { childSObject: 'Contact', field: 'AccountId', relationshipName: 'Contacts' },
      { childSObject: 'AccountHistory', field: 'AccountId', relationshipName: 'Histories' },
      { childSObject: 'Hidden__c', field: 'Account__c', relationshipName: null },
    ],
  } as any);

  it('offers business parents and children, and skips system objects', () => {
    const { parents, children } = getRelatedObjectOptions(describeWithChildren, ROOT_NODE_ID);
    expect(parents.map(({ node }) => node.viaField)).toEqual(['ParentId', 'Master__c']);
    expect(children.map(({ node }) => node.sobject)).toEqual(['Contact']);
    expect(children[0].node).toMatchObject({ kind: 'child', viaField: 'AccountId', relativeToNodeId: ROOT_NODE_ID });
  });

  it('removes everything reached through a removed object', () => {
    const nodes = [
      { id: 'a', sobject: 'Contact', kind: 'child' as const, viaField: 'AccountId', relativeToNodeId: ROOT_NODE_ID },
      { id: 'b', sobject: 'Case', kind: 'child' as const, viaField: 'ContactId', relativeToNodeId: 'a' },
      { id: 'c', sobject: 'CaseComment', kind: 'child' as const, viaField: 'ParentId', relativeToNodeId: 'b' },
      { id: 'd', sobject: 'Opportunity', kind: 'child' as const, viaField: 'AccountId', relativeToNodeId: ROOT_NODE_ID },
    ];
    expect(removeSelectionNode(nodes, 'a').map(({ id }) => id)).toEqual(['d']);
  });
});
