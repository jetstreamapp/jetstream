import { describeSObject, getDescribeCacheVersion } from '@jetstream/shared/data';
import { fetchFields, getListItemsFromFieldWithRelatedItems } from '@jetstream/shared/ui-utils';
import { Field, QueryFieldWithPolymorphic, SalesforceOrgUi } from '@jetstream/types';
import { fromQueryState } from '@jetstream/ui-core';
import { getSubqueryFieldBaseKey, initQueryFieldStateItem } from '@jetstream/ui-core/shared';
import { act, render, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import QueryFieldsComponent from '../QueryFields';

const { mockOrg, fireToast } = vi.hoisted(() => ({ mockOrg: { uniqueId: 'org-1' }, fireToast: vi.fn() }));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
  describeSObject: vi.fn(),
  getDescribeCacheVersion: vi.fn(),
}));
vi.mock('@jetstream/ui/app-state', async (importOriginal) => {
  const { atom } = await import('jotai');
  return {
    ...(await importOriginal<typeof import('@jetstream/ui/app-state')>()),
    applicationCookieState: atom({ serverUrl: 'http://localhost' }),
    selectedOrgState: atom(mockOrg),
  };
});
vi.mock('@jetstream/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui')>()),
  fireToast,
  SobjectFieldList: () => null,
}));

const SUBQUERY_KEY = getSubqueryFieldBaseKey('Case', 'Cases');

const field = (name: string, overrides: Partial<Field> = {}) =>
  ({ name, label: name, type: 'string', filterable: true, sortable: true, groupable: true, referenceTo: [], ...overrides }) as Field;
const lookup = (name: string, relationshipName: string, sobject: string) =>
  field(name, { type: 'reference', relationshipName, referenceTo: [sobject] });

const toSelectedFields = (names: string[]) => names.map((name) => ({ field: name }) as QueryFieldWithPolymorphic);

const childRelationships = [{ relationshipName: 'Cases', childSObject: 'Case' }];

const INITIAL = {
  Contact: [
    field('Id'),
    field('Name'),
    field('Removed__c'),
    lookup('AccountId', 'Account', 'Account'),
    lookup('Gone__c', 'Gone__r', 'Gone__c'),
  ],
  Account: [field('Id'), field('Name')],
  Gone__c: [field('Name')],
  Case: [field('Subject'), field('Removed__c')],
};
const UPDATED = {
  Contact: [field('Id'), field('Name'), field('New__c'), lookup('AccountId', 'Account', 'Account')],
  Account: [field('Id'), field('Name'), field('NewAccountField__c')],
  Case: [field('Subject'), field('NewCaseField__c')],
};

function mockOrgMetadata(fieldsBySobject: Record<string, Field[]>, version: number) {
  vi.mocked(getDescribeCacheVersion).mockReturnValue(version);
  vi.mocked(describeSObject).mockImplementation(async (_org, name) => {
    if (!fieldsBySobject[name]) {
      throw new Error(`${name} does not exist`);
    }
    return { data: { name, fields: fieldsBySobject[name], childRelationships: structuredClone(childRelationships) } } as never;
  });
}

/** Load the fields and make the selections that have to survive a reload */
async function setup() {
  mockOrgMetadata(INITIAL, 0);
  const store = createStore();
  const page = (reloadKey: number) => (
    <Provider store={store}>
      <QueryFieldsComponent
        selectedSObject="Contact"
        isTooling={false}
        reloadKey={reloadKey}
        onSelectionChanged={(fields) => store.set(fromQueryState.selectedQueryFieldsState, fields)}
      />
    </Provider>
  );
  const view = render(page(0));
  await waitFor(() => expect(store.get(fromQueryState.queryFieldsKey)).toBe('org-1-Contact'));

  const loadEntry = async (key: string, sobject: string, selectedFields: string[], filterTerm = '') => ({
    ...(await fetchFields(mockOrg as SalesforceOrgUi, initQueryFieldStateItem(key, sobject, { filterTerm }), key)),
    selectedFields: new Set(selectedFields),
  });
  const contact = await loadEntry('Contact|', 'Contact', ['Id', 'Name', 'Removed__c'], 'new');
  const account = await loadEntry('Contact|Account.', 'Account', ['Name']);
  const gone = await loadEntry('Contact|Gone__r.', 'Gone__c', ['Name']);
  const cases = await loadEntry(SUBQUERY_KEY, 'Case', ['Subject', 'Removed__c']);
  const filterFields = store
    .get(fromQueryState.filterQueryFieldsState)
    .map((item) =>
      item.id === 'Account' ? { ...item, childItems: getListItemsFromFieldWithRelatedItems(INITIAL.Account, 'Account') } : item,
    );

  act(() => {
    store.set(fromQueryState.queryFieldsMapState, {
      'Contact|': contact,
      'Contact|Account.': { ...account, expanded: false },
      'Contact|Gone__r.': gone,
      [SUBQUERY_KEY]: cases,
    });
    store.set(fromQueryState.selectedQueryFieldsState, toSelectedFields(['Name', 'Id', 'Removed__c', 'Account.Name', 'Gone__r.Name']));
    store.set(fromQueryState.selectedSubqueryFieldsState, {
      Cases: toSelectedFields(['Subject', 'Removed__c']),
    });
    store.set(fromQueryState.filterQueryFieldsState, filterFields);
  });
  vi.mocked(describeSObject).mockClear();
  return { ...view, store, page };
}

