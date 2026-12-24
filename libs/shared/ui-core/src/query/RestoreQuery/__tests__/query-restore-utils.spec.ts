import { convertFiltersToWhereClause } from '@jetstream/shared/ui-utils';
import { ChildRelationship, DescribeSObjectResult, Field, FieldWrapper, QueryFields } from '@jetstream/types';
import { getSubqueryFieldBaseKey, SoqlFetchMetadataOutput } from '@jetstream/ui-core/shared';
import { composeQuery, parseQuery, Query, WhereClause } from '@jetstreamapp/soql-parser-js';
import { describe, expect, it, vi } from 'vitest';
import { __TEST_EXPORTS__ } from '../query-restore-utils';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
}));

const { processFields, processFieldFunctions, processFilters, processSubqueryOptions, processUsingScope, getFieldWrapperPathForSubquery } =
  __TEST_EXPORTS__;

function makeField(overrides: Partial<Field>): Field {
  return {
    name: 'Id',
    label: 'Id',
    type: 'id',
    filterable: true,
    sortable: true,
    referenceTo: [],
    ...overrides,
  } as Field;
}

function makeFieldWrapper(field: Field): FieldWrapper {
  return {
    name: field.name,
    label: field.label,
    type: field.type,
    sobject: '',
    filterText: `${field.name} ${field.label}`,
    metadata: field,
  } as FieldWrapper;
}

function makeQueryFields(key: string, fields: Field[]): QueryFields {
  return {
    key,
    isPolymorphic: false,
    expanded: true,
    loading: false,
    hasError: false,
    filterTerm: '',
    sobject: '',
    fields: fields.reduce((acc: Record<string, FieldWrapper>, field) => {
      acc[field.name] = makeFieldWrapper(field);
      return acc;
    }, {}),
    visibleFields: new Set(fields.map((f) => f.name)),
    selectedFields: new Set(),
    metadata: { fields } as DescribeSObjectResult,
  } as QueryFields;
}

function makeMetadataOutput(relationshipName: string, childSObjectName: string): SoqlFetchMetadataOutput {
  return makeMetadataOutputForPaths([{ relationshipPath: relationshipName, childSObjectName }]);
}

/**
 * Builds metadata for one or more subqueries keyed by relationship path, e.x. `Contacts` and `Contacts.Cases`.
 * `fields` are only needed by tests that exercise processFields.
 */
function makeMetadataOutputForPaths(
  children: { relationshipPath: string; childSObjectName: string; fields?: Field[]; childRelationships?: ChildRelationship[] }[],
  rootSObject?: Partial<DescribeSObjectResult>,
): SoqlFetchMetadataOutput {
  return {
    sobjectMetadata: [],
    selectedSobjectMetadata: {
      global: { name: rootSObject?.name || 'Account' } as any,
      sobject: { name: 'Account', fields: [], childRelationships: [], ...rootSObject } as DescribeSObjectResult,
    },
    metadata: {},
    lowercaseFieldMap: {},
    childMetadata: children.reduce((output: SoqlFetchMetadataOutput['childMetadata'], child) => {
      output[child.relationshipPath] = {
        objectMetadata: {
          name: child.childSObjectName,
          fields: child.fields || [],
          childRelationships: child.childRelationships || [],
        } as DescribeSObjectResult,
        metadataTree: {},
        lowercaseFieldMap: {},
      };
      return output;
    }, {}),
  };
}

function makeRestoreStateItems() {
  return {
    queryFieldsMapState: {},
    selectedQueryFieldsState: [],
    selectedSubqueryFieldsState: {},
    missingFields: [],
    missingSubqueryFields: {},
    missingMisc: [],
  } as any;
}

