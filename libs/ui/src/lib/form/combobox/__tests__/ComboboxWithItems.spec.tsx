import { axeScan } from '@jetstream/test-utils';
import { ListItem } from '@jetstream/types';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { ComboboxWithItems } from '../ComboboxWithItems';

const ITEMS: ListItem[] = [
  { id: 'audit', label: 'audit', value: 'audit' },
  { id: 'weekly', label: 'weekly', value: 'weekly' },
];

function renderCreatable({ canCreate, itemProps }: { canCreate?: (text: string) => boolean; itemProps?: (item: ListItem) => object } = {}) {
  const onSelected = vi.fn();
  const onCreate = vi.fn();
  const result = render(
    <ComboboxWithItems
      comboboxProps={{ label: 'Tags' }}
      items={ITEMS}
      itemProps={itemProps}
      createItem={{ getLabel: (text) => `Create tag "${text}"`, onCreate, canCreate }}
      onSelected={onSelected}
    />,
  );
  const input = result.container.querySelector('input') as HTMLInputElement;
  return { ...result, input, onSelected, onCreate };
}

/** Mirrors a real keystroke: the value changes, then Combobox reads it on keyup */
function type(input: HTMLInputElement, value: string) {
  fireEvent.click(input);
  fireEvent.change(input, { target: { value } });
  fireEvent.keyUp(input, { key: value.slice(-1) });
}

function pressEnter(input: HTMLInputElement) {
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyUp(input, { key: 'Enter' });
}

function getOptionLabels() {
  return screen.getAllByRole('option').map((option) => option.textContent);
}

describe('ComboboxWithItems createItem', () => {
  test('offers the typed text first when nothing contains it, and Enter creates it', async () => {
    const { baseElement, input, onCreate, onSelected } = renderCreatable();
    type(input, '  monthly ');

    expect(getOptionLabels()[0]).toContain('Create tag "monthly"');
    pressEnter(input);

    expect(onCreate).toHaveBeenCalledWith('monthly');
    expect(onSelected).not.toHaveBeenCalled();
    expect((await axeScan(baseElement)).violations).toEqual([]);
  });

  test('lists the create option after the matches when an existing item contains the text', () => {
    const { input } = renderCreatable();
    type(input, 'aud');

    const labels = getOptionLabels();
    expect(labels[labels.length - 1]).toContain('Create tag "aud"');
  });

  test('Enter picks the exactly typed item before the debounced filter applies', () => {
    const { input, onCreate, onSelected } = renderCreatable();
    type(input, 'Weekly');
    // The fuzzy results have not caught up yet, so "audit" is still listed first
    expect(getOptionLabels()[0]).toBe('audit');
    pressEnter(input);

    expect(onSelected).toHaveBeenCalledWith(expect.objectContaining({ value: 'weekly' }));
    expect(onCreate).not.toHaveBeenCalled();
  });

  test('does not offer to create a value that already exists, ignoring case', () => {
    const { input } = renderCreatable();
    type(input, 'AUDIT');

    expect(getOptionLabels().some((label) => label?.includes('Create tag'))).toBe(false);
  });

  test('choosing the create option with the pointer calls onCreate', () => {
    const { input, onCreate } = renderCreatable();
    type(input, 'monthly');

    fireEvent.click(screen.getByText('Create tag "monthly"'));

    expect(onCreate).toHaveBeenCalledWith('monthly');
  });

  test('does not offer to create a value the caller rejects', () => {
    const { input } = renderCreatable({ canCreate: (text) => text.toLowerCase() !== 'monthly' });
    type(input, 'Monthly');

    expect(screen.queryAllByRole('option').some((option) => option.textContent?.includes('Create tag'))).toBe(false);
  });

  test('keeps the keyboard-focused create option when the debounced results shrink the list', async () => {
    const { input, onCreate } = renderCreatable();
    type(input, 'aud');
    // Before the debounced filter applies, ArrowUp lands on the create option at the end of the full list
    fireEvent.keyUp(input, { key: 'ArrowUp' });
    expect(document.activeElement?.textContent).toContain('Create tag "aud"');

    await waitFor(() => expect(getOptionLabels()).toHaveLength(2));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Enter' });

    expect(onCreate).toHaveBeenCalledWith('aud');
  });

  test('does not pass the create option to itemProps', () => {
    const itemProps = vi.fn((_item: ListItem) => ({}));
    const { input } = renderCreatable({ itemProps });
    type(input, 'monthly');

    expect(itemProps.mock.calls.every(([item]) => item.value !== 'monthly')).toBe(true);
  });
});
