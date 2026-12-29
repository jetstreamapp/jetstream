import { axeScan } from '@jetstream/test-utils';
import { render, screen } from '@testing-library/react';
import { ComponentProps } from 'react';
import { expect, it, vi } from 'vitest';
import { ListWithFilterMultiSelect } from '../ListWithFilterMultiSelect';

function getList(props: Partial<ComponentProps<typeof ListWithFilterMultiSelect>> = {}) {
  return (
    <ListWithFilterMultiSelect
      labels={{ listHeading: 'Profiles', filter: 'Filter Profiles', descriptorSingular: 'profile', descriptorPlural: 'profiles' }}
      items={[{ id: '1', label: 'Admin', value: '1' }]}
      selectedItems={[]}
      allowRefresh
      onSelected={vi.fn()}
      errorReattempt={vi.fn()}
      {...props}
    />
  );
}

it('keeps the items and spins the refresh icon while they are reloaded', () => {
  const { rerender } = render(getList());
  const refreshButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Reload profiles' });
  expect(refreshButton.querySelector('.spin')).toBeNull();

  rerender(getList({ isReloading: true }));
  expect(refreshButton.querySelector('.spin')).toBeTruthy();
  expect(refreshButton.disabled).toBe(true);
  expect(screen.getByText('Updating…')).toBeTruthy();
  expect(screen.getByText('Admin')).toBeTruthy();
});

it('keeps the items next to the error when they could not be reloaded', async () => {
  const { container } = render(getList({ hasError: true }));
  expect(screen.getByText(/There was an error loading profiles/)).toBeTruthy();
  expect(screen.getByText('Admin')).toBeTruthy();
  expect((await axeScan(container)).violations).toEqual([]);
});
