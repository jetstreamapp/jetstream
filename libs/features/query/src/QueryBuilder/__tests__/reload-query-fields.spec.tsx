import { CachedMetadataChange, describeSObject, getDescribeCacheVersion, onCachedMetadataChanged } from '@jetstream/shared/data';
import { fetchFields, getListItemsFromFieldWithRelatedItems } from '@jetstream/shared/ui-utils';
import { Field, QueryFieldWithPolymorphic, SalesforceOrgUi } from '@jetstream/types';
import type { SobjectFieldList } from '@jetstream/ui';
import { fromQueryState } from '@jetstream/ui-core';
import { getSubqueryFieldBaseKey, initQueryFieldStateItem } from '@jetstream/ui-core/shared';
import { act, render, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import QueryFieldsComponent from '../QueryFields';

type FieldListProps = ComponentProps<typeof SobjectFieldList>;

const { mockOrg, fireToast, fieldList } = vi.hoisted(() => ({
  mockOrg: { uniqueId: 'org-1' },
  fireToast: vi.fn(),
  fieldList: { props: null as unknown as FieldListProps },
}));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
  describeSObject: vi.fn(),
  getDescribeCacheVersion: vi.fn(),
  onCachedMetadataChanged: vi.fn(() => () => undefined),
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
  SobjectFieldList: (props: FieldListProps) => {
    fieldList.props = props;
    return null;
  },
}));

const SUBQUERY_KEY = getSubqueryFieldBaseKey('Case', 'Cases');

const field = (name: string, overrides: Partial<Field> = {}) =>
  ({ name, label: name, type: 'string', filterable: true, sortable: true, groupable: true, referenceTo: [], ...overrides }) as Field;
const lookup = (name: string, relationshipName: string, ...referenceTo: string[]) =>
  field(name, { type: 'reference', relationshipName, referenceTo });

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

function mockOrgMetadata(
  fieldsBySobject: Record<string, Field[]>,
  version: number,
  childRelationshipsBySobject: Record<string, typeof childRelationships> = {},
) {
  vi.mocked(getDescribeCacheVersion).mockReturnValue(version);
  vi.mocked(describeSObject).mockImplementation(async (_org, name) => {
    if (!fieldsBySobject[name]) {
      throw new Error(`${name} does not exist`);
    }
    return {
      data: {
        name,
        fields: fieldsBySobject[name],
        childRelationships: structuredClone(childRelationshipsBySobject[name] ?? childRelationships),
      },
    } as never;
  });
}

/** Requests for the object are not answered until the returned function is called */
function holdDescribe(heldSobject: string) {
  const answer = vi.mocked(describeSObject).getMockImplementation() as typeof describeSObject;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  vi.mocked(describeSObject).mockImplementation(async (org, name, ...args) => {
    if (name === heldSobject) {
      await held;
    }
    return answer(org, name, ...args);
  });
  return () => act(async () => release());
}

function renderPage() {
  const store = createStore();
  const page = (reloadKey: number, sobject = 'Contact') => (
    <Provider store={store}>
      <QueryFieldsComponent
        selectedSObject={sobject}
        isTooling={false}
        reloadKey={reloadKey}
        onSelectionChanged={(fields) => store.set(fromQueryState.selectedQueryFieldsState, fields)}
      />
    </Provider>
  );
  return { ...render(page(0)), store, page };
}

