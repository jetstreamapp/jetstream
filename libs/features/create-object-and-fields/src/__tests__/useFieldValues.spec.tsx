import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { fieldRowsState } from '../create-fields.state';
import { useFieldValues } from '../useFieldValues';

function renderUseFieldValues() {
  const store = createStore();
  let renderCount = 0;
  const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
  const hook = renderHook(
    () => {
      renderCount++;
      return useFieldValues();
    },
    { wrapper },
  );
  return { store, hook, getRenderCount: () => renderCount };
}

describe('useFieldValues', () => {
  it('starts from the rows persisted in the atom', () => {
    const store = createStore();
    const persistedRows = store.get(fieldRowsState).map((row) => ({ ...row, label: { ...row.label, value: 'Persisted' } }));
    store.set(fieldRowsState, persistedRows);

    const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
    const { result } = renderHook(() => useFieldValues(), { wrapper });

    expect(result.current.rows[0].label.value).toBe('Persisted');
  });

  it('persists changed rows to the atom', () => {
    const { store, hook } = renderUseFieldValues();
    const rowKey = hook.result.current.rows[0]._key;

    act(() => hook.result.current.changeRow(rowKey, 'label', 'Region'));

    expect(store.get(fieldRowsState)[0].label.value).toBe('Region');
  });

  // Writing the atom must not schedule a second render per change: with machine-speed input the keystroke commits
  // outrun that pending render and React throws "Maximum update depth exceeded" (#185)
  it('renders once per change', () => {
    const { hook, getRenderCount } = renderUseFieldValues();
    const rowKey = hook.result.current.rows[0]._key;
    const rendersBefore = getRenderCount();

    act(() => hook.result.current.changeRow(rowKey, 'label', 'Region'));

    expect(getRenderCount() - rendersBefore).toBe(1);
  });
});
