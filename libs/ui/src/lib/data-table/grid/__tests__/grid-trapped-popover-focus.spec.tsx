import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { beforeAll, describe, expect, test } from 'vitest';
import { Popover } from '../../../popover/Popover';
import { DataTable } from '../../DataTable';
import { ColumnWithFilter } from '../grid-types';

interface Row {
  _key: string;
  Name: string;
}

/** The permission manager's shape: a cell whose only control opens a focus-trapping popover. */
const columns: ColumnWithFilter<Row, any>[] = [
  {
    key: 'Action',
    name: 'Action',
    renderCell: () => (
      <Popover trapFocus content={<button type="button">Apply</button>} buttonProps={{ className: 'slds-button' }}>
        Edit Row
      </Popover>
    ),
  },
  { key: 'Name', name: 'Record Name' },
];

const data: Row[] = [
  { _key: '1', Name: 'One' },
  { _key: '2', Name: 'Two' },
];

// The virtualizers measure the scroll container, which jsdom reports as 0x0 — nothing would render.
// Give every element a viewport-sized box so the grid mounts real rows.
beforeAll(() => {
  for (const property of ['clientHeight', 'clientWidth', 'offsetHeight', 'offsetWidth'] as const) {
    Object.defineProperty(HTMLElement.prototype, property, { configurable: true, value: 600 });
  }
  HTMLElement.prototype.getBoundingClientRect = () =>
    ({ width: 800, height: 600, top: 0, left: 0, bottom: 600, right: 800, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
});

function getCell(rowId: string, columnId: string): HTMLElement {
  const cell = document.querySelector(`[data-row-id="${rowId}"][data-col-id="${columnId}"]`);
  if (!cell) {
    throw new Error(`No cell rendered for row ${rowId} / column ${columnId}`);
  }
  return cell as HTMLElement;
}

describe('a focus-trapping popover opened from a cell', () => {
  // Tab past the last control (or Shift+Tab past the first) lands on one of the trap's focus guards for
  // a moment before it wraps. The guards sit outside the popover panel, so the grid used to read that
  // as focus leaving and dropped the active cell: closing the popover then resumed arrow navigation
  // from the wrong place.
  test('keeps the active cell while Tab wraps around inside the popover', async () => {
    const { getAllByText, findByText } = render(<DataTable columns={columns as any} data={data} getRowKey={(row) => row._key} />);
    const cell = getCell('1', 'Action');

    fireEvent.mouseDown(cell);
    expect(cell.tabIndex).toBe(0);

    fireEvent.click(getAllByText('Edit Row')[0]);
    const applyButton = await findByText('Apply');
    act(() => applyButton.focus());

    const focusGuard = await waitFor(() => {
      const guard = document.querySelector<HTMLElement>('[data-floating-ui-focus-guard]');
      expect(guard).not.toBeNull();
      return guard as HTMLElement;
    });
    act(() => focusGuard.focus());

    expect(getCell('1', 'Action').tabIndex).toBe(0);
  });
});