describe('getFieldWrapperPathForSubquery', () => {
  it('only returns entries under the provided child base key', () => {
    const childBaseKey = getSubqueryFieldBaseKey('Contact', 'Contacts');
    const otherBaseKey = 'Account|';
    const queryFields = {
      [childBaseKey]: makeQueryFields(childBaseKey, [makeField({ name: 'Email' }), makeField({ name: 'Name' })]),
      [otherBaseKey]: makeQueryFields(otherBaseKey, [makeField({ name: 'TopLevelField' })]),
    };

    const result = getFieldWrapperPathForSubquery(queryFields, childBaseKey);

    expect(Object.keys(result).sort()).toEqual(['email', 'name']);
    expect(result['email'].fieldKey).toBe('Email');
  });

  it('prefixes field keys with the dotted relationship path for nested child entries', () => {
    const childBaseKey = getSubqueryFieldBaseKey('Contact', 'Contacts');
    const nestedKey = `${childBaseKey}Account.`;
    const queryFields = {
      [childBaseKey]: makeQueryFields(childBaseKey, [makeField({ name: 'Email' })]),
      [nestedKey]: makeQueryFields(nestedKey, [makeField({ name: 'Industry' })]),
    };

    const result = getFieldWrapperPathForSubquery(queryFields, childBaseKey);

    expect(result['email'].fieldKey).toBe('Email');
    expect(result['account.industry'].fieldKey).toBe('Account.Industry');
    expect(result['account.industry'].parentKey).toBe(nestedKey);
  });
});

