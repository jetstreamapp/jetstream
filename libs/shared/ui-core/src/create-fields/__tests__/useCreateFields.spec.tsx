import { genericRequest, invalidateDescribeCache, sobjectOperation } from '@jetstream/shared/data';
import { SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateFieldsResults, useCreateFields } from '../useCreateFields';

const { events } = vi.hoisted(() => ({ events: [] as string[] }));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
  genericRequest: vi.fn(),
  invalidateDescribeCache: vi.fn(),
  sobjectOperation: vi.fn(),
  updatePermissionSetRecords: vi.fn(),
}));
vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/ui-utils')>()),
  useBrowserNotifications: () => ({ notifyUser: vi.fn() }),
}));
vi.mock('../create-fields-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../create-fields-utils')>()),
  prepareCreateFieldsCompositeRequests: vi.fn(async (_org, _sobjects, _apiVersion, fields: { key: string }[]) => ({
    createFieldsPayloads: [{ compositeRequest: fields.map(({ key }) => ({ method: 'POST', referenceId: key, url: '' })) }],
    errorsByKey: {},
  })),
}));

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;

const lookup = {
  key: 'Contact_Partner__c',
  label: 'Contact.Partner__c',
  sobject: 'Contact',
  field: { fullName: 'Contact.Partner__c', type: 'Lookup', referenceTo: 'Partner__c' },
  state: 'NOT_STARTED',
  operation: 'INSERT',
} as unknown as CreateFieldsResults;

async function deployFields() {
  const { result } = renderHook(() =>
    useCreateFields({
      apiVersion: 'v65.0',
      serverUrl: '',
      selectedOrg: org,
      profiles: [],
      permissionSets: ['0PS000000000001'],
      profilesAndPermSetsById: {},
      sObjects: ['Contact'],
    }),
  );
  await act(async () => result.current.deployFields([lookup], []));
  return result.current;
}

describe('useCreateFields', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    events.length = 0;
    vi.mocked(genericRequest).mockImplementation(async () => {
      events.push('fields');
      return { compositeResponse: [{ body: { id: '00N000000000001' }, httpStatusCode: 201, referenceId: lookup.key }] };
    });
    vi.mocked(sobjectOperation).mockImplementation(async () => {
      events.push('permissions');
      return [{ success: true, id: '01k000000000001' }] as never;
    });
    vi.mocked(invalidateDescribeCache).mockImplementation(async () => {
      events.push('invalidated');
    });
  });

  it('invalidates the object and the parent of a lookup once permissions are applied', async () => {
    const { results } = await deployFields();

    expect(events).toEqual(['fields', 'permissions', 'invalidated']);
    expect(invalidateDescribeCache).toHaveBeenCalledWith(org, { sobjects: ['Contact', 'Partner__c'] });
    expect(results[0].state).toBe('SUCCESS');
  });

  it('invalidates describes when the deployment fails since some fields may have been created', async () => {
    vi.mocked(genericRequest).mockRejectedValue(new Error('Request timed out'));

    const { fatalError } = await deployFields();

    expect(fatalError).toBe(true);
    expect(events).toEqual(['invalidated']);
  });
});
