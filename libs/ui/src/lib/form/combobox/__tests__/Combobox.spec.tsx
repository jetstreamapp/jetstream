import { axeScan } from '@jetstream/test-utils';
import { ListItem } from '@jetstream/types';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, vi } from 'vitest';
import { Combobox } from '../Combobox';
import { ComboboxListItem } from '../ComboboxListItem';
import { ComboboxWithGroupedItems } from '../ComboboxWithGroupedItems';
import { ComboboxWithItems } from '../ComboboxWithItems';
import { ComboboxWithItemsTypeAhead } from '../ComboboxWithItemsTypeAhead';
import { ComboboxWithItemsVirtual } from '../ComboboxWithItemsVirtual';

const NOOP = () => undefined;

function getInput(container: HTMLElement) {
  return container.querySelector('input') as HTMLInputElement;
}

function getListbox(container: HTMLElement) {
  return container.querySelector('[role="listbox"]');
}

function renderOpen(extra: Record<string, unknown>) {
  const result = render(
    <Combobox label="Orgs" onKeyboardNavigation={NOOP} {...extra}>
      <ComboboxListItem id="a" label="one" selected={false} onSelection={NOOP} />
    </Combobox>,
  );
  fireEvent.click(getInput(result.container));
  return getListbox(result.container) as HTMLElement;
}

/** Owns the selection the way every app-level wrapper does, so selecting an option closes the list */
function SelectableHarness() {
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  return (
    <ComboboxWithItems
      comboboxProps={{ label: 'Orgs' }}
      items={[
        { id: 'a', label: 'one', value: 'a' },
        { id: 'b', label: 'two', value: 'b' },
      ]}
      selectedItemId={selectedItemId}
      onSelected={(item) => setSelectedItemId(item.id)}
    />
  );
}

describe('Combobox dropdownWidth', () => {
  test('defaults to fluid (panel pinned to input width)', () => {
    const listbox = renderOpen({});
    expect(listbox.className).toContain('slds-dropdown_fluid');
    expect(getComputedStyle(listbox).width).not.toBe('max-content');
  });

  test('drops fluid and applies the provided widths', () => {
    const listbox = renderOpen({ dropdownWidth: { minWidth: '100%', maxWidth: '32rem' } });
    expect(listbox.className).not.toContain('slds-dropdown_fluid');
    // jsdom resolves absolute lengths against the 16px default root font size, so the 32rem handed
    // to the component reads back as 512px. Percentages have no layout to resolve against, so
    // minWidth comes back verbatim.
    const styles = getComputedStyle(listbox);
    expect(styles.minWidth).toBe('100%');
    expect(styles.maxWidth).toBe('512px');
    // Without an explicit width the panel shrink-wraps to the input, because wrappable content never
    // pushes it wider - the bounds above would never come into play.
    expect(styles.width).toBe('max-content');
  });
});

describe('Combobox Enter key', () => {
  function renderClosed() {
    const onInputEnter = vi.fn();
    const result = render(
      <Combobox label="Orgs" onKeyboardNavigation={NOOP} onInputEnter={onInputEnter}>
        <ComboboxListItem id="a" label="one" selected={false} onSelection={NOOP} />
      </Combobox>,
    );
    return { ...result, onInputEnter, input: getInput(result.container) };
  }

  function pressEnter(element: HTMLElement) {
    fireEvent.keyDown(element, { key: 'Enter' });
    fireEvent.keyUp(element, { key: 'Enter' });
  }

  test('opens the closed list without picking an option, keeping focus on the input', async () => {
    const { container, baseElement, input, onInputEnter } = renderClosed();
    input.focus();
    expect(getListbox(container)).toBeNull();

    // fireEvent returns false when a handler called preventDefault — the press never reaches a wrapping form
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
    fireEvent.keyUp(input, { key: 'Enter' });

    expect(getListbox(container)).not.toBeNull();
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(onInputEnter).not.toHaveBeenCalled();

    const results = await axeScan(baseElement);
    expect(results.violations).toEqual([]);
  });

  test('a second Enter picks the first option', () => {
    const { input, onInputEnter } = renderClosed();
    pressEnter(input);
    pressEnter(input);
    expect(onInputEnter).toHaveBeenCalledTimes(1);
  });

  test('holding Enter on the closed input only opens the list', () => {
    const { container, input, onInputEnter } = renderClosed();
    fireEvent.keyDown(input, { key: 'Enter' });
    // Auto-repeat arrives once the list is already open
    expect(fireEvent.keyDown(input, { key: 'Enter', repeat: true })).toBe(false);
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    fireEvent.keyUp(input, { key: 'Enter' });

    expect(getListbox(container)).not.toBeNull();
    expect(onInputEnter).not.toHaveBeenCalled();
  });

  test('leaves a modified Enter to page-level shortcuts', () => {
    const { container, input, onInputEnter } = renderClosed();
    expect(fireEvent.keyDown(input, { key: 'Enter', metaKey: true })).toBe(true);
    fireEvent.keyUp(input, { key: 'Enter', metaKey: true });
    expect(getListbox(container)).toBeNull();
    expect(onInputEnter).not.toHaveBeenCalled();
  });

  test('ignores the keyup of an Enter that was pressed on an option while the list is still open', () => {
    const onKeyboardNavigation = vi.fn();
    const onInputEnter = vi.fn();
    const { container } = render(
      <Combobox label="Orgs" onKeyboardNavigation={onKeyboardNavigation} onInputEnter={onInputEnter}>
        <ComboboxListItem id="a" label="one" selected={false} onSelection={NOOP} />
      </Combobox>,
    );
    const input = getInput(container);
    fireEvent.click(input);
    const option = screen.getByRole('option', { name: 'one' });
    option.focus();

    // The list selects on keydown; a drill-in item keeps the list open and refocuses the input, so the
    // keyup of the same press lands on the input while the list is still open
    fireEvent.keyDown(option, { key: 'Enter' });
    expect(onKeyboardNavigation).toHaveBeenCalledWith('enter');
    input.focus();
    fireEvent.keyUp(input, { key: 'Enter' });
    expect(onInputEnter).not.toHaveBeenCalled();

    // A fresh Enter pressed on the input itself still picks the first option
    pressEnter(input);
    expect(onInputEnter).toHaveBeenCalledTimes(1);
  });

  test('selecting an option with Enter in the list does not reopen it', () => {
    const { container } = render(<SelectableHarness />);
    const input = getInput(container);
    fireEvent.click(input);
    fireEvent.keyUp(input, { key: 'ArrowDown' });
    const option = screen.getByRole('option', { name: 'one' });
    expect(document.activeElement).toBe(option);

    // Selection happens on keydown in the list and hands focus back to the input, so the same
    // press's keyup lands on the closed input
    fireEvent.keyDown(option, { key: 'Enter' });
    expect(getListbox(container)).toBeNull();
    expect(document.activeElement).toBe(input);
    fireEvent.keyUp(input, { key: 'Enter' });

    expect(getListbox(container)).toBeNull();
    expect(input.value).toBe('one');
  });
});

