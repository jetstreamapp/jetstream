import { FieldSetType } from '@jetstream/types';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import SobjectFieldListFieldSets from '../SobjectFieldListFieldSets';

function renderFieldSets(fieldSets: FieldSetType[]) {
  const onChange = vi.fn();
  render(<SobjectFieldListFieldSets idPrefix="Account|" fieldSets={fieldSets} onChange={onChange} />);
  return onChange;
}

describe('SobjectFieldListFieldSets', () => {
  test('selects standard and custom together as all fields', () => {
    const onChange = renderFieldSets(['STANDARD']);
    fireEvent.click(screen.getByLabelText('All custom'));
    expect(onChange).toHaveBeenCalledWith(['ALL']);
  });

  test('removes a set that is unchecked', () => {
    const onChange = renderFieldSets(['STANDARD']);
    fireEvent.click(screen.getByLabelText('All standard'));
    expect(onChange).toHaveBeenCalledWith([]);
  });

  test('selecting all fields replaces the other sets', () => {
    const onChange = renderFieldSets(['STANDARD']);
    fireEvent.click(screen.getByLabelText('All fields'));
    expect(onChange).toHaveBeenCalledWith(['ALL']);
  });

  test('selecting a set drops ALL', () => {
    const onChange = renderFieldSets(['ALL']);
    fireEvent.click(screen.getByLabelText('All standard'));
    expect(onChange).toHaveBeenCalledWith(['STANDARD']);
  });

  test('warns about the limit only when ALL or CUSTOM is selected', () => {
    const { unmount } = render(<SobjectFieldListFieldSets idPrefix="a" fieldSets={['STANDARD']} onChange={vi.fn()} />);
    expect(screen.queryByText(/require a limit of 200/)).toBeNull();
    unmount();
    render(<SobjectFieldListFieldSets idPrefix="b" fieldSets={['CUSTOM']} onChange={vi.fn()} />);
    expect(screen.getByText(/require a limit of 200/)).toBeTruthy();
  });
});
