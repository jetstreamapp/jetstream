import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { formatISO } from 'date-fns/formatISO';
import { parseISO } from 'date-fns/parseISO';
import { describe, expect, test, vi } from 'vitest';
import { EditorDate, EditorDateTime } from '../editors/CellEditors';
import { DataTableEditorProps } from '../grid-types';

interface Row {
  Value: string | number | null;
}

function getProps(value: Row['Value']) {
  const onRowChange = vi.fn();
  const onClose = vi.fn();
  const props = {
    row: { Value: value },
    column: { key: 'Value', name: 'Value' },
    rowIndex: 0,
    colIndex: 0,
    onRowChange,
    onClose,
  } as unknown as DataTableEditorProps<Row>;
  return { props, onRowChange, onClose };
}

/** Local times are used throughout so that the expectations hold in every time zone */
const originalDateTime = formatISO(new Date(2024, 4, 10, 14, 35, 12));

describe('EditorDateTime', () => {
  test('keeps the time of day when a different day is picked', async () => {
    const { props, onRowChange } = getProps(originalDateTime);
    render(<EditorDateTime {...props} />);

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '2024-05-11' } });
    fireEvent.blur(input);

    await waitFor(() => expect(onRowChange).toHaveBeenCalledWith(expect.anything(), true));
    const value = onRowChange.mock.lastCall?.[0].Value;
    expect(value).toContain('T');
    expect(parseISO(value)).toEqual(new Date(2024, 4, 11, 14, 35, 12));
  });

  test('uses the start of the day in the local time zone when the cell was empty', async () => {
    const { props, onRowChange } = getProps(null);
    render(<EditorDateTime {...props} />);

    fireEvent.click(screen.getByText('15'));

    await waitFor(() => expect(onRowChange).toHaveBeenCalledWith(expect.anything(), true));
    const now = new Date();
    expect(parseISO(onRowChange.mock.lastCall?.[0].Value)).toEqual(new Date(now.getFullYear(), now.getMonth(), 15));
  });
});

describe('EditorDate', () => {
  test('commits a date without a time', async () => {
    const { props, onRowChange } = getProps('2024-05-10');
    render(<EditorDate {...props} />);

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '2024-05-11' } });
    fireEvent.blur(input);

    await waitFor(() => expect(onRowChange).toHaveBeenCalledWith(expect.objectContaining({ Value: '2024-05-11' }), true));
  });
});
