import { fromQueryState } from '@jetstream/ui-core';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderQueryRestore } from './restore-test-utils';

vi.mock('@jetstream/shared/data', async (importOriginal) => {
  const { describeGlobalMock, describeSObjectMock } = await import('./restore-test-metadata');
  return {
    ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
    describeGlobal: describeGlobalMock,
    describeSObject: describeSObjectMock,
    // App state requests the profile as soon as it is imported, which fails in the test environment
    getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
  };
});

const FROM = 'SELECT Id FROM Opportunity';

async function restoreQuery(soql: string) {
  const view = renderQueryRestore();
  const { hasWarning } = await view.restoreSoql(soql);
  return { ...view, hasWarning, soql: view.getSoql() };
}

describe('restoring a query into the builder', () => {
  it.each([
    // several functions on one field
    ['SELECT MIN(Amount), MAX(Amount) FROM Opportunity'],
    ['SELECT MIN(Amount) low, MAX(Amount) high, SUM(Amount) FROM Opportunity'],
    ['SELECT StageName, MIN(Amount), MAX(Amount) FROM Opportunity GROUP BY StageName HAVING MAX(Amount) > 5 ORDER BY StageName'],
    ['SELECT MIN(Owner.Name), MAX(Owner.Name) FROM Opportunity'],
    ['SELECT convertCurrency(Amount) FROM Opportunity'],
    // a field that is grouped by together with a function on the same field
    ['SELECT Name, COUNT(Name) FROM Opportunity GROUP BY Name'],
    ['SELECT toLabel(StageName) label, StageName FROM Opportunity GROUP BY StageName'],
    ['SELECT COUNT(Name) FROM Opportunity GROUP BY Name'],
    // literals
    [`${FROM} WHERE Name IN ('a', null)`],
    [`${FROM} WHERE Name NOT IN (' lead', 'trail ')`],
    [`${FROM} WHERE StageName IN ('Open', null)`],
    [`${FROM} WHERE Name IN ('null', 'a')`],
    [`${FROM} WHERE Amount IN (1, NULL)`],
    [String.raw`${FROM} WHERE Name = 'a\nb'`],
    [String.raw`${FROM} WHERE Name IN ('a\nb', 'c')`],
    [String.raw`${FROM} WHERE Name LIKE '%\_\_c'`],
    [String.raw`${FROM} WHERE Name LIKE '%a\_b\\c_%'`],
    [String.raw`${FROM} WHERE Name LIKE '%a\\_b%'`],
    [`${FROM} WHERE Name LIKE 'a_c%'`],
    [`${FROM} WHERE Name = '50%'`],
    [String.raw`${FROM} WHERE Name LIKE '50\%%'`],
    [`SELECT StageName FROM Opportunity GROUP BY StageName HAVING MAX(Name) = 'x' AND MIN(Amount) > 5`],
    [`${FROM} LIMIT 0`],
    ['SELECT FIELDS(STANDARD), External__c, toLabel(StageName) label, Owner.Name FROM Opportunity LIMIT 200'],
    ['SELECT TYPEOF What WHEN Account THEN Id, Phone ELSE Id END FROM Event'],
  ])('keeps %s as it is, without a warning', async (query) => {
    const { soql, hasWarning } = await restoreQuery(query);

    expect(soql).toBe(query);
    expect(hasWarning).toBe(false);
  });

  // Each pair returns the same records in Salesforce
  it.each([
    [`${FROM} WHERE Name = ''`, `${FROM} WHERE Name = NULL`],
    [`${FROM} WHERE Name != ''`, `${FROM} WHERE Name != NULL`],
    [`${FROM} WHERE Name IN ('a', '')`, `${FROM} WHERE Name IN ('a', null)`],
    [`${FROM} WHERE Name LIKE 'abc'`, `${FROM} WHERE Name = 'abc'`],
    [`${FROM} WHERE (NOT Name LIKE 'abc')`, `${FROM} WHERE Name != 'abc'`],
    [`${FROM} WHERE Name LIKE '%'`, `${FROM} WHERE Name != NULL`],
    [`${FROM} WHERE (NOT Name LIKE '%')`, `${FROM} WHERE Name = NULL`],
    [`${FROM} WHERE Name LIKE '%%abc%%'`, `${FROM} WHERE Name LIKE '%abc%'`],
    [String.raw`${FROM} WHERE Name = '\u0041b'`, `${FROM} WHERE Name = 'Ab'`],
    ['SELECT o.Id FROM Opportunity o GROUP BY o.Id', 'SELECT Id FROM Opportunity GROUP BY Id'],
  ])('restores %s as an equivalent query', async (query, expected) => {
    const { soql, hasWarning } = await restoreQuery(query);

    expect(soql).toBe(expected);
    expect(hasWarning).toBe(false);
  });

  it.each([
    ['SELECT Amount, FORMAT(Amount) formatted FROM Opportunity'],
    ['SELECT Name renamed FROM Opportunity'],
    ['SELECT FIELDS(STANDARD), toLabel(StageName) FROM Opportunity'],
    ['SELECT FIELDS(CUSTOM), StageName, toLabel(StageName) label FROM Opportunity'],
    ['SELECT FORMAT(convertCurrency(Amount)) FROM Opportunity'],
    [`SELECT DISTANCE(Location__c, GEOLOCATION(1, 2), 'mi') FROM Opportunity`],
    ['SELECT Id, (SELECT toLabel(Name) FROM OpportunityLineItems) FROM Opportunity'],
    ['SELECT Id, (SELECT Id FROM OpportunityLineItems OFFSET 5) FROM Opportunity'],
    ['SELECT TYPEOF What WHEN Account THEN Phone ELSE Name END FROM Event'],
    ['SELECT TYPEOF What WHEN Account THEN Phone WHEN Opportunity THEN Amount END FROM Event'],
    [`${FROM} WHERE Name LIKE 'a%b'`],
    [`${FROM} WHERE Name LIKE 'a_c'`],
    [`${FROM} WHERE External__c LIKE 'abc'`],
    [`${FROM} WHERE Name > ''`],
    [`${FROM} WHERE Interests__c INCLUDES ('Open', null)`],
    ['SELECT StageName, COUNT(Id) FROM Opportunity GROUP BY ROLLUP(StageName, Name)'],
    ['SELECT StageName FROM Opportunity GROUP BY StageName ORDER BY COUNT(Id)'],
    [`${FROM} WITH SECURITY_ENFORCED`],
    [`${FROM} FOR VIEW`],
  ])('shows a warning for %s', async (query) => {
    expect((await restoreQuery(query)).hasWarning).toBe(true);
  });

  it('shows the value of a list with whitespace and empty values one per line, and uses the edited text', async () => {
    const { store, getSoql } = await restoreQuery(
      `SELECT StageName FROM Opportunity GROUP BY StageName HAVING MAX(Name) IN (' a', null, 'b')`,
    );
    const textarea = screen.getByLabelText('Value') as HTMLTextAreaElement;
    expect(textarea.value).toBe(' a\n\nb');

    fireEvent.change(textarea, { target: { value: 'a\nb\nc' } });

    await waitFor(() => expect(getSoql()).toContain(`HAVING MAX(Name) IN ('a', 'b', 'c')`));
    expect(store.get(fromQueryState.hasHavingConfigured)).toBe(true);
  });
});

