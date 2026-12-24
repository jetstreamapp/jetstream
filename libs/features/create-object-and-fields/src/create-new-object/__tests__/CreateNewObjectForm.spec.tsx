import { fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import { apiNameState, labelState, pluralLabelState, recordNameState } from '../create-object-state';
import { CreateNewObjectForm } from '../CreateNewObjectForm';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
}));

describe('CreateNewObjectForm', () => {
  it('fills in names from the label, then keeps customized names when the form is shown again', () => {
    const store = createStore();
    const renderForm = () =>
      render(
        <Provider store={store}>
          <CreateNewObjectForm loading={false} />
        </Provider>,
      );
    const { unmount } = renderForm();

    fireEvent.change(screen.getByLabelText(/^\W*Label$/), { target: { value: 'Company' } });
    expect([apiNameState, pluralLabelState, recordNameState].map((state) => store.get(state))).toEqual([
      'Company__c',
      'Company',
      'Company Name',
    ]);

    fireEvent.change(screen.getByLabelText(/Plural Label/), { target: { value: 'Companies' } });
    fireEvent.change(screen.getByLabelText(/Api Name/), { target: { value: 'Acme_Company__c' } });
    fireEvent.change(screen.getByLabelText(/Record Name/), { target: { value: 'Company Number' } });
    unmount();
    renderForm();

    expect([labelState, apiNameState, pluralLabelState, recordNameState].map((state) => store.get(state))).toEqual([
      'Company',
      'Acme_Company__c',
      'Companies',
      'Company Number',
    ]);
  });
});