describe('Combobox wrappers with a disabled item', () => {
  // ComboboxWithItemsVirtual measures its scroll container, which jsdom reports as 0x0 - nothing would render
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(600);
    // @tanstack/virtual-core >= 3.19 sizes the scroll container from clientWidth/clientHeight instead of the offset pair
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const disabledItems: ListItem[] = [
    { id: 'a', label: 'one', value: 'a' },
    { id: 'b', label: 'two', value: 'b', disabled: true },
    { id: 'c', label: 'three', value: 'c', disabled: true, customRenderer: () => <span>three (custom)</span> },
  ];

  // Keyboard activation already skips disabled items, so a pointer click must not select them either
  test.each([
    [
      'ComboboxWithItems',
      (onSelected: (item: ListItem) => void) => (
        <ComboboxWithItems comboboxProps={{ label: 'Orgs' }} items={disabledItems} selectedItemId={null} onSelected={onSelected} />
      ),
    ],
    [
      'ComboboxWithGroupedItems',
      (onSelected: (item: ListItem) => void) => (
        <ComboboxWithGroupedItems
          comboboxProps={{ label: 'Orgs' }}
          groups={[{ id: 'group', label: 'Group', items: disabledItems }]}
          selectedItemId={null}
          onSelected={onSelected}
        />
      ),
    ],
    [
      'ComboboxWithItemsTypeAhead',
      (onSelected: (item: ListItem) => void) => (
        <ComboboxWithItemsTypeAhead
          comboboxProps={{ label: 'Orgs' }}
          items={disabledItems}
          selectedItemId={null}
          onSearch={() => Promise.resolve()}
          onSelected={onSelected}
        />
      ),
    ],
    [
      'ComboboxWithItemsVirtual',
      (onSelected: (item: ListItem) => void) => (
        <ComboboxWithItemsVirtual comboboxProps={{ label: 'Orgs' }} items={disabledItems} selectedItemId={null} onSelected={onSelected} />
      ),
    ],
  ])('%s marks disabled rows aria-disabled and ignores clicks on them', (_name, renderWrapper) => {
    const onSelected = vi.fn();
    const { container } = render(renderWrapper(onSelected));
    fireEvent.click(getInput(container));

    const disabledOptions = screen.getAllByRole('option').filter((option) => option.getAttribute('aria-disabled') === 'true');
    expect(disabledOptions.length).toBeGreaterThan(0);
    disabledOptions.forEach((option) => fireEvent.click(option));
    expect(onSelected).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('option', { name: 'one' }));
    expect(onSelected).toHaveBeenCalledTimes(1);
    expect(onSelected).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
  });

  test('ComboboxWithItems disables a custom-rendered row', () => {
    const onSelected = vi.fn();
    const { container } = render(
      <ComboboxWithItems comboboxProps={{ label: 'Orgs' }} items={disabledItems} selectedItemId={null} onSelected={onSelected} />,
    );
    fireEvent.click(getInput(container));

    const customOption = screen.getByRole('option', { name: 'three (custom)' });
    expect(customOption.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(customOption);
    expect(onSelected).not.toHaveBeenCalled();
  });
});

describe('ComboboxWithItemsTypeAhead loading', () => {
  test('keeps showing that a search is running when an earlier one finishes first', async () => {
    const finishSearch: (() => void)[] = [];
    const buildOnSearch = () => () => new Promise<void>((resolve) => finishSearch.push(resolve));
    const getElement = (onSearch: () => Promise<void>) => (
      <ComboboxWithItemsTypeAhead
        comboboxProps={{ label: 'Users' }}
        items={[]}
        selectedItemId={null}
        onSearch={onSearch}
        onSelected={NOOP}
      />
    );
    const { container, rerender } = render(getElement(buildOnSearch()));
    fireEvent.click(getInput(container));
    // A new onSearch (e.g. the org changed) starts another search, the same as a changed search term does
    rerender(getElement(buildOnSearch()));
    expect(finishSearch).toHaveLength(2);

    await act(async () => finishSearch[0]());
    expect(container.querySelector('.slds-spinner')).toBeTruthy();

    await act(async () => finishSearch[1]());
    expect(container.querySelector('.slds-spinner')).toBeNull();
  });
});
