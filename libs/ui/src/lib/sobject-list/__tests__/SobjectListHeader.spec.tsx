import { axeScan } from '@jetstream/test-utils';
import { render, screen } from '@testing-library/react';
import { ComponentProps } from 'react';
import { expect, it, vi } from 'vitest';
import { SobjectListHeader } from '../SobjectListHeader';

vi.mock('../SobjectListFilter', () => ({ SobjectFieldListFilter: () => null }));

function getHeader(props: Partial<ComponentProps<typeof SobjectListHeader>> = {}) {
  return (
    <SobjectListHeader
      label="Objects"
      updatedAt={Date.now()}
      isReloading={false}
      refreshDisabled={false}
      onFiltersChange={vi.fn()}
      onRefresh={vi.fn()}
      {...props}
    />
  );
}

it('spins the refresh icon and announces it while the list is being updated', async () => {
  const { container, rerender } = render(getHeader());
  const icon = () => screen.getByRole('img', { name: 'Reload objects' });
  // Has to exist before it has content, otherwise screen readers do not announce it
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('');
  expect(icon().classList.contains('spin')).toBe(false);

  rerender(getHeader({ isReloading: true }));
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('Updating…');
  expect((await axeScan(container)).violations).toEqual([]);
  expect(icon().classList.contains('spin')).toBe(true);

  rerender(getHeader());
  expect(status.textContent).toBe('');
  expect(icon().classList.contains('spin')).toBe(false);
});