describe('processSubqueryOptions', () => {
  function runProcess(soql: string, _childBaseKey: string, queryFields: Record<string, QueryFields>, metadata: SoqlFetchMetadataOutput) {
    const stateItems: any = { queryFieldsMapState: queryFields, missingMisc: [] };
    const query: Query = parseQuery(soql);
    processSubqueryOptions(stateItems, query, metadata);
    return { stateItems, query };
  }

  it('restores simple filter, orderBy, and limit on a flat subquery', () => {
    const childBaseKey = getSubqueryFieldBaseKey('Contact', 'Contacts');
    const queryFields = {
      [childBaseKey]: makeQueryFields(childBaseKey, [makeField({ name: 'Email' }), makeField({ name: 'CreatedDate', type: 'datetime' })]),
    };
    const metadata = makeMetadataOutput('Contacts', 'Contact');

    const { stateItems } = runProcess(
      `SELECT Id, (SELECT Id FROM Contacts WHERE Email != null ORDER BY CreatedDate DESC LIMIT 5) FROM Account`,
      childBaseKey,
      queryFields,
      metadata,
    );

    expect(stateItems.querySubqueryFiltersState.Contacts).toEqual(
      expect.objectContaining({
        action: 'AND',
        rows: expect.arrayContaining([
          expect.objectContaining({ selected: expect.objectContaining({ resource: 'Email', operator: 'isNotNull' }) }),
        ]),
      }),
    );
    expect(stateItems.querySubqueryOrderByState.Contacts).toEqual([expect.objectContaining({ field: 'CreatedDate', order: 'DESC' })]);
    expect(stateItems.querySubqueryLimitState.Contacts).toBe('5');
    expect(stateItems.missingMisc).toEqual([]);
  });

  it('restores a subquery filter that references a relationship field (dotted path)', () => {
    const childBaseKey = getSubqueryFieldBaseKey('Contact', 'Contacts');
    const nestedKey = `${childBaseKey}Account.`;
    const queryFields = {
      [childBaseKey]: makeQueryFields(childBaseKey, [makeField({ name: 'Email' })]),
      [nestedKey]: makeQueryFields(nestedKey, [makeField({ name: 'Industry', type: 'picklist' })]),
    };
    const metadata = makeMetadataOutput('Contacts', 'Contact');

    const { stateItems } = runProcess(
      `SELECT Id, (SELECT Id FROM Contacts WHERE Account.Industry = 'media') FROM Account`,
      childBaseKey,
      queryFields,
      metadata,
    );

    expect(stateItems.querySubqueryFiltersState.Contacts.rows[0].selected).toEqual(
      expect.objectContaining({
        resource: 'Account.Industry',
        resourceGroup: nestedKey,
        value: 'media',
      }),
    );
  });

  it('detects OR as the root filter operator', () => {
    const childBaseKey = getSubqueryFieldBaseKey('Contact', 'Contacts');
    const queryFields = {
      [childBaseKey]: makeQueryFields(childBaseKey, [makeField({ name: 'Email' }), makeField({ name: 'Phone' })]),
    };
    const metadata = makeMetadataOutput('Contacts', 'Contact');

    const { stateItems } = runProcess(
      `SELECT Id, (SELECT Id FROM Contacts WHERE Email != null OR Phone != null) FROM Account`,
      childBaseKey,
      queryFields,
      metadata,
    );

    expect(stateItems.querySubqueryFiltersState.Contacts.action).toBe('OR');
    expect(stateItems.querySubqueryFiltersState.Contacts.rows).toHaveLength(2);
  });

  it('reports a FORMULA() filter as unsupported instead of restoring it as a field filter', () => {
    const childBaseKey = getSubqueryFieldBaseKey('Opportunity', 'Opportunities');
    const queryFields = {
      [childBaseKey]: makeQueryFields(childBaseKey, [
        makeField({ name: 'Amount', type: 'double' }),
        makeField({ name: 'ExpectedRevenue', type: 'double' }),
      ]),
    };
    const metadata = makeMetadataOutput('Opportunities', 'Opportunity');

    const { stateItems } = runProcess(
      `SELECT Id, (SELECT Id FROM Opportunities WHERE FORMULA('Amount - ExpectedRevenue') > 100) FROM Account`,
      childBaseKey,
      queryFields,
      metadata,
    );

    expect(stateItems.missingMisc.some((msg: string) => msg.includes("Subquery 'Opportunities'") && msg.includes('not supported'))).toBe(
      true,
    );
    expect(stateItems.querySubqueryFiltersState.Opportunities).toBeUndefined();
  });

  it('records missing filter fields under missingMisc with the Subquery prefix', () => {
    const childBaseKey = getSubqueryFieldBaseKey('Contact', 'Contacts');
    const queryFields = {
      [childBaseKey]: makeQueryFields(childBaseKey, [makeField({ name: 'Email' })]),
    };
    const metadata = makeMetadataOutput('Contacts', 'Contact');

    const { stateItems } = runProcess(
      `SELECT Id, (SELECT Id FROM Contacts WHERE NonExistentField__c = 'x' ORDER BY MissingSortField__c ASC) FROM Account`,
      childBaseKey,
      queryFields,
      metadata,
    );

    // WHERE error
    expect(stateItems.missingMisc.some((msg: string) => msg.includes("Subquery 'Contacts'"))).toBe(true);
    // No entry should be emitted when all filter rows failed
    expect(stateItems.querySubqueryFiltersState.Contacts).toBeUndefined();
    // OrderBy error message
    expect(stateItems.missingMisc.some((msg: string) => msg.includes('MissingSortField__c'))).toBe(true);
    expect(stateItems.querySubqueryOrderByState.Contacts).toBeUndefined();
  });

  it('matches parsed relationshipName to childMetadata key case-insensitively and writes state under the canonical name', () => {
    const canonicalRelationshipName = 'Contacts';
    const childBaseKey = getSubqueryFieldBaseKey('Contact', canonicalRelationshipName);
    const queryFields = {
      [childBaseKey]: makeQueryFields(childBaseKey, [makeField({ name: 'Email' })]),
    };
    const metadata = makeMetadataOutput(canonicalRelationshipName, 'Contact');

    // user-typed SOQL with different casing on the relationship name
    const { stateItems } = runProcess(
      `SELECT Id, (SELECT Id FROM contacts WHERE Email != null LIMIT 3) FROM Account`,
      childBaseKey,
      queryFields,
      metadata,
    );

    expect(stateItems.querySubqueryFiltersState[canonicalRelationshipName]).toBeDefined();
    expect(stateItems.querySubqueryLimitState[canonicalRelationshipName]).toBe('3');
    // Should NOT write under the lowercase key
    expect(stateItems.querySubqueryFiltersState['contacts']).toBeUndefined();
  });

  it('restores filter, orderBy, and limit for a nested subquery keyed by its relationship path', () => {
    const contactsBaseKey = getSubqueryFieldBaseKey('Contact', 'Contacts');
    const casesBaseKey = getSubqueryFieldBaseKey('Case', 'Contacts.Cases');
    const queryFields = {
      [contactsBaseKey]: makeQueryFields(contactsBaseKey, [makeField({ name: 'Email' })]),
      [casesBaseKey]: makeQueryFields(casesBaseKey, [
        makeField({ name: 'Status', type: 'picklist' }),
        makeField({ name: 'CreatedDate', type: 'datetime' }),
      ]),
    };
    const metadata = makeMetadataOutputForPaths([
      { relationshipPath: 'Contacts', childSObjectName: 'Contact' },
      { relationshipPath: 'Contacts.Cases', childSObjectName: 'Case' },
    ]);

    const { stateItems } = runProcess(
      `SELECT Id, (SELECT Id, (SELECT Id FROM Cases WHERE Status = 'New' ORDER BY CreatedDate DESC LIMIT 2) FROM Contacts WHERE Email != null) FROM Account`,
      contactsBaseKey,
      queryFields,
      metadata,
    );

    expect(stateItems.querySubqueryFiltersState['Contacts.Cases'].rows[0].selected).toEqual(
      expect.objectContaining({ resource: 'Status', value: 'New' }),
    );
    expect(stateItems.querySubqueryOrderByState['Contacts.Cases']).toEqual([
      expect.objectContaining({ field: 'CreatedDate', order: 'DESC' }),
    ]);
    expect(stateItems.querySubqueryLimitState['Contacts.Cases']).toBe('2');
    // Parent subquery options are still restored independently
    expect(stateItems.querySubqueryFiltersState['Contacts']).toBeDefined();
    expect(stateItems.missingMisc).toEqual([]);
  });
});

