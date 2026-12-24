import { invalidateDescribeCache } from '@jetstream/shared/data';
import { SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateDescribesForPermissionChanges } from '../permission-manager-utils';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
  invalidateDescribeCache: vi.fn(),
}));

type Changes = Parameters<typeof invalidateDescribesForPermissionChanges>[1];

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;

function changesFor(...sobjects: string[]) {
  return { permissionSaveResults: sobjects.map((sobject) => ({ dirtyPermission: { sobject } })) };
}

describe('invalidateDescribesForPermissionChanges', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('invalidates the objects with changed object or field permissions', async () => {
    await invalidateDescribesForPermissionChanges(org, {
      objectPermissionData: changesFor('Account'),
      fieldPermissionData: changesFor('Contact'),
    } as unknown as Changes);
    expect(invalidateDescribeCache).toHaveBeenCalledExactlyOnceWith(org, { sobjects: ['Account', 'Contact'] });
  });

  it('invalidates every object when system permissions changed', async () => {
    await invalidateDescribesForPermissionChanges(org, {
      objectPermissionData: changesFor('Account'),
      systemPermissionData: changesFor(),
    } as unknown as Changes);
    expect(invalidateDescribeCache).toHaveBeenCalledExactlyOnceWith(org);
  });

  it('does nothing when only other permissions changed', async () => {
    await invalidateDescribesForPermissionChanges(org, {});
    expect(invalidateDescribeCache).not.toHaveBeenCalled();
  });
});
