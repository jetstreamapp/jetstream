import type { SalesforceOrgUi } from '@jetstream/types';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePermissionComparison } from '../usePermissionComparison';
import type { PermissionSetMatch } from '../utils/permission-comparison-types';

const { loadPermissionSnapshot } = vi.hoisted(() => ({ loadPermissionSnapshot: vi.fn() }));

vi.mock('@jetstream/shared/client-logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../utils/load-permission-snapshot', () => ({
  loadPermissionSnapshot,
  PermissionComparisonCanceledError: class PermissionComparisonCanceledError extends Error {},
}));

const sourceOrg = { uniqueId: 'source' } as SalesforceOrgUi;
const targetOrg = { uniqueId: 'target' } as SalesforceOrgUi;
const matches = [{ key: 'k', source: { Id: 'S' }, target: { Id: 'T' } }] as PermissionSetMatch[];
const sobjects: string[] = [];

describe('usePermissionComparison', () => {
  beforeEach(() => {
    loadPermissionSnapshot.mockReset();
  });

  it('cancels the sibling org read when one org fails', async () => {
    let siblingIsCanceled: (() => boolean) | undefined;
    loadPermissionSnapshot.mockImplementation((org: SalesforceOrgUi, _ids: string[], options: { isCanceled: () => boolean }) => {
      if (org.uniqueId === 'source') {
        return Promise.reject(new Error('row budget exhausted'));
      }
      siblingIsCanceled = options.isCanceled;
      return new Promise(() => undefined);
    });

    const { result } = renderHook(() => usePermissionComparison(sourceOrg, targetOrg, matches, sobjects));

    await waitFor(() => expect(result.current.errorMessage).toBe('row budget exhausted'));
    expect(result.current.loading).toBe(false);
    expect(siblingIsCanceled?.()).toBe(true);
  });
});