/** Load the fields and make the selections that have to survive a reload */
async function setup() {
  mockOrgMetadata(INITIAL, 0);
  const { store, page, ...view } = renderPage();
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
    const finishDescribe = holdDescribe('Contact');
    rerender(page(1));

    act(() => {
      store.set(fromQueryState.queryFieldsMapState, (prior) => ({
        ...prior,
        'Contact|Account.': { ...prior['Contact|Account.'], selectedFields: new Set(['Id', 'Name']) },
      }));
    });
    await finishDescribe();

    await waitFor(() => expect(getFieldNames(store, 'Contact|')).toContain('New__c'));
    expect(Array.from(store.get(fromQueryState.queryFieldsMapState)['Contact|Account.'].selectedFields)).toEqual(['Id', 'Name']);
  });

  describe('when a related object is no longer available', () => {
    const NESTED_KEY = getSubqueryFieldBaseKey('CaseComment', 'Cases.CaseComments');
    const OTHER_KEY = getSubqueryFieldBaseKey('Task', 'Tasks');
    const FIELDS = { ...UPDATED, CaseComment: [field('Id')], Task: [field('Id')] };
    const RELATIONSHIPS = {
      Contact: [...childRelationships, { relationshipName: 'Tasks', childSObject: 'Task' }],
      Case: [{ relationshipName: 'CaseComments', childSObject: 'CaseComment' }],
    };

    async function setupSubqueries() {
      const view = await setup();
      mockOrgMetadata(FIELDS, 0, RELATIONSHIPS);
      const loadEntry = async (key: string, sobject: string) => ({
        ...(await fetchFields(mockOrg as SalesforceOrgUi, initQueryFieldStateItem(key, sobject), key)),
        selectedFields: new Set(['Id']),
      });
      const nested = await loadEntry(NESTED_KEY, 'CaseComment');
      const nestedLookup = await loadEntry(`${NESTED_KEY}Parent.`, 'Case');
      const other = await loadEntry(OTHER_KEY, 'Task');
      act(() => {
        view.store.set(fromQueryState.queryFieldsMapState, (prior) => ({
          ...prior,
          [NESTED_KEY]: nested,
          [nestedLookup.key]: nestedLookup,
          [OTHER_KEY]: other,
        }));
        view.store.set(fromQueryState.selectedSubqueryFieldsState, {
          Cases: toSelectedFields(['Subject']),
          'Cases.CaseComments': toSelectedFields(['Id']),
          Tasks: toSelectedFields(['Id']),
        });
        view.store.set(fromQueryState.selectedFieldSetsState, { '': 'STANDARD', Cases: 'STANDARD', Tasks: 'STANDARD' });
        view.store.set(fromQueryState.querySubqueryLimitState, { Cases: '1', 'Cases.CaseComments': '2', Tasks: '3' });
        view.store.set(fromQueryState.subqueryConfigPanelState, { relationshipPath: 'Cases.CaseComments', childSObject: 'CaseComment' });
      });
      return view;
    }

    const getSubqueryKeys = (store: Store) =>
      Object.keys(store.get(fromQueryState.queryFieldsMapState))
        .filter((key) => key.includes('~'))
        .sort();

    it.each([
      { name: 'the relationship was deleted', fields: FIELDS, contact: [RELATIONSHIPS.Contact[1]] },
      { name: 'the related object was deleted', fields: { ...FIELDS, Case: undefined }, contact: [RELATIONSHIPS.Contact[1]] },
      {
        name: 'the relationship belongs to another object now',
        fields: FIELDS,
        contact: [{ relationshipName: 'Cases', childSObject: 'Other__c' }, RELATIONSHIPS.Contact[1]],
      },
    ])('removes the subquery and everything nested within it when $name', async ({ fields, contact }) => {
      const { rerender, store, page } = await setupSubqueries();
      mockOrgMetadata(fields as unknown as Record<string, Field[]>, 1, { ...RELATIONSHIPS, Contact: contact });
      await act(async () => rerender(page(1)));

      await waitFor(() => expect(store.get(fromQueryState.queryFieldsDescribeVersion)).toBe(1));
      expect(getSubqueryKeys(store)).toEqual([OTHER_KEY]);
      expect(Object.keys(store.get(fromQueryState.selectedSubqueryFieldsState))).toEqual(['Tasks']);
      expect(store.get(fromQueryState.selectedFieldSetsState)).toEqual({ '': 'STANDARD', Tasks: 'STANDARD' });
      expect(store.get(fromQueryState.querySubqueryLimitState)).toEqual({ Tasks: '3' });
      expect(store.get(fromQueryState.subqueryConfigPanelState)).toBeNull();
      expect(store.get(fromQueryState.selectSubqueryCount)).toBe(1);
      expect(fireToast).not.toHaveBeenCalled();
    });

    it('only removes the nested subquery when the object above it is still related', async () => {
      const { rerender, store, page } = await setupSubqueries();
      mockOrgMetadata(FIELDS, 1, { ...RELATIONSHIPS, Case: [] });
      await act(async () => rerender(page(1)));

      await waitFor(() => expect(store.get(fromQueryState.queryFieldsDescribeVersion)).toBe(1));
      expect(getSubqueryKeys(store)).toEqual([SUBQUERY_KEY, OTHER_KEY].sort());
      expect(Object.keys(store.get(fromQueryState.selectedSubqueryFieldsState))).toEqual(['Cases', 'Tasks']);
      expect(store.get(fromQueryState.querySubqueryLimitState)).toEqual({ Cases: '1', Tasks: '3' });
    });

    it('keeps the subqueries of an object that could not be reloaded', async () => {
      const { rerender, store, page } = await setupSubqueries();
      mockOrgMetadata({ ...FIELDS, Contact: undefined } as unknown as Record<string, Field[]>, 1, { ...RELATIONSHIPS, Contact: [] });
      await act(async () => rerender(page(1)));

      await waitFor(() => expect(fireToast).toHaveBeenCalledTimes(1));
      expect(Object.keys(store.get(fromQueryState.selectedSubqueryFieldsState))).toEqual(['Cases', 'Cases.CaseComments', 'Tasks']);
    });
  });

  describe('when an object changed in Salesforce while the page is open', () => {
    async function publishChange(sobject: string) {
      const change: CachedMetadataChange = { orgUniqueId: 'org-1', metadata: { type: 'describeSObject', sobject, isTooling: false } };
      const listener = vi.mocked(onCachedMetadataChanged).mock.lastCall?.[0];
      await act(async () => listener?.(change));
    }

    it.each([['Contact'], ['Account'], ['Case']])('shows the new fields and keeps selections after a change to %s', async (sobject) => {
      const { store } = await setup();
      mockOrgMetadata(UPDATED, 1);

      await publishChange(sobject);

      await waitFor(() => expect(getFieldNames(store, 'Contact|')).toContain('New__c'));
      expectReloaded(store);
    });

    it('reloads once more, instead of once per object, when every object is reported while a reload is running', async () => {
      const { store } = await setup();
      mockOrgMetadata(INITIAL, 1);
      const releaseContact = holdDescribe('Contact');
      await publishChange('Contact');
      const loadedObjectCount = Object.keys(store.get(fromQueryState.queryFieldsMapState)).length;
      expect(describeSObject).toHaveBeenCalledTimes(loadedObjectCount);

      // Too late for the reload that is running
      mockOrgMetadata(UPDATED, 2);
      await publishChange('Account');
      await publishChange('Case');
      await publishChange('Gone__c');
      expect(describeSObject).toHaveBeenCalledTimes(loadedObjectCount);
      await releaseContact();

      await waitFor(() => expect(getFieldNames(store, 'Contact|')).toContain('New__c'));
      expectReloaded(store);
      expect(store.get(fromQueryState.queryFieldsDescribeVersion)).toBe(2);
    });

    it('ignores an object that is not shown', async () => {
      await setup();
      mockOrgMetadata(UPDATED, 1);

      await publishChange('Opportunity');

      expect(describeSObject).not.toHaveBeenCalled();
    });

    it('keeps the current fields without a message when they cannot be reloaded', async () => {
      const { store } = await setup();
      mockOrgMetadata({}, 1);

      await publishChange('Contact');

      await waitFor(() => expect(describeSObject).toHaveBeenCalled());
      expect(getSelectedNames(store)).toHaveLength(5);
      expect(fireToast).not.toHaveBeenCalled();
    });
  });

  describe('while a lookup is being expanded', () => {
    const FIELDS = {
      Contact: [field('Id'), lookup('AccountId', 'Account', 'Account'), lookup('OwnerId', 'Owner', 'User', 'Group')],
      Account: [field('Id'), field('Name')],
      User: [field('Id'), field('UserField')],
      Group: [field('Id'), field('GroupField')],
    };

    async function setupLoaded() {
      mockOrgMetadata(FIELDS, 0);
      const view = renderPage();
      await waitFor(() => expect(getFieldNames(view.store, 'Contact|')).toContain('OwnerId'));
      const expand = (fieldName: string, sobject: string) =>
        act(async () =>
          fieldList.props.onToggleExpand(
            'Contact|',
            view.store.get(fromQueryState.queryFieldsMapState)['Contact|'].fields[fieldName],
            sobject,
          ),
        );
      return { ...view, expand };
    }

    it('keeps the fields of the object that a lookup was switched to', async () => {
      const { store, page, rerender, expand } = await setupLoaded();
      await expand('OwnerId', 'User');
      mockOrgMetadata(FIELDS, 1);
      const finishReload = holdDescribe('Contact');
      rerender(page(1));

      await expand('OwnerId', 'Group');
      await finishReload();

      expect(store.get(fromQueryState.queryFieldsMapState)['Contact|Owner.'].sobject).toBe('Group');
      expect(getFieldNames(store, 'Contact|Owner.')).toEqual(['Id', 'GroupField']);
      expect(fireToast).not.toHaveBeenCalled();
    });

    it('finishes the expansion when the object list is refreshed', async () => {
      const { store, page, rerender, expand } = await setupLoaded();
      const finishExpansion = holdDescribe('Account');
      await expand('AccountId', 'Account');
      vi.mocked(getDescribeCacheVersion).mockReturnValue(1);
      await act(async () => rerender(page(1)));
      expect(store.get(fromQueryState.queryFieldsMapState)['Contact|Account.']?.loading).toBe(true);

      await finishExpansion();

      expect(getFieldNames(store, 'Contact|Account.')).toEqual(['Id', 'Name']);
      expect(store.get(fromQueryState.queryFieldsMapState)['Contact|Account.'].loading).toBe(false);
    });
  });

  describe('when the object did not load', () => {
    it('starts over with Id selected when the object list is refreshed after an error', async () => {
      mockOrgMetadata({}, 0);
      const { store, page, rerender } = renderPage();
      await waitFor(() => expect(store.get(fromQueryState.queryFieldsMapState)['Contact|'].hasError).toBe(true));

      mockOrgMetadata(UPDATED, 1);
      await act(async () => rerender(page(1)));

      const { hasError, selectedFields } = store.get(fromQueryState.queryFieldsMapState)['Contact|'];
      expect(hasError).toBe(false);
      expect(Array.from(selectedFields)).toEqual(['Id']);
      expect(getSelectedNames(store)).toEqual(['Id']);
      expect(store.get(fromQueryState.queryFieldsDescribeVersion)).toBe(1);
    });

    it('shows the newest fields when the object list is refreshed during the first load', async () => {
      mockOrgMetadata(INITIAL, 0);
      const finishFirstLoad = holdDescribe('Contact');
      const { store, page, rerender } = renderPage();

      mockOrgMetadata(UPDATED, 1);
      await act(async () => rerender(page(1)));
      await finishFirstLoad();

      expect(new Set(getFieldNames(store, 'Contact|'))).toEqual(new Set(UPDATED.Contact.map(({ name }) => name)));
      expect(store.get(fromQueryState.queryFieldsMapState)['Contact|'].loading).toBe(false);
    });

    it('does not keep loading when the object list is refreshed again before the retry finished', async () => {
      mockOrgMetadata({}, 0);
      const { store, page, rerender } = renderPage();
      await waitFor(() => expect(store.get(fromQueryState.queryFieldsMapState)['Contact|'].hasError).toBe(true));

      mockOrgMetadata(INITIAL, 1);
      const finishRetry = holdDescribe('Contact');
      await act(async () => rerender(page(1)));
      mockOrgMetadata(UPDATED, 2);
      await act(async () => rerender(page(2)));
      await finishRetry();

      expect(getFieldNames(store, 'Contact|')).toContain('New__c');
      expect(store.get(fromQueryState.queryFieldsMapState)['Contact|'].loading).toBe(false);
    });

    it('selects Id and fills the filter fields when the user tries again', async () => {
      mockOrgMetadata({}, 0);
      const { store } = renderPage();
      await waitFor(() => expect(store.get(fromQueryState.queryFieldsMapState)['Contact|'].hasError).toBe(true));

      mockOrgMetadata(UPDATED, 0);
      await act(async () => fieldList.props.errorReattempt('Contact|'));

      expect(store.get(fromQueryState.queryFieldsMapState)['Contact|'].hasError).toBe(false);
      expect(getSelectedNames(store)).toEqual(['Id']);
      expect(store.get(fromQueryState.filterQueryFieldsState).map(({ id }) => id)).toContain('New__c');
    });

    it('keeps the refreshed fields when the user tried again just before and that request fails late', async () => {
      mockOrgMetadata({}, 0);
      const { store, page, rerender } = renderPage();
      await waitFor(() => expect(store.get(fromQueryState.queryFieldsMapState)['Contact|'].hasError).toBe(true));

      const finishTryAgain = holdDescribe('Contact');
      await act(async () => fieldList.props.errorReattempt('Contact|'));
      mockOrgMetadata(UPDATED, 1);
      await act(async () => rerender(page(1)));
      await finishTryAgain();

      const { hasError, loading, selectedFields } = store.get(fromQueryState.queryFieldsMapState)['Contact|'];
      expect({ hasError, loading }).toEqual({ hasError: false, loading: false });
      expect(getFieldNames(store, 'Contact|')).toContain('New__c');
      expect(Array.from(selectedFields)).toEqual(['Id']);
    });

    it('ignores the retry when another object was selected', async () => {
      mockOrgMetadata({}, 0);
      const { store, page, rerender } = renderPage();
      await waitFor(() => expect(store.get(fromQueryState.queryFieldsMapState)['Contact|'].hasError).toBe(true));

      mockOrgMetadata(INITIAL, 1);
      const finishRetry = holdDescribe('Contact');
      await act(async () => rerender(page(1)));
      await act(async () => rerender(page(1, 'Account')));
      await finishRetry();

      expect(Object.keys(store.get(fromQueryState.queryFieldsMapState))).toEqual(['Account|']);
    });
  });
});
