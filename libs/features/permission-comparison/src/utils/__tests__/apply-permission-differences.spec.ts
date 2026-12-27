import { invalidateDescribeCache, sobjectOperation, updatePermissionSetRecords } from '@jetstream/shared/data';
import type { SalesforceOrgUi } from '@jetstream/types';
import { applyPermissionDifferences, buildPermissionApplyPlan, PermissionApplyNotStartedError } from '../apply-permission-differences';
import { EMPTY_OBJECT_ACCESS } from '../compute-permission-differences';
import type {
  FieldPermissionDifference,
  ObjectPermissionDifference,
  PermissionDifference,
  SetupEntityAccessDifference,
  SystemPermissionDifference,
  TabVisibilityDifference,
} from '../permission-comparison-types';
import { assertPermissionSetsUnchanged } from '../permission-set-identity';
import { findChangedSetupEntityRowIds, readTargetPermissionValues, TargetPermissionValue } from '../read-target-permission-values';

vi.mock('@jetstream/shared/data', () => ({
  invalidateDescribeCache: vi.fn(),
  sobjectOperation: vi.fn(),
  updatePermissionSetRecords: vi.fn(),
}));
vi.mock('../permission-set-identity', () => ({ assertPermissionSetsUnchanged: vi.fn() }));
vi.mock('../read-target-permission-values', () => ({
  findChangedSetupEntityRowIds: vi.fn(),
  readTargetPermissionValues: vi.fn(),
}));

const sobjectOperationMock = vi.mocked(sobjectOperation);
const updatePermissionSetRecordsMock = vi.mocked(updatePermissionSetRecords);
const assertPermissionSetsUnchangedMock = vi.mocked(assertPermissionSetsUnchanged);
const invalidateDescribeCacheMock = vi.mocked(invalidateDescribeCache);
const findChangedSetupEntityRowIdsMock = vi.mocked(findChangedSetupEntityRowIds);
const readTargetPermissionValuesMock = vi.mocked(readTargetPermissionValues);
const targetOrg = { uniqueId: 'target', label: 'Target' } as SalesforceOrgUi;

const BASE = {
  matchKey: 'PermissionSet::sales_ops',
  parentLabel: 'Sales Ops',
  parentName: 'Sales_Ops',
  targetParentLabel: 'Sales Ops',
  parentType: 'PermissionSet' as const,
  targetParentId: '0PS_TARGET',
  sourceDisplay: '',
  targetDisplay: '',
  changeDisplay: '',
  direction: 'grant' as const,
  blockedReason: null,
};

function objectRow(overrides: Partial<ObjectPermissionDifference> = {}): ObjectPermissionDifference {
  return {
    ...BASE,
    id: 'object:Account',
    category: 'object',
    itemName: 'Account',
    itemLabel: 'Account',
    source: { ...EMPTY_OBJECT_ACCESS, read: true, edit: true },
    target: EMPTY_OBJECT_ACCESS,
    targetRecordId: null,
    ...overrides,
  };
}

function fieldRow(overrides: Partial<FieldPermissionDifference> = {}): FieldPermissionDifference {
  return {
    ...BASE,
    id: 'field:Account.Rating',
    category: 'field',
    sobject: 'Account',
    itemName: 'Account.Rating',
    itemLabel: 'Rating',
    source: { read: true, edit: false },
    target: { read: false, edit: false },
    targetRecordId: null,
    ...overrides,
  };
}

function tabRow(overrides: Partial<TabVisibilityDifference> = {}): TabVisibilityDifference {
  return {
    ...BASE,
    id: 'tab:standard-Account',
    category: 'tab',
    itemName: 'standard-Account',
    itemLabel: 'standard-Account',
    source: 'DefaultOn',
    target: null,
    targetRecordId: null,
    ...overrides,
  };
}

