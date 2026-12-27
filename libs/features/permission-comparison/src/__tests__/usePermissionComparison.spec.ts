import type { SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePermissionComparison } from '../usePermissionComparison';
import type { PermissionDifferenceCategory, PermissionSetMatch, PermissionSnapshot } from '../utils/permission-comparison-types';

const { loadPermissionSnapshot } = vi.hoisted(() => ({ loadPermissionSnapshot: vi.fn() }));

vi.mock('@jetstream/shared/client-logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../utils/load-permission-snapshot', () => ({
  loadPermissionSnapshot,
  PermissionComparisonCanceledError: class PermissionComparisonCanceledError extends Error {},
}));

const sourceOrg = { uniqueId: 'source' } as SalesforceOrgUi;
const targetOrg = { uniqueId: 'target' } as SalesforceOrgUi;
const matches = [{ key: 'k', source: { Id: 'S' }, target: { Id: 'T' } }] as PermissionSetMatch[];
const options = {
  sourceOrg,
  targetOrg,
  matches,
  sobjects: [] as string[],
  categories: ['object'] as PermissionDifferenceCategory[],
  objectLabels: new Map<string, string>(),
};

const EMPTY_SNAPSHOT: PermissionSnapshot = {
  objectPermissions: [],
  fieldPermissions: [],
  tabSettings: [],
  setupEntityAccess: [],
  systemPermissionFields: [],
  systemPermissionsByParentId: {},
  catalog: { objects: null, fields: null, tabs: null, setupEntities: { ApexClass: null, ApexPage: null, CustomPermission: null } },
  unresolvedSetupEntityCount: 0,
  warnings: [],
};

describe('usePermissionComparison', () => {
  beforeEach(() => {
    loadPermissionSnapshot.mockReset();
  });

  it('cancels the sibling org read when one org fails', async () => {
    let siblingIsCanceled: (() => boolean) | undefined;
    loadPermissionSnapshot.mockImplementation((org: SalesforceOrgUi, _permissionSets: unknown, options: { isCanceled: () => boolean }) => {
      if (org.uniqueId === 'source') {
        return Promise.reject(new Error('row budget exhausted'));
      }
      siblingIsCanceled = options.isCanceled;
      return new Promise(() => undefined);
    });

    const { result } = renderHook(() => usePermissionComparison(options));

    await waitFor(() => expect(result.current.errorMessage).toBe('row budget exhausted'));
    expect(result.current.loading).toBe(false);
    expect(siblingIsCanceled?.()).toBe(true);
  });

  it('only reads the target again after changes were applied', async () => {
    const targetCatalog = { catalog: EMPTY_SNAPSHOT.catalog, sobjectByTabName: new Map() };
    loadPermissionSnapshot.mockResolvedValue({ snapshot: EMPTY_SNAPSHOT, catalog: targetCatalog });

    const { result } = renderHook(() => usePermissionComparison(options));
    await waitFor(() => expect(result.current.loading).toBe(false));
    loadPermissionSnapshot.mockClear();

    const { sourceReadAt } = result.current;

    await act(async () => {
      expect(await result.current.compare({ targetOnly: true })).not.toBeNull();
    });

    expect(loadPermissionSnapshot).toHaveBeenCalledTimes(1);
    expect(loadPermissionSnapshot.mock.calls[0][0]).toBe(targetOrg);
    expect(loadPermissionSnapshot.mock.calls[0][2].previousCatalog).toBe(targetCatalog);
    expect(result.current.differences).not.toBeNull();
    // Nothing was read from the source again, so its time must not suggest otherwise
    expect(result.current.sourceReadAt).toBe(sourceReadAt);
  });
});
