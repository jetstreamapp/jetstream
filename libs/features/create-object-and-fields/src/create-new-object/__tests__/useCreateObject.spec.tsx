import { invalidateDescribeCache } from '@jetstream/shared/data';
import { SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateFieldParams } from '../create-object-types';
import { savePermissionRecords } from '../create-object-utils';
import useCreateObject from '../useCreateObject';

vi.mock('@jetstream/shared/data', () => ({ invalidateDescribeCache: vi.fn() }));
vi.mock('@jetstream/shared/ui-utils', () => ({ tracker: { error: vi.fn() } }));
vi.mock('@jetstream/ui-core', () => ({
  useDeployMetadataPackage: () => ({ deployMetadata: vi.fn().mockResolvedValue({ success: true }), loading: false }),
}));
vi.mock('../create-object-utils', () => ({
  getMetadataPackage: vi.fn(),
  getObjectAndTabPermissionRecords: () => ({ objectPermissions: [{}], tabPermissions: [] }),
  savePermissionRecords: vi.fn(),
}));

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;

async function createObject() {
  const { result } = renderHook(() => useCreateObject({ apiVersion: 'v65.0', serverUrl: '', selectedOrg: org }));
  await act(async () => result.current.deployMetadata({ apiName: 'Invoice__c' } as CreateFieldParams));
  return result.current;
}

describe('useCreateObject', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invalidateDescribeCache).mockResolvedValue(undefined);
  });

  it('invalidates the describes for the object after permissions are saved', async () => {
    vi.mocked(savePermissionRecords).mockImplementation(async () => {
      expect(invalidateDescribeCache).not.toHaveBeenCalled();
      return { recordInsertResults: [], skippedObjectPermissions: [], skippedTabPermissions: [] } as never;
    });

    const { status } = await createObject();

    expect(status).toBe('SUCCESS');
    expect(invalidateDescribeCache).toHaveBeenCalledExactlyOnceWith(org, { sobjects: ['Invoice__c'] });
  });

  it('invalidates the describes for the object when permissions could not be saved', async () => {
    vi.mocked(savePermissionRecords).mockRejectedValue(new Error('Request timed out'));

    const { status } = await createObject();

    expect(status).toBe('FAILED');
    expect(invalidateDescribeCache).toHaveBeenCalledTimes(1);
  });
});
