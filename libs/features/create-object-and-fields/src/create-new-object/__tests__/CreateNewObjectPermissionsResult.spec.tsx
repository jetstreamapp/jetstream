import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CreateNewObjectPermissionsResult } from '../CreateNewObjectPermissionsResult';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
}));

describe('CreateNewObjectPermissionsResult', () => {
  it('reports success when every permission was created', () => {
    render(<CreateNewObjectPermissionsResult recordResults={{ skipped: 0, success: 2, failed: 0, errors: [] }} />);
    expect(screen.getByText('All permissions deployed successfully')).toBeTruthy();
    expect(screen.queryByText(/not changed/)).toBeNull();
  });

  it('does not report success when every permission already existed', () => {
    render(<CreateNewObjectPermissionsResult recordResults={{ skipped: 2, success: 0, failed: 0, errors: [] }} />);
    expect(screen.getByText(/2 permissions already existed and were not changed/)).toBeTruthy();
    expect(screen.queryByText(/deployed successfully/)).toBeNull();
  });

  it('reports skipped permissions along with successes and errors', () => {
    const { rerender } = render(<CreateNewObjectPermissionsResult recordResults={{ skipped: 1, success: 1, failed: 0, errors: [] }} />);
    expect(screen.getByText('New permissions deployed successfully')).toBeTruthy();
    expect(screen.getByText(/1 permission already existed and was not changed/)).toBeTruthy();

    rerender(<CreateNewObjectPermissionsResult recordResults={{ skipped: 1, success: 0, failed: 1, errors: ['Invalid access'] }} />);
    expect(screen.getByText('Invalid access')).toBeTruthy();
    expect(screen.getByText(/1 permission already existed/)).toBeTruthy();
  });
});