describe('processFields — nested subqueries', () => {
  const accountFields = [makeField({ name: 'Id' }), makeField({ name: 'Name', type: 'string' })];
  const contactFields = [makeField({ name: 'Id' }), makeField({ name: 'Email', type: 'email' })];
  const caseFields = [makeField({ name: 'Id' }), makeField({ name: 'Subject', type: 'string' })];

  function runProcessFields(soql: string, metadata: SoqlFetchMetadataOutput) {
    const stateItems = makeRestoreStateItems();
    processFields(metadata, stateItems, parseQuery(soql).fields || []);
    return stateItems;
  }

  it('selects fields for a nested subquery under its relationship path', () => {
    const metadata = makeMetadataOutputForPaths(
      [
        { relationshipPath: 'Contacts', childSObjectName: 'Contact', fields: contactFields },
        { relationshipPath: 'Contacts.Cases', childSObjectName: 'Case', fields: caseFields },
      ],
      { fields: accountFields },
    );

    const stateItems = runProcessFields(
      `SELECT Id, (SELECT Id, Email, (SELECT Id, Subject FROM Cases) FROM Contacts) FROM Account`,
      metadata,
    );

    expect(stateItems.selectedSubqueryFieldsState['Contacts'].map(({ field }: any) => field)).toEqual(['Id', 'Email']);
    expect(stateItems.selectedSubqueryFieldsState['Contacts.Cases'].map(({ field }: any) => field)).toEqual(['Id', 'Subject']);
    // A nested subquery must not be treated as a missing field of its parent
    expect(stateItems.missingSubqueryFields['Contacts']).toEqual([]);
    expect(stateItems.missingMisc).toEqual([]);
  });

  it('builds a queryFieldsMap entry keyed by the nested relationship path', () => {
    const metadata = makeMetadataOutputForPaths(
      [
        { relationshipPath: 'Contacts', childSObjectName: 'Contact', fields: contactFields },
        { relationshipPath: 'Contacts.Cases', childSObjectName: 'Case', fields: caseFields },
      ],
      { fields: accountFields },
    );

    const stateItems = runProcessFields(`SELECT Id, (SELECT Id, (SELECT Id FROM Cases) FROM Contacts) FROM Account`, metadata);

    expect(stateItems.queryFieldsMapState[getSubqueryFieldBaseKey('Case', 'Contacts.Cases')]).toBeDefined();
    expect(stateItems.queryFieldsMapState[getSubqueryFieldBaseKey('Case', 'Contacts.Cases')].selectedFields).toEqual(new Set(['Id']));
  });

  it('reports a nested child relationship that was not found instead of dropping it silently', () => {
    const metadata = makeMetadataOutputForPaths([{ relationshipPath: 'Contacts', childSObjectName: 'Contact', fields: contactFields }], {
      fields: accountFields,
    });

    const stateItems = runProcessFields(`SELECT Id, (SELECT Id, (SELECT Id FROM Bogus) FROM Contacts) FROM Account`, metadata);

    expect(stateItems.missingMisc).toEqual(["Child relationship 'Contacts.Bogus' was not found"]);
  });

  it('reports only the shallowest failure when an unresolved relationship has its own subqueries', () => {
    const metadata = makeMetadataOutputForPaths([{ relationshipPath: 'Contacts', childSObjectName: 'Contact', fields: contactFields }], {
      fields: accountFields,
    });

    const stateItems = runProcessFields(
      `SELECT Id, (SELECT Id, (SELECT Id, (SELECT Id FROM AlsoBogus) FROM Bogus) FROM Contacts) FROM Account`,
      metadata,
    );

    // Everything under an unresolvable relationship is unresolvable too, so it would be noise to list each one
    expect(stateItems.missingMisc).toEqual(["Child relationship 'Contacts.Bogus' was not found"]);
  });

  it('matches nested relationship casing against the canonical metadata path', () => {
    const metadata = makeMetadataOutputForPaths(
      [
        { relationshipPath: 'Contacts', childSObjectName: 'Contact', fields: contactFields },
        { relationshipPath: 'Contacts.Cases', childSObjectName: 'Case', fields: caseFields },
      ],
      { fields: accountFields },
    );

    const stateItems = runProcessFields(`SELECT Id, (SELECT Id, (SELECT Id FROM cases) FROM contacts) FROM Account`, metadata);

    expect(stateItems.selectedSubqueryFieldsState['Contacts.Cases']).toBeDefined();
    expect(stateItems.selectedSubqueryFieldsState['contacts.cases']).toBeUndefined();
    expect(stateItems.missingMisc).toEqual([]);
  });
});

