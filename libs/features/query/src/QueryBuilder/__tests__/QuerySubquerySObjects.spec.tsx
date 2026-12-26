import { ChildRelationship, QueryFields, QueryFieldWithPolymorphic, SalesforceOrgUi } from '@jetstream/types';
import { fromQueryState } from '@jetstream/ui-core';
import { getSubqueryFieldBaseKey, initQueryFieldStateItem } from '@jetstream/ui-core/shared';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import QuerySubquerySObjects from '../QuerySubquerySObjects';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
}));
vi.mock('../QuerySubqueryLevel', () => ({
  default: ({ relationshipPath }: { relationshipPath: string }) => <div data-testid="level">{relationshipPath || 'root'}</div>,
}));

const getRelationship = (relationshipName: string, childSObject: string) => ({ relationshipName, childSObject }) as ChildRelationship;
const getEntry = (sobject: string, path: string, childRelationships: ChildRelationship[]): QueryFields =>
  initQueryFieldStateItem(getSubqueryFieldBaseKey(sobject, path), sobject, { childRelationships });

describe('QuerySubquerySObjects', () => {
  it('steps back to the closest level that is left when the one being viewed was removed', () => {
    const store = createStore();
    const cases = getEntry('Case', 'Contacts.Cases', [getRelationship('CaseComments', 'CaseComment')]);
    const contacts = getEntry('Contact', 'Contacts', [getRelationship('Cases', 'Case')]);
    const comments = getEntry('CaseComment', 'Contacts.Cases.CaseComments', []);
    const selected = [{ field: 'Id' } as QueryFieldWithPolymorphic];
    store.set(fromQueryState.queryFieldsMapState, { [contacts.key]: contacts, [cases.key]: cases, [comments.key]: comments });
    store.set(fromQueryState.selectedSubqueryFieldsState, {
      Contacts: selected,
      'Contacts.Cases': selected,
      'Contacts.Cases.CaseComments': selected,
    });
    render(
      <Provider store={store}>
        <QuerySubquerySObjects
          org={{} as SalesforceOrgUi}
          serverUrl=""
          isTooling={false}
          childRelationships={[getRelationship('Contacts', 'Contact')]}
          rootSObjectName="Account"
          onSelectionChanged={vi.fn()}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('subquery-navigator-button'));
    fireEvent.click(screen.getByText('CaseComments'));
    expect(screen.getByTestId('level').textContent).toBe('Contacts.Cases');

    act(() => store.set(fromQueryState.queryFieldsMapState, { [contacts.key]: contacts }));

    expect(screen.getByTestId('level').textContent).toBe('Contacts');
  });
});