type Store = Awaited<ReturnType<typeof setup>>['store'];

const getFieldNames = (store: Store, key: string) => Object.keys(store.get(fromQueryState.queryFieldsMapState)[key]?.fields ?? {});
const getSelectedNames = (store: Store) => store.get(fromQueryState.selectedQueryFieldsState).map(({ field: name }) => name);

function expectReloaded(store: Store) {
  const fieldsMap = store.get(fromQueryState.queryFieldsMapState);
  expect(new Set(getFieldNames(store, 'Contact|'))).toEqual(new Set(UPDATED.Contact.map(({ name }) => name)));
  expect(getFieldNames(store, 'Contact|Account.')).toContain('NewAccountField__c');
  expect(new Set(getFieldNames(store, SUBQUERY_KEY))).toEqual(new Set(['Subject', 'NewCaseField__c']));
  expect(fieldsMap['Contact|Gone__r.']).toBeUndefined();
  expect(fieldsMap['Contact|Account.'].expanded).toBe(false);
  // The search term still applies
  expect(Array.from(fieldsMap['Contact|'].visibleFields)).toEqual(['New__c']);

  expect(getSelectedNames(store)).toEqual(['Name', 'Id', 'Account.Name']);
  expect(Array.from(fieldsMap['Contact|'].selectedFields)).toEqual(['Id', 'Name']);
  expect(store.get(fromQueryState.selectedSubqueryFieldsState).Cases.map(({ field: name }) => name)).toEqual(['Subject']);

  const filterFields = store.get(fromQueryState.filterQueryFieldsState);
  expect(filterFields.map(({ id }) => id)).toContain('New__c');
  expect(filterFields.find(({ id }) => id === 'Account')?.childItems?.map(({ id }) => id)).toContain('Account.NewAccountField__c');
}

describe('reloading query fields', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reloads the fields and keeps selections when returning after the org changed', async () => {
    const { unmount, store, page } = await setup();
    const priorChildRelationships = store.get(fromQueryState.queryChildRelationships);
    unmount();
    mockOrgMetadata(UPDATED, 1);
    render(page(0));

    await waitFor(() => expect(getFieldNames(store, 'Contact|')).toContain('New__c'));
    expectReloaded(store);
    expect(store.get(fromQueryState.queryChildRelationships)).toBe(priorChildRelationships);
    // Nothing is out of date, the object that could not be described is not shown anymore
    expect(store.get(fromQueryState.queryFieldsDescribeVersion)).toBe(1);
    expect(fireToast).not.toHaveBeenCalled();
  });

  it('reloads the fields and keeps selections when the object list is refreshed', async () => {
    const { rerender, store, page } = await setup();
    mockOrgMetadata({ ...UPDATED, Gone__c: INITIAL.Gone__c }, 1);
    rerender(page(1));

    await waitFor(() => expect(getFieldNames(store, 'Contact|')).toContain('New__c'));
    expectReloaded(store);
    expect(store.get(fromQueryState.queryFieldsDescribeVersion)).toBe(1);
    expect(fireToast).not.toHaveBeenCalled();
  });

  it('does not describe anything when returning and nothing changed', async () => {
    const { unmount, page } = await setup();
    unmount();
    render(page(0));
    expect(describeSObject).not.toHaveBeenCalled();
  });

  it('keeps the current fields and lets the user know when they cannot be reloaded', async () => {
    const { rerender, store, page } = await setup();
    mockOrgMetadata({}, 1);
    rerender(page(1));

    await waitFor(() => expect(fireToast).toHaveBeenCalledTimes(1));
    expect(new Set(getFieldNames(store, 'Contact|'))).toEqual(new Set(INITIAL.Contact.map(({ name }) => name)));
    expect(getSelectedNames(store)).toHaveLength(5);
    // They are still out of date
    expect(store.get(fromQueryState.queryFieldsDescribeVersion)).toBe(0);
  });

  it('keeps a field that was selected while the fields were reloaded', async () => {
    const { rerender, store, page } = await setup();
    mockOrgMetadata(UPDATED, 1);
    let finishDescribe: () => void = () => undefined;
    const describe = vi.mocked(describeSObject).getMockImplementation() as typeof describeSObject;
    const blocked = new Promise<void>((resolve) => (finishDescribe = resolve));
    vi.mocked(describeSObject).mockImplementation(async (...args) => blocked.then(() => describe(...args)));
    rerender(page(1));

    act(() => {
      store.set(fromQueryState.queryFieldsMapState, (prior) => ({
        ...prior,
        'Contact|Account.': { ...prior['Contact|Account.'], selectedFields: new Set(['Id', 'Name']) },
      }));
    });
    await act(async () => finishDescribe());

    await waitFor(() => expect(getFieldNames(store, 'Contact|')).toContain('New__c'));
    expect(Array.from(store.get(fromQueryState.queryFieldsMapState)['Contact|Account.'].selectedFields)).toEqual(['Id', 'Name']);
  });
});
