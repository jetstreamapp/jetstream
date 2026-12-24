import { ExpressionConditionType, Field, QueryFields, SalesforceOrgUi } from '@jetstream/types';
import { fromQueryState } from '@jetstream/ui-core';
import { getSubqueryFieldBaseKey } from '@jetstream/ui-core/shared';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import QuerySubqueryConfigPanel from '../QuerySubqueryConfigPanel';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
}));

const PATH = 'Contacts';
const BASE_KEY = getSubqueryFieldBaseKey('Contact', PATH);

const NAME_FIELD = { name: 'Name', label: 'Name', type: 'string', filterable: true, sortable: true, referenceTo: [] } as unknown as Field;

const FILTER_ROW: ExpressionConditionType = {
  key: 0,
  resourceType: 'TEXT',
  selected: { resource: 'Name', resourceMeta: NAME_FIELD, resourceGroup: null, function: null, operator: 'eq', value: 'Acme' },
};

describe('QuerySubqueryConfigPanel', () => {
  it('shows the cleared filters and order by after clicking Clear', async () => {
    const store = createStore();
    store.set(fromQueryState.queryFieldsMapState, {
      [BASE_KEY]: {
        key: BASE_KEY,
        loading: false,
        hasError: false,
        sobject: 'Contact',
        fields: {},
        metadata: { fields: [NAME_FIELD] },
      } as unknown as QueryFields,
    });
    store.set(fromQueryState.querySubqueryFiltersState, { [PATH]: { action: 'AND', rows: [FILTER_ROW] } });
    store.set(fromQueryState.querySubqueryOrderByState, {
      [PATH]: [{ key: 0, field: 'Name', fieldLabel: 'Name', order: 'DESC', nulls: null }],
    });
    render(
      <Provider store={store}>
        <QuerySubqueryConfigPanel org={{} as SalesforceOrgUi} relationshipPath={PATH} childSObject="Contact" isOpen onClose={vi.fn()} />
      </Provider>,
    );
    const getInput = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
    expect(getInput('Value').value).toBe('Acme');
    expect((screen.getByRole('combobox', { name: 'Order' }) as HTMLInputElement).value).toContain('Descending');

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

    expect(getInput('Value').value).toBe('');
    expect((screen.getByRole('combobox', { name: 'Order' }) as HTMLInputElement).value).toContain('Ascending');

    // the cleared filter is not included with the next change
    fireEvent.change(getInput('Value'), { target: { value: 'new' } });
    await waitFor(() => {
      const [row] = store.get(fromQueryState.querySubqueryFiltersState)[PATH].rows as ExpressionConditionType[];
      expect(row.selected).toMatchObject({ resource: null, value: 'new' });
    });
  });
});
