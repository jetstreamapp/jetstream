import type { SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadObjectsWithFullRecordVisibility } from '../load-record-visibility';

const { queryAllMock } = vi.hoisted(() => ({ queryAllMock: vi.fn() }));

vi.mock('@jetstream/shared/data', () => ({ queryAll: queryAllMock }));

const org = { uniqueId: 'org-1', userId: '005000000000001' } as unknown as SalesforceOrgUi;

type RecordsByObject = Partial<Record<'UserPermissionAccess' | 'PermissionSetAssignment' | 'ObjectPermissions', object[] | Error>>;

function mockRecords(recordsByObject: RecordsByObject) {
  queryAllMock.mockImplementation(async (_org: unknown, soql: string) => {
    const sobject = /FROM (\w+)/.exec(soql)?.[1] as keyof RecordsByObject;
    const records = recordsByObject[sobject] ?? [];
    if (records instanceof Error) {
      throw records;
    }
    return { queryResults: { done: true, records } };
  });
}

function assignment(PermissionSetId: string, overrides: object = {}) {
  return {
    PermissionSetId,
    ExpirationDate: null,
    PermissionSet: { HasActivationRequired: false },
    PermissionSetGroup: null,
    ...overrides,
  };
}

const NO_VIEW_ALL_DATA = [{ PermissionsViewAllData: false, PermissionsModifyAllData: false }];

describe('loadObjectsWithFullRecordVisibility', () => {
  beforeEach(() => {
    queryAllMock.mockReset();
  });

  it.each(['PermissionsViewAllData', 'PermissionsModifyAllData'])('includes every object when the user has %s', async (permission) => {
    mockRecords({ UserPermissionAccess: [{ ...NO_VIEW_ALL_DATA[0], [permission]: true }] });

    expect(await loadObjectsWithFullRecordVisibility(org, ['Account', 'Contact'])).toEqual(new Set(['Account', 'Contact']));
  });

  it('includes only objects with View All granted by one of the user assignments', async () => {
    mockRecords({
      UserPermissionAccess: NO_VIEW_ALL_DATA,
      PermissionSetAssignment: [assignment('0PS1')],
      ObjectPermissions: [
        { ParentId: '0PS1', SobjectType: 'Account' },
        { ParentId: '0PS-other-user', SobjectType: 'Contact' },
      ],
    });

    expect(await loadObjectsWithFullRecordVisibility(org, ['Account', 'Contact'])).toEqual(new Set(['Account']));
  });

  it('ignores assignments that may not be in effect', async () => {
    mockRecords({
      UserPermissionAccess: NO_VIEW_ALL_DATA,
      PermissionSetAssignment: [
        assignment('session', { PermissionSet: { HasActivationRequired: true } }),
        assignment('session-group', { PermissionSetGroup: { HasActivationRequired: true } }),
        assignment('expired', { ExpirationDate: '2020-01-01T00:00:00.000+0000' }),
        assignment('no-view-all'),
      ],
      ObjectPermissions: ['session', 'session-group', 'expired'].map((ParentId) => ({ ParentId, SobjectType: 'Account' })),
    });

    expect(await loadObjectsWithFullRecordVisibility(org, ['Account'])).toEqual(new Set());
  });

  it('reports no visibility when the permission queries fail', async () => {
    const error = new Error('INVALID_TYPE');
    mockRecords({ UserPermissionAccess: error, PermissionSetAssignment: error });

    expect(await loadObjectsWithFullRecordVisibility(org, ['Account'])).toEqual(new Set());
  });
});