describe('processFields — FIELDS() sets', () => {
  const accountFields = [makeField({ name: 'Id' }), makeField({ name: 'Name', type: 'string' })];
  const contactFields = [makeField({ name: 'Id' }), makeField({ name: 'Email', type: 'email' })];

  function runProcessFields(soql: string) {
    const metadata = makeMetadataOutputForPaths([{ relationshipPath: 'Contacts', childSObjectName: 'Contact', fields: contactFields }], {
      fields: accountFields,
    });
    const stateItems = makeRestoreStateItems();
    processFields(metadata, stateItems, parseQuery(soql).fields || []);
    return stateItems;
  }

  it('restores FIELDS(STANDARD) as a field set instead of a missing field', () => {
    const stateItems = runProcessFields(`SELECT FIELDS(STANDARD) FROM Account WHERE Id IN ('001000000000001AAA')`);

    expect(stateItems.selectedFieldSetsState).toEqual({ '': 'STANDARD' });
    expect(stateItems.selectedQueryFieldsState).toEqual([]);
    expect(stateItems.missingFields).toEqual([]);
  });

  it('restores a field set alongside explicit fields, regardless of casing', () => {
    const stateItems = runProcessFields(`SELECT Id, fields(custom) FROM Account`);

    expect(stateItems.selectedFieldSetsState).toEqual({ '': 'CUSTOM' });
    expect(stateItems.selectedQueryFieldsState.map(({ field }: any) => field)).toEqual(['Id']);
    expect(stateItems.missingFields).toEqual([]);
  });

  it('keeps only ALL when it is combined with other sets', () => {
    const stateItems = runProcessFields(`SELECT FIELDS(STANDARD), FIELDS(ALL) FROM Account`);

    expect(stateItems.selectedFieldSetsState).toEqual({ '': 'ALL' });
  });

  it('restores standard and custom sets together as ALL', () => {
    const stateItems = runProcessFields(`SELECT FIELDS(STANDARD), FIELDS(CUSTOM) FROM Account`);

    expect(stateItems.selectedFieldSetsState).toEqual({ '': 'ALL' });
  });

  it('restores a field set inside a subquery under its relationship path', () => {
    const stateItems = runProcessFields(`SELECT Id, (SELECT FIELDS(STANDARD) FROM Contacts) FROM Account`);

    expect(stateItems.selectedFieldSetsState).toEqual({ Contacts: 'STANDARD' });
    expect(stateItems.missingSubqueryFields['Contacts']).toEqual([]);
  });
});