function setupRow(overrides: Partial<SetupEntityAccessDifference> = {}): SetupEntityAccessDifference {
  return {
    ...BASE,
    id: 'setup:MyClass',
    category: 'setup',
    entityType: 'ApexClass',
    itemName: 'MyClass',
    itemLabel: 'MyClass',
    source: true,
    target: false,
    targetSetupEntityId: '01p_TARGET',
    targetRecordId: null,
    ...overrides,
  };
}

function systemRow(overrides: Partial<SystemPermissionDifference> = {}): SystemPermissionDifference {
  return {
    ...BASE,
    id: 'system:PermissionsApiEnabled',
    category: 'system',
    itemName: 'PermissionsApiEnabled',
    itemLabel: 'API Enabled',
    source: true,
    target: false,
    targetProfileId: null,
    ...overrides,
  };
}

describe('buildPermissionApplyPlan', () => {
  it('creates a record with every flag when the target has none and only updates what differs otherwise', () => {
    const plan = buildPermissionApplyPlan([
      objectRow(),
      objectRow({
        id: 'object:Lead',
        itemName: 'Lead',
        targetRecordId: '110_LEAD',
        target: { ...EMPTY_OBJECT_ACCESS, read: true, viewAll: true },
      }),
      fieldRow(),
      fieldRow({ id: 'field:Account.Type', itemName: 'Account.Type', targetRecordId: '01k_TYPE' }),
    ]);

    expect(plan.objectPermissions).toEqual([
      {
        rowId: 'object:Account',
        operation: 'create',
        record: {
          attributes: { type: 'ObjectPermissions' },
          ParentId: '0PS_TARGET',
          SobjectType: 'Account',
          PermissionsRead: true,
          PermissionsCreate: false,
          PermissionsEdit: true,
          PermissionsDelete: false,
          PermissionsViewAllRecords: false,
          PermissionsModifyAllRecords: false,
          PermissionsViewAllFields: false,
        },
      },
      {
        rowId: 'object:Lead',
        operation: 'update',
        record: {
          attributes: { type: 'ObjectPermissions' },
          Id: '110_LEAD',
          PermissionsEdit: true,
          PermissionsViewAllRecords: false,
        },
      },
    ]);
    expect(plan.fieldPermissions).toEqual([
      {
        rowId: 'field:Account.Rating',
        operation: 'create',
        record: {
          attributes: { type: 'FieldPermissions' },
          ParentId: '0PS_TARGET',
          SobjectType: 'Account',
          Field: 'Account.Rating',
          PermissionsRead: true,
          PermissionsEdit: false,
        },
      },
      {
        rowId: 'field:Account.Type',
        operation: 'update',
        record: { attributes: { type: 'FieldPermissions' }, Id: '01k_TYPE', PermissionsRead: true },
      },
    ]);
  });

  it('creates, updates or deletes tab settings to match the source', () => {
    const plan = buildPermissionApplyPlan([
      tabRow(),
      tabRow({ id: 'tab:update', targetRecordId: '01P_UPDATE', source: 'DefaultOff', target: 'DefaultOn' }),
      tabRow({ id: 'tab:delete', targetRecordId: '01P_DELETE', source: null, target: 'DefaultOn' }),
    ]);

    expect(plan.tabSettings).toEqual([
      {
        rowId: 'tab:standard-Account',
        operation: 'create',
        record: {
          attributes: { type: 'PermissionSetTabSetting' },
          ParentId: '0PS_TARGET',
          Name: 'standard-Account',
          Visibility: 'DefaultOn',
        },
      },
      {
        rowId: 'tab:update',
        operation: 'update',
        record: { attributes: { type: 'PermissionSetTabSetting' }, Id: '01P_UPDATE', Visibility: 'DefaultOff' },
      },
      { rowId: 'tab:delete', operation: 'delete', id: '01P_DELETE' },
    ]);
  });

  it('creates setup entity access to grant it and deletes it to revoke it', () => {
    const plan = buildPermissionApplyPlan([
      setupRow(),
      setupRow({ id: 'setup:Old', source: false, target: true, targetRecordId: '0J0_OLD' }),
    ]);

    expect(plan.setupEntityAccess).toEqual([
      {
        rowId: 'setup:MyClass',
        operation: 'create',
        record: { attributes: { type: 'SetupEntityAccess' }, ParentId: '0PS_TARGET', SetupEntityId: '01p_TARGET' },
      },
      { rowId: 'setup:Old', operation: 'delete', id: '0J0_OLD' },
    ]);
  });

  it('uses the profile field name for permissions that are named differently there', () => {
    const { systemPermissions } = buildPermissionApplyPlan([
      systemRow({ itemName: 'PermissionsInstallPackaging', targetProfileId: '00e_PROFILE' }),
    ]);

    expect(systemPermissions[0].permissions[0].field).toBe('PermissionsInstallMultiforce');
  });

  it('groups system permissions into one update per profile or permission set', () => {
    const plan = buildPermissionApplyPlan([
      systemRow(),
      systemRow({ id: 'system:PermissionsViewSetup', itemName: 'PermissionsViewSetup', source: false, target: true }),
      systemRow({ id: 'system:profile', targetParentId: '0PS_PROFILE', targetProfileId: '00e_PROFILE' }),
    ]);

    expect(plan.systemPermissions).toEqual([
      {
        sobject: 'PermissionSet',
        recordId: '0PS_TARGET',
        permissions: [
          { rowId: 'system:PermissionsApiEnabled', field: 'PermissionsApiEnabled', enabled: true },
          { rowId: 'system:PermissionsViewSetup', field: 'PermissionsViewSetup', enabled: false },
        ],
      },
      {
        sobject: 'Profile',
        recordId: '00e_PROFILE',
        permissions: [{ rowId: 'system:profile', field: 'PermissionsApiEnabled', enabled: true }],
      },
    ]);
  });

  it('leaves out rows that cannot be applied', () => {
    const plan = buildPermissionApplyPlan([
      objectRow({ blockedReason: 'The object does not exist in the target org' }),
      systemRow({ blockedReason: 'Managed' }),
    ]);

    expect(plan).toEqual({ objectPermissions: [], fieldPermissions: [], tabSettings: [], setupEntityAccess: [], systemPermissions: [] });
  });
});