describe('field functions added in the builder', () => {
  async function addFunctions(soql: string, functions: [functionName: string | null, alias: string | null][]) {
    const view = await restoreQuery(soql);
    const [selectedField] = view.store.get(fromQueryState.selectedQueryFieldsState);
    act(() =>
      view.store.set(
        fromQueryState.fieldFilterFunctions,
        functions.map(([selectedFunction, alias]) => ({ selectedField, selectedFunction, alias })),
      ),
    );
    return view;
  }

  it('selects every function that is added for the same field', async () => {
    const { getSoql } = await addFunctions('SELECT Amount FROM Opportunity GROUP BY StageName', [
      ['MIN', null],
      ['MAX', 'high'],
    ]);

    expect(getSoql()).toBe('SELECT MIN(Amount), MAX(Amount) high FROM Opportunity GROUP BY StageName');
  });

  it('replaces the field when a function is added', async () => {
    const { getSoql } = await addFunctions('SELECT Name FROM Opportunity GROUP BY Name', [['COUNT', null]]);

    expect(getSoql()).toBe('SELECT COUNT(Name) FROM Opportunity GROUP BY Name');
  });

  it('ignores a row without a function unless the query is grouped by the field', async () => {
    const { getSoql } = await addFunctions('SELECT Name FROM Opportunity', [
      ['COUNT', null],
      [null, null],
    ]);

    expect(getSoql()).toBe('SELECT COUNT(Name) FROM Opportunity');
  });

  it('clears functions that depend on GROUP BY when the clause is removed', async () => {
    const { store, getSoql } = await restoreQuery('SELECT StageName, MIN(Amount) FROM Opportunity GROUP BY StageName');

    act(() => store.set(fromQueryState.queryGroupByState, [fromQueryState.initGroupByClause()]));

    await waitFor(() => expect(getSoql()).toBe('SELECT StageName, Amount FROM Opportunity'));
  });

  it('keeps the functions when a query without GROUP BY is restored after one that has it', async () => {
    const { restoreSoql, getSoql } = await restoreQuery('SELECT StageName, MAX(Amount) FROM Opportunity GROUP BY StageName');

    await restoreSoql('SELECT MIN(Amount), MAX(Amount) FROM Opportunity');

    expect(getSoql()).toBe('SELECT MIN(Amount), MAX(Amount) FROM Opportunity');
  });
});