describe('processUsingScope', () => {
  const metadata = {
    selectedSobjectMetadata: {
      sobject: {
        name: 'Account',
        supportedScopes: [
          { label: 'All accounts', name: 'everything' },
          { label: 'My accounts', name: 'mine' },
        ],
      },
    },
  } as unknown as SoqlFetchMetadataOutput;

  function runProcessUsingScope(soql: string) {
    const stateItems: any = { missingMisc: [] };
    processUsingScope(stateItems, parseQuery(soql), metadata);
    return stateItems;
  }

  it('restores a supported scope using the casing from the describe', () => {
    const stateItems = runProcessUsingScope(`SELECT Id FROM Account USING SCOPE MINE`);

    expect(stateItems.queryUsingScopeState).toBe('mine');
    expect(stateItems.missingMisc).toEqual([]);
  });

  it('reports a scope the object does not support', () => {
    const stateItems = runProcessUsingScope(`SELECT Id FROM Account USING SCOPE team`);

    expect(stateItems.queryUsingScopeState).toBeUndefined();
    expect(stateItems.missingMisc).toEqual(['USING SCOPE team is not supported for Account']);
  });

  it('leaves the scope unset when the query has no USING SCOPE clause', () => {
    const stateItems = runProcessUsingScope(`SELECT Id FROM Account`);

    expect(stateItems.queryUsingScopeState).toBeUndefined();
    expect(stateItems.missingMisc).toEqual([]);
  });
});

