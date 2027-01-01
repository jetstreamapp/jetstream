import { axeScan } from '@jetstream/test-utils';
import { FieldSetType } from '@jetstream/types';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import SobjectFieldListFieldSets from '../SobjectFieldListFieldSets';

function renderFieldSets(fieldSet: FieldSetType | null) {
  const onChange = vi.fn();
  render(<SobjectFieldListFieldSets idPrefix="Account|" fieldSet={fieldSet} onChange={onChange} />);
  return onChange;
}

describe('SobjectFieldListFieldSets', () => {
  test('selects standard and custom together as all fields', () => {
    const onChange = renderFieldSets('STANDARD');
    fireEvent.click(screen.getByLabelText('All custom'));
    expect(onChange).toHaveBeenCalledWith('ALL');
  });

  test('clears the set when it is unchecked', () => {
    const onChange = renderFieldSets('STANDARD');
    fireEvent.click(screen.getByLabelText('All standard'));
    expect(onChange).toHaveBeenCalledWith(null);
  });

  test('selecting all fields replaces the other sets', () => {
    const onChange = renderFieldSets('STANDARD');
    fireEvent.click(screen.getByLabelText('All fields'));
    expect(onChange).toHaveBeenCalledWith('ALL');
  });

  test('selecting a narrower set replaces ALL', () => {
    const onChange = renderFieldSets('ALL');
    fireEvent.click(screen.getByLabelText('All standard'));
    expect(onChange).toHaveBeenCalledWith('STANDARD');
  });

  test('warns about the limit only when ALL or CUSTOM is selected', async () => {
    const { unmount } = render(<SobjectFieldListFieldSets idPrefix="a" fieldSet="STANDARD" onChange={vi.fn()} />);
    expect(screen.queryByText(/require a limit of 200/)).toBeNull();
    unmount();
    const { container } = render(<SobjectFieldListFieldSets idPrefix="b" fieldSet="CUSTOM" onChange={vi.fn()} />);
    expect(screen.getByText(/require a limit of 200/)).toBeTruthy();
    expect((await axeScan(container)).violations).toEqual([]);
  });
});
