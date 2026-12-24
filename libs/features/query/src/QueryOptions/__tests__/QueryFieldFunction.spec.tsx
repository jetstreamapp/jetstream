import { Field, QueryFieldWithPolymorphic } from '@jetstream/types';
import { fromQueryState } from '@jetstream/ui-core';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import QueryFieldFunction from '../QueryFieldFunction';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
}));

function createField(field: string): QueryFieldWithPolymorphic {
  return { field, polymorphicObj: undefined, metadata: { name: field, label: field, type: 'string' } as Field };
}

const FIELD_A = createField('FieldA');
const FIELD_B = createField('FieldB');

function renderFunctions() {
  const store = createStore();
  store.set(fromQueryState.fieldFilterFunctions, [
    { selectedField: FIELD_A, selectedFunction: 'COUNT', alias: 'aliasA' },
    { selectedField: FIELD_B, selectedFunction: 'COUNT', alias: 'aliasB' },
  ]);
  const { container } = render(
    <Provider store={store}>
      <QueryFieldFunction hasGroupByClause selectedFields={[FIELD_A, FIELD_B]} />
    </Provider>,
  );
  return { store, container };
}

describe('QueryFieldFunction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the alias of the following row when a row is deleted', () => {
    const { store, container } = renderFunctions();

    fireEvent.click(container.querySelectorAll('button.slds-button_icon-border')[0]);
    act(() => vi.advanceTimersByTime(1000));

    expect(store.get(fromQueryState.fieldFilterFunctions)).toEqual([
      { selectedField: FIELD_B, selectedFunction: 'COUNT', alias: 'aliasB' },
    ]);
  });

  it('updates the alias of the edited row', () => {
    const { store, container } = renderFunctions();

    fireEvent.click(container.querySelectorAll('button.slds-button_icon-border-filled')[1]);
    fireEvent.change(screen.getByLabelText('Alias'), { target: { value: 'new_alias' } });

    expect(store.get(fromQueryState.fieldFilterFunctions).map(({ alias }) => alias)).toEqual(['aliasA', 'newalias']);
    expect((screen.getByLabelText('Alias') as HTMLInputElement).value).toBe('newalias');
  });
});
