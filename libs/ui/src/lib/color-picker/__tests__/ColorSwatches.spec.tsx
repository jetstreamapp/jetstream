import { axeScan } from '@jetstream/test-utils';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ColorSwatches, ColorSwatchItem } from '../ColorSwatches';

const items: ColorSwatchItem[] = [
  { id: 'none', label: 'No color' },
  { id: '#EF4444', color: '#EF4444', label: 'Red' },
  { id: '#10B981', color: '#10B981', label: 'Green' },
];

describe('ColorSwatches', () => {
  test('exposes swatches as a named listbox with the selected option marked', () => {
    render(<ColorSwatches label="Org color" items={items} selectedItem="#EF4444" onSelection={vi.fn()} />);

    expect(screen.getByRole('listbox', { name: 'Org color' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Red' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('option', { name: 'No color' }).getAttribute('aria-selected')).toBe('false');
  });

  test('the selected swatch is the only tab stop', () => {
    render(<ColorSwatches label="Org color" items={items} selectedItem="#10B981" onSelection={vi.fn()} />);

    const tabIndexes = screen.getAllByRole('option').map((option) => option.tabIndex);
    expect(tabIndexes).toEqual([-1, -1, 0]);
  });

  test('the first swatch is the tab stop when nothing matches the selection', () => {
    render(<ColorSwatches label="Org color" items={items} onSelection={vi.fn()} />);

    const tabIndexes = screen.getAllByRole('option').map((option) => option.tabIndex);
    expect(tabIndexes).toEqual([0, -1, -1]);
  });

  test('clicking a swatch selects it', () => {
    const onSelection = vi.fn();
    render(<ColorSwatches label="Org color" items={items} onSelection={onSelection} />);

    fireEvent.click(screen.getByRole('option', { name: 'Green' }));

    expect(onSelection).toHaveBeenCalledWith(items[2]);
  });

  test('arrow keys move focus without selecting, and wrap around', () => {
    const onSelection = vi.fn();
    render(<ColorSwatches label="Org color" items={items} selectedItem="#10B981" onSelection={onSelection} />);

    const green = screen.getByRole('option', { name: 'Green' });
    green.focus();
    fireEvent.keyDown(green, { key: 'ArrowRight' });

    const noColor = screen.getByRole('option', { name: 'No color' });
    expect(document.activeElement).toBe(noColor);
    expect(noColor.tabIndex).toBe(0);

    fireEvent.keyDown(noColor, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(green);
    expect(onSelection).not.toHaveBeenCalled();
  });

  test('Home, End and vertical arrows move focus', () => {
    render(<ColorSwatches label="Org color" items={items} onSelection={vi.fn()} />);
    const [noColor, red, green] = screen.getAllByRole('option');

    noColor.focus();
    fireEvent.keyDown(noColor, { key: 'End' });
    expect(document.activeElement).toBe(green);

    fireEvent.keyDown(green, { key: 'Home' });
    expect(document.activeElement).toBe(noColor);

    fireEvent.keyDown(noColor, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(red);

    fireEvent.keyDown(red, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(noColor);
  });

  test('modified arrow keys are left to the browser', () => {
    render(<ColorSwatches label="Org color" items={items} onSelection={vi.fn()} />);
    const [noColor] = screen.getAllByRole('option');

    noColor.focus();
    const notPrevented = fireEvent.keyDown(noColor, { key: 'ArrowRight', altKey: true });

    expect(notPrevented).toBe(true);
    expect(document.activeElement).toBe(noColor);
  });

  test('leaving the group resets the tab stop to the selected swatch, moving within it does not', () => {
    render(
      <>
        <ColorSwatches label="Org color" items={items} selectedItem="#EF4444" onSelection={vi.fn()} />
        <button>Outside</button>
      </>,
    );
    const [noColor, red, green] = screen.getAllByRole('option');

    red.focus();
    fireEvent.keyDown(red, { key: 'ArrowRight' });
    expect(green.tabIndex).toBe(0);
    expect(red.tabIndex).toBe(-1);

    act(() => screen.getByRole('button', { name: 'Outside' }).focus());
    expect(red.tabIndex).toBe(0);
    expect(green.tabIndex).toBe(-1);
    expect(noColor.tabIndex).toBe(-1);
  });

  test('a shrinking list never leaves the group without a tab stop', () => {
    const { rerender } = render(<ColorSwatches label="Org color" items={items} onSelection={vi.fn()} />);
    const [noColor, , green] = screen.getAllByRole('option');

    noColor.focus();
    fireEvent.keyDown(noColor, { key: 'End' });
    expect(document.activeElement).toBe(green);

    rerender(<ColorSwatches label="Org color" items={items.slice(0, 2)} onSelection={vi.fn()} />);

    const tabIndexes = screen.getAllByRole('option').map((option) => option.tabIndex);
    expect(tabIndexes).toEqual([0, -1]);
  });

  test('Enter and Space select the focused swatch', () => {
    const onSelection = vi.fn();
    render(<ColorSwatches label="Org color" items={items} onSelection={onSelection} />);

    fireEvent.keyDown(screen.getByRole('option', { name: 'Red' }), { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('option', { name: 'Green' }), { key: ' ' });

    expect(onSelection).toHaveBeenNthCalledWith(1, items[1]);
    expect(onSelection).toHaveBeenNthCalledWith(2, items[2]);
  });

  test('holding Enter selects only once', () => {
    const onSelection = vi.fn();
    render(<ColorSwatches label="Org color" items={items} onSelection={onSelection} />);
    const red = screen.getByRole('option', { name: 'Red' });

    fireEvent.keyDown(red, { key: 'Enter' });
    fireEvent.keyDown(red, { key: 'Enter', repeat: true });
    fireEvent.keyDown(red, { key: 'Enter', repeat: true });

    expect(onSelection).toHaveBeenCalledTimes(1);
  });

  test('has no axe violations', async () => {
    const { baseElement } = render(<ColorSwatches label="Org color" items={items} selectedItem="#EF4444" onSelection={vi.fn()} />);

    const results = await axeScan(baseElement);
    expect(results.violations).toEqual([]);
  });
});