describe('processFilters', () => {
  const childBaseKey = getSubqueryFieldBaseKey('Contact', 'Contacts');
  const fieldWrappers = getFieldWrapperPathForSubquery(
    {
      [childBaseKey]: makeQueryFields(
        childBaseKey,
        ['A', 'B', 'C', 'D'].map((name) => makeField({ name, label: name, type: 'string' })),
      ),
    },
    childBaseKey,
  );

  function restoreAndRegenerate(where: string) {
    const stateItems = makeRestoreStateItems();
    processFilters(stateItems, parseQuery(`SELECT Id FROM Contact WHERE ${where}`), fieldWrappers);
    const soql = composeQuery({
      fields: [{ type: 'Field', field: 'Id' }],
      sObject: 'Contact',
      where: convertFiltersToWhereClause<WhereClause>(stateItems.queryFiltersState),
    });
    return { where: soql.split(' WHERE ')[1], missingMisc: stateItems.missingMisc, filters: stateItems.queryFiltersState };
  }

  it.each([
    [`(A = '1' OR B = '2') AND C = '3'`],
    [`(A = '1' AND B = '2') OR C = '3'`],
    [`C = '3' AND (A = '1' OR B = '2')`],
    [`(A = '1' OR B = '2') AND (C = '3' OR D = '4')`],
    [`(NOT A LIKE 'x%') OR B = '2'`],
    [`((NOT A LIKE 'x%') OR B = '2') AND C = '3'`],
    [`(A = '1' OR (NOT B LIKE '%x%')) AND C = '3'`],
    // escaped characters
    [String.raw`A LIKE '%100\%%'`],
    [String.raw`A LIKE '%100\%'`],
    [String.raw`A LIKE '100\%%'`],
    [String.raw`A LIKE '%C:\\%'`],
    [String.raw`A = 'O\'Brien \\\' 50\%'`],
    [String.raw`A IN ('O\'Brien', '50\%')`],
  ])('restores %s without changing it', (where) => {
    const result = restoreAndRegenerate(where);

    expect(result.where).toBe(where);
    expect(result.missingMisc).toEqual([]);
  });

  it.each([
    [`NOT A LIKE 'x%' OR B = '2'`, `(NOT A LIKE 'x%') OR B = '2'`],
    [`(NOT A LIKE 'x%' OR B = '2') AND C = '3'`, `((NOT A LIKE 'x%') OR B = '2') AND C = '3'`],
    [`(A = '1' OR NOT B LIKE 'x%') AND C = '3'`, `(A = '1' OR (NOT B LIKE 'x%')) AND C = '3'`],
    [`((A = '1' OR B = '2') AND C = '3')`, `(A = '1' OR B = '2') AND C = '3'`],
    [`((A = '1' OR B = '2') AND (C = '3' OR D = '4'))`, `(A = '1' OR B = '2') AND (C = '3' OR D = '4')`],
    [`((A = '1' OR B = '2')) AND C = '3'`, `(A = '1' OR B = '2') AND C = '3'`],
  ])('restores %s as an equivalent filter', (where, expected) => {
    const result = restoreAndRegenerate(where);

    expect(result.where).toBe(expected);
    expect(result.missingMisc).toEqual([]);
  });

  it.each([
    [`((A = '1' OR B = '2') AND C = '3') OR D = '4'`],
    [`(A = '1' AND (B = '2' OR C = '3')) AND D = '4'`],
    [`NOT (A = '1' AND B = '2') OR C = '3'`],
    [`NOT (NOT A LIKE 'x%' AND B = '2') OR C = '3'`],
    [`(NOT ((NOT A LIKE 'x%') OR B = '2')) AND C = '3'`],
    [`NOT A = '1'`],
  ])('reports that %s cannot be represented in the builder', (where) => {
    expect(restoreAndRegenerate(where).missingMisc).toHaveLength(1);
  });

  it('keeps the grouping when a condition within the group is not supported', () => {
    const result = restoreAndRegenerate(`(Id IN (SELECT ContactId FROM Case) OR A = '1' OR B = '2') AND C = '3'`);

    expect(result.where).toBe(`(A = '1' OR B = '2') AND C = '3'`);
    expect(result.missingMisc).toEqual(['Filter is not supported']);
  });

  it('gives every row and group a unique key', () => {
    const { filters } = restoreAndRegenerate(`(A = '1' OR B = '2') AND (C = '3' OR D = '4')`);
    const keys = filters.rows.flatMap((row: any) => [row.key, ...row.rows.map(({ key }: any) => key)]);

    expect(new Set(keys).size).toBe(6);
  });
});

describe('processFieldFunctions', () => {
  it('restores functions regardless of the field casing used in the query', () => {
    const metadata = makeMetadataOutputForPaths([], {
      fields: [makeField({ name: 'Id' }), makeField({ name: 'CreatedDate', type: 'datetime' })],
    });
    const { fields = [] } = parseQuery(`SELECT COUNT(id) total, FORMAT(createddate), FORMAT(missing__c) FROM Account`);
    const stateItems = makeRestoreStateItems();

    processFields(metadata, stateItems, fields);
    processFieldFunctions(stateItems, fields);

    expect(stateItems.fieldFilterFunctions).toEqual([
      expect.objectContaining({ selectedField: expect.objectContaining({ field: 'Id' }), selectedFunction: 'COUNT', alias: 'total' }),
      expect.objectContaining({
        selectedField: expect.objectContaining({ field: 'CreatedDate' }),
        selectedFunction: 'FORMAT',
        alias: null,
      }),
    ]);
    expect(stateItems.missingFields).toEqual(['FORMAT(missing__c)']);
  });
});