describe('applyPermissionDifferences', () => {
  /** The first read, before anything is written: the target is still what it was when it was compared */
  function getCompared(rows: PermissionDifference[]): Map<string, TargetPermissionValue> {
    return new Map(rows.map((row) => [row.id, { recordId: 'targetRecordId' in row ? row.targetRecordId : null, value: row.target }]));
  }

  function getRequested(rows: PermissionDifference[]): Map<string, TargetPermissionValue> {
    return new Map(rows.map((row) => [row.id, { recordId: 'new', value: row.source }]));
  }

  function getFailure(message: string, statusCode: string) {
    return { success: false, errors: [{ fields: [], message, statusCode }] };
  }

  beforeEach(() => {
    sobjectOperationMock.mockReset();
    updatePermissionSetRecordsMock.mockReset();
    updatePermissionSetRecordsMock.mockResolvedValue(undefined);
    assertPermissionSetsUnchangedMock.mockReset();
    assertPermissionSetsUnchangedMock.mockResolvedValue(undefined);
    invalidateDescribeCacheMock.mockReset();
    findChangedSetupEntityRowIdsMock.mockReset();
    findChangedSetupEntityRowIdsMock.mockResolvedValue(new Set());
    readTargetPermissionValuesMock.mockReset();
  });

  /** Everything is as compared before writing, and `rejectedRowIds` still are afterwards */
  function mockTarget(rows: PermissionDifference[], rejectedRowIds: string[] = []) {
    const afterwards = getRequested(rows);
    getCompared(rows.filter(({ id }) => rejectedRowIds.includes(id))).forEach((value, id) => afterwards.set(id, value));
    readTargetPermissionValuesMock.mockResolvedValueOnce(getCompared(rows)).mockResolvedValueOnce(afterwards);
  }

  it('applies object permissions first and system permissions last', async () => {
    const rows: PermissionDifference[] = [systemRow(), setupRow(), tabRow(), fieldRow(), objectRow()];
    mockTarget(rows);
    sobjectOperationMock.mockResolvedValue([{ success: true, id: '1' }]);

    const { results, verification } = await applyPermissionDifferences(targetOrg, rows);

    expect(sobjectOperationMock.mock.calls.map(([, sobject, operation]) => `${operation} ${sobject}`)).toEqual([
      'create ObjectPermissions',
      'create FieldPermissions',
      'create PermissionSetTabSetting',
      'create SetupEntityAccess',
      'update PermissionSet',
    ]);
    expect(Array.from(results.values()).every(({ outcome }) => outcome === 'applied')).toBe(true);
    expect(verification).toBe('verified');
    expect(invalidateDescribeCacheMock).toHaveBeenCalledWith(targetOrg);
  });

  it('does not overwrite access that changed since the comparison', async () => {
    const row = objectRow();
    readTargetPermissionValuesMock.mockResolvedValueOnce(
      new Map([[row.id, { recordId: '110', value: { ...EMPTY_OBJECT_ACCESS, read: true, delete: true } }]]),
    );

    const { results } = await applyPermissionDifferences(targetOrg, [row]);

    expect(sobjectOperationMock).not.toHaveBeenCalled();
    expect(results.get(row.id)).toMatchObject({ outcome: 'conflict', observedDisplay: 'Read, Delete' });
  });

  it('sends nothing for access the target already has', async () => {
    const row = objectRow();
    readTargetPermissionValuesMock.mockResolvedValueOnce(getRequested([row]));

    const { results, verification } = await applyPermissionDifferences(targetOrg, [row]);

    expect(sobjectOperationMock).not.toHaveBeenCalled();
    expect(results.get(row.id)?.outcome).toBe('unchanged');
    expect(verification).toBe('notNeeded');
  });

  it('does not grant access to a class that is no longer the one that was compared', async () => {
    const row = setupRow();
    findChangedSetupEntityRowIdsMock.mockResolvedValue(new Set([row.id]));
    readTargetPermissionValuesMock.mockResolvedValueOnce(getCompared([row]));

    const { results } = await applyPermissionDifferences(targetOrg, [row]);

    expect(sobjectOperationMock).not.toHaveBeenCalled();
    expect(results.get(row.id)?.outcome).toBe('conflict');
  });

  it('writes to the record the target has now, not the one it had when compared', async () => {
    const row = tabRow({ targetRecordId: '01P_OLD', target: 'DefaultOff' });
    readTargetPermissionValuesMock
      .mockResolvedValueOnce(new Map([[row.id, { recordId: '01P_NEW', value: 'DefaultOff' }]]))
      .mockResolvedValueOnce(getRequested([row]));
    sobjectOperationMock.mockResolvedValue([{ success: true, id: '01P_NEW' }]);

    await applyPermissionDifferences(targetOrg, [row]);

    expect(sobjectOperationMock.mock.calls[0][3].records?.[0]).toMatchObject({ Id: '01P_NEW' });
  });

  it('changes nothing when a profile or permission set is no longer what was compared', async () => {
    assertPermissionSetsUnchangedMock.mockRejectedValue(new Error('Renamed'));

    await expect(applyPermissionDifferences(targetOrg, [objectRow()])).rejects.toBeInstanceOf(PermissionApplyNotStartedError);
    expect(sobjectOperationMock).not.toHaveBeenCalled();
  });

  it('reports the Salesforce error for each row that is rejected', async () => {
    const row = fieldRow();
    mockTarget([row], [row.id]);
    sobjectOperationMock.mockResolvedValue([getFailure('Field is not valid', 'INVALID_FIELD')]);

    const { results } = await applyPermissionDifferences(targetOrg, [row]);

    expect(results.get(row.id)).toEqual({ rowId: row.id, outcome: 'failed', message: 'Field is not valid', observedDisplay: 'No Access' });
  });

  it('goes by what the target has when Salesforce accepted a change it did not make', async () => {
    const row = fieldRow();
    mockTarget([row], [row.id]);
    sobjectOperationMock.mockResolvedValue([{ success: true, id: '1' }]);

    const { results } = await applyPermissionDifferences(targetOrg, [row]);

    expect(results.get(row.id)?.outcome).toBe('failed');
  });

  it.each(['DUPLICATE_VALUE', 'ENTITY_IS_DELETED'])('counts %s as applied when the target has the requested access', async (statusCode) => {
    const row = fieldRow({ id: 'field:Event.Description', sobject: 'Event', itemName: 'Event.Description' });
    mockTarget([row]);
    sobjectOperationMock.mockResolvedValue([getFailure('rejected', statusCode)]);

    const { results } = await applyPermissionDifferences(targetOrg, [row]);

    expect(results.get(row.id)?.outcome).toBe('applied');
  });

  it('finds out whether a request that never got a response was made', async () => {
    const rows = [objectRow(), fieldRow()];
    mockTarget(rows, ['field:Account.Rating']);
    sobjectOperationMock.mockRejectedValue(new Error('Network down'));

    const { results } = await applyPermissionDifferences(targetOrg, rows);

    expect(results.get('object:Account')?.outcome).toBe('applied');
    expect(results.get('field:Account.Rating')).toMatchObject({ outcome: 'failed', message: 'Network down' });
  });

  it('leaves the outcome unknown when there was no response and the target cannot be read either', async () => {
    const rows = [objectRow(), fieldRow()];
    readTargetPermissionValuesMock.mockResolvedValueOnce(getCompared(rows)).mockRejectedValueOnce(new Error('Network down'));
    sobjectOperationMock.mockRejectedValueOnce(new Error('Network down')).mockResolvedValueOnce([{ success: true, id: '1' }]);

    const { results, verification } = await applyPermissionDifferences(targetOrg, rows);

    expect(verification).toBe('failed');
    expect(results.get('object:Account')?.outcome).toBe('unknown');
    expect(results.get('field:Account.Rating')?.outcome).toBe('applied');
  });

  it('retries object permissions that were rejected while another one was applied', async () => {
    const rows = [
      objectRow({ id: 'object:Detail__c', itemName: 'Detail__c' }),
      objectRow({ id: 'object:Master__c', itemName: 'Master__c' }),
    ];
    mockTarget(rows);
    sobjectOperationMock
      .mockResolvedValueOnce([getFailure('Requires read on parent', 'FIELD_INTEGRITY_EXCEPTION'), { success: true, id: '2' }])
      .mockResolvedValueOnce([{ success: true, id: '1' }]);

    await applyPermissionDifferences(targetOrg, rows);

    expect(sobjectOperationMock).toHaveBeenCalledTimes(2);
    expect(sobjectOperationMock.mock.calls[1][3].records).toHaveLength(1);
  });

  it('retries rejected field permissions after system permissions were changed', async () => {
    const rows = [
      fieldRow({ targetRecordId: '01k', source: { read: false, edit: false }, target: { read: true, edit: false } }),
      systemRow({ id: 'system:PermissionsViewAllData', itemName: 'PermissionsViewAllData', source: false, target: true }),
    ];
    mockTarget(rows);
    sobjectOperationMock
      .mockResolvedValueOnce([getFailure('Read permission is required', 'FIELD_INTEGRITY_EXCEPTION')])
      .mockResolvedValueOnce([{ success: true, id: '0PS_TARGET' }])
      .mockResolvedValueOnce([{ success: true, id: '01k' }]);

    await applyPermissionDifferences(targetOrg, rows);

    expect(sobjectOperationMock.mock.calls.map(([, sobject]) => sobject)).toEqual([
      'FieldPermissions',
      'PermissionSet',
      'FieldPermissions',
    ]);
  });

  it('does not send a change again when it is not known whether the first request was made', async () => {
    const rows = [fieldRow(), systemRow()];
    mockTarget(rows);
    sobjectOperationMock.mockRejectedValueOnce(new Error('Network down')).mockResolvedValueOnce([{ success: true, id: '0PS_TARGET' }]);

    const { results } = await applyPermissionDifferences(targetOrg, rows);

    expect(sobjectOperationMock.mock.calls.map(([, sobject]) => sobject)).toEqual(['FieldPermissions', 'PermissionSet']);
    expect(results.get('field:Account.Rating')?.outcome).toBe('applied');
  });

  it('isolates a rejected system permission so the others still apply', async () => {
    const rows = [
      systemRow(),
      systemRow({ id: 'system:PermissionsModifyAllData', itemName: 'PermissionsModifyAllData' }),
      systemRow({ id: 'system:PermissionsViewSetup', itemName: 'PermissionsViewSetup' }),
    ];
    // Without a second read, what is asserted is how the responses were interpreted
    readTargetPermissionValuesMock.mockResolvedValueOnce(getCompared(rows)).mockRejectedValueOnce(new Error('Unable to verify'));
    sobjectOperationMock.mockImplementation(async (_org, _sobject, _operation, body) => {
      const record = body.records?.[0] || {};
      return 'PermissionsModifyAllData' in record
        ? [getFailure('Not allowed for this license', 'FIELD_INTEGRITY_EXCEPTION')]
        : [{ success: true, id: record.Id }];
    });

    const { results } = await applyPermissionDifferences(targetOrg, rows);

    expect(rows.map(({ id }) => results.get(id)?.outcome)).toEqual(['applied', 'failed', 'applied']);
    expect(results.get('system:PermissionsModifyAllData')?.message).toBe('Not allowed for this license');
  });

  it.each([
    ['the request itself fails', () => Promise.reject(new Error('Session expired'))],
    ['the permission set itself cannot be changed', () => Promise.resolve([getFailure('No access', 'INSUFFICIENT_ACCESS_OR_READONLY')])],
  ])('does not split system permissions apart when %s', async (_description, respond) => {
    const rows = [systemRow(), systemRow({ id: 'system:PermissionsViewSetup', itemName: 'PermissionsViewSetup' })];
    mockTarget(
      rows,
      rows.map(({ id }) => id),
    );
    sobjectOperationMock.mockImplementation(respond as never);

    const { results } = await applyPermissionDifferences(targetOrg, rows);

    expect(sobjectOperationMock).toHaveBeenCalledTimes(1);
    expect(Array.from(results.values()).map(({ outcome }) => outcome)).toEqual(['failed', 'failed']);
  });

  it('stops between requests and reports what was not sent as skipped', async () => {
    const rows = [objectRow(), fieldRow()];
    mockTarget(rows);
    let stopRequested = false;
    sobjectOperationMock.mockImplementation(async () => {
      stopRequested = true;
      return [{ success: true, id: '1' }];
    });

    const { results } = await applyPermissionDifferences(targetOrg, rows, { shouldStop: () => stopRequested });

    expect(sobjectOperationMock).toHaveBeenCalledTimes(1);
    expect(results.get('object:Account')?.outcome).toBe('applied');
    expect(results.get('field:Account.Rating')?.outcome).toBe('skipped');
  });

  it('flags changed profiles and permission sets for SFDX change tracking', async () => {
    const rows = [
      objectRow({ parentType: 'Profile', targetParentId: '0PS_PROF', targetProfileId: '00e_PROF' }),
      fieldRow({ parentType: 'PermissionSet', targetParentId: '0PS_TARGET' }),
    ];
    mockTarget(rows);
    sobjectOperationMock.mockResolvedValue([{ success: true, id: '1' }]);

    await applyPermissionDifferences(targetOrg, rows);

    expect(updatePermissionSetRecordsMock).toHaveBeenCalledWith(targetOrg, {
      profileIds: ['00e_PROF'],
      permissionSetIds: ['0PS_TARGET'],
    });
  });
});
