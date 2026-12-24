import { act, render, screen } from '@testing-library/react';
import { ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SobjectListHeader } from '../SobjectListHeader';

vi.mock('../SobjectListFilter', () => ({ SobjectFieldListFilter: () => null }));

const MINUTE = 60_000;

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

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it('keeps the age of the list up to date while nothing else changes', () => {
  render(getHeader());
  expect(screen.getByText('Updated less than a minute ago')).toBeTruthy();

  act(() => vi.advanceTimersByTime(5 * MINUTE));
  expect(screen.getByText('Updated 5 minutes ago')).toBeTruthy();

  act(() => vi.advanceTimersByTime(55 * MINUTE));
  expect(screen.getByText('Updated about 1 hour ago')).toBeTruthy();
});

it('stops updating the age once it is not shown', () => {
  const { unmount } = render(getHeader());
  // Anything else that was scheduled runs only once
  act(() => vi.advanceTimersByTime(MINUTE));
  expect(vi.getTimerCount()).toBe(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('announces that the list is being updated, but not its age', () => {
  const updatedAt = Date.now();
  const { rerender } = render(getHeader({ updatedAt }));
  // Has to exist before it has content, otherwise screen readers do not announce it
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('');

  rerender(getHeader({ updatedAt, isReloading: true }));
  expect(status.textContent).toBe('Updating…');
  expect(screen.queryByText(/ago/)).toBeNull();

  rerender(getHeader({ updatedAt }));
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('');
  expect(screen.getByText('Updated less than a minute ago')).toBeTruthy();
});
