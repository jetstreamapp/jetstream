import { sobjectOperation, updatePermissionSetRecords } from '@jetstream/shared/data';
import type { SalesforceOrgUi } from '@jetstream/types';
import { applyPermissionDifferences, buildPermissionApplyPlan } from '../apply-permission-differences';
import { EMPTY_OBJECT_ACCESS } from '../compute-permission-differences';
import type {
  FieldPermissionDifference,
  ObjectPermissionDifference,
  PermissionDifference,
  SystemPermissionDifference,
  TabVisibilityDifference,
} from '../permission-comparison-types';

vi.mock('@jetstream/shared/data', () => ({ sobjectOperation: vi.fn(), updatePermissionSetRecords: vi.fn() }));

const sobjectOperationMock = vi.mocked(sobjectOperation);
const updatePermissionSetRecordsMock = vi.mocked(updatePermissionSetRecords);
const targetOrg = { uniqueId: 'target', label: 'Target' } as SalesforceOrgUi;

const BASE = {
  matchKey: 'PermissionSet::sales_ops',
  parentLabel: 'Sales Ops',
  parentType: 'PermissionSet' as const,
  targetParentId: '0PS_TARGET',
  sourceDisplay: '',
  targetDisplay: '',
  changeDisplay: '',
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
  it('creates a record when the target has none and updates the existing one otherwise', () => {
    const plan = buildPermissionApplyPlan([
      objectRow(),
      objectRow({ id: 'object:Lead', itemName: 'Lead', targetRecordId: '110_LEAD', source: EMPTY_OBJECT_ACCESS }),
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
          PermissionsRead: false,
          PermissionsCreate: false,
          PermissionsEdit: false,
          PermissionsDelete: false,
          PermissionsViewAllRecords: false,
          PermissionsModifyAllRecords: false,
          PermissionsViewAllFields: false,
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
        record: { attributes: { type: 'FieldPermissions' }, Id: '01k_TYPE', PermissionsRead: true, PermissionsEdit: false },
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

    expect(plan).toEqual({ objectPermissions: [], fieldPermissions: [], tabSettings: [], systemPermissions: [] });
  });
});

describe('applyPermissionDifferences', () => {
  beforeEach(() => {
    sobjectOperationMock.mockReset();
    updatePermissionSetRecordsMock.mockReset();
    updatePermissionSetRecordsMock.mockResolvedValue(undefined);
  });

  it('applies object permissions before field permissions and system permissions last', async () => {
    sobjectOperationMock.mockResolvedValue([{ success: true, id: '1' }]);
    const rows: PermissionDifference[] = [systemRow(), fieldRow(), objectRow()];

    const results = await applyPermissionDifferences(targetOrg, rows);

    expect(sobjectOperationMock.mock.calls.map(([, sobject, operation]) => `${operation} ${sobject}`)).toEqual([
      'create ObjectPermissions',
      'create FieldPermissions',
      'update PermissionSet',
    ]);
    expect(Array.from(results.values()).every(({ success }) => success)).toBe(true);
  });

  it('reports the Salesforce error for each row that fails', async () => {
    sobjectOperationMock.mockResolvedValue([
      { success: false, errors: [{ fields: [], message: 'Field is not valid', statusCode: 'INVALID_FIELD' }] },
    ]);

    const results = await applyPermissionDifferences(targetOrg, [fieldRow()]);

    expect(results.get('field:Account.Rating')).toEqual({ rowId: 'field:Account.Rating', success: false, error: 'Field is not valid' });
  });

  it('treats a duplicate activity field permission as applied, because Task and Event share their fields', async () => {
    sobjectOperationMock.mockResolvedValue([
      { success: false, errors: [{ fields: [], message: 'duplicate', statusCode: 'DUPLICATE_VALUE' }] },
    ]);

    const results = await applyPermissionDifferences(targetOrg, [
      fieldRow({ id: 'field:Event.Description', sobject: 'Event', itemName: 'Event.Description' }),
    ]);

    expect(results.get('field:Event.Description')).toEqual({ rowId: 'field:Event.Description', success: true });
  });

  it('reports a duplicate on any other record as a failure', async () => {
    sobjectOperationMock.mockResolvedValue([
      { success: false, errors: [{ fields: [], message: 'duplicate', statusCode: 'DUPLICATE_VALUE' }] },
    ]);

    const results = await applyPermissionDifferences(targetOrg, [fieldRow(), objectRow()]);

    expect(results.get('field:Account.Rating')?.success).toBe(false);
    expect(results.get('object:Account')?.success).toBe(false);
  });

  it('does not split system permissions apart when the request itself fails', async () => {
    sobjectOperationMock.mockRejectedValue(new Error('Session expired'));

    const results = await applyPermissionDifferences(targetOrg, [
      systemRow(),
      systemRow({ id: 'system:PermissionsViewSetup', itemName: 'PermissionsViewSetup' }),
    ]);

    expect(sobjectOperationMock).toHaveBeenCalledTimes(1);
    expect(Array.from(results.values()).map(({ error }) => error)).toEqual(['Session expired', 'Session expired']);
  });

  it('retries object permissions that failed while another one succeeded', async () => {
    const failure = {
      success: false,
      errors: [{ fields: [], message: 'Requires read on parent', statusCode: 'FIELD_INTEGRITY_EXCEPTION' }],
    };
    sobjectOperationMock.mockResolvedValueOnce([failure, { success: true, id: '2' }]).mockResolvedValueOnce([{ success: true, id: '1' }]);

    const results = await applyPermissionDifferences(targetOrg, [
      objectRow({ id: 'object:Detail__c', itemName: 'Detail__c' }),
      objectRow({ id: 'object:Master__c', itemName: 'Master__c' }),
    ]);

    expect(sobjectOperationMock).toHaveBeenCalledTimes(2);
    expect(results.get('object:Detail__c')?.success).toBe(true);
    expect(results.get('object:Master__c')?.success).toBe(true);
  });

  it('isolates a rejected system permission so the others still apply', async () => {
    sobjectOperationMock.mockImplementation(async (_org, _sobject, _operation, body) => {
      const record = body.records?.[0] || {};
      return 'PermissionsModifyAllData' in record
        ? [{ success: false, errors: [{ fields: [], message: 'Not allowed for this license', statusCode: 'FIELD_INTEGRITY_EXCEPTION' }] }]
        : [{ success: true, id: record.Id }];
    });

    const results = await applyPermissionDifferences(targetOrg, [
      systemRow(),
      systemRow({ id: 'system:PermissionsModifyAllData', itemName: 'PermissionsModifyAllData' }),
      systemRow({ id: 'system:PermissionsViewSetup', itemName: 'PermissionsViewSetup' }),
    ]);

    expect(results.get('system:PermissionsApiEnabled')?.success).toBe(true);
    expect(results.get('system:PermissionsViewSetup')?.success).toBe(true);
    expect(results.get('system:PermissionsModifyAllData')).toEqual({
      rowId: 'system:PermissionsModifyAllData',
      success: false,
      error: 'Not allowed for this license',
    });
  });

  it('fails every row of a request that throws without losing the other requests', async () => {
    sobjectOperationMock.mockRejectedValueOnce(new Error('Network down')).mockResolvedValueOnce([{ success: true, id: '1' }]);

    const results = await applyPermissionDifferences(targetOrg, [objectRow(), fieldRow()]);

    expect(results.get('object:Account')).toEqual({ rowId: 'object:Account', success: false, error: 'Network down' });
    expect(results.get('field:Account.Rating')?.success).toBe(true);
  });

  it('treats ENTITY_IS_DELETED as applied when revoking field access (e.g. cascade-deleted after object revoke)', async () => {
    sobjectOperationMock.mockResolvedValue([
      { success: false, errors: [{ fields: [], message: 'entity is deleted', statusCode: 'ENTITY_IS_DELETED' }] },
    ]);

    const results = await applyPermissionDifferences(targetOrg, [
      fieldRow({
        id: 'field:Account.Rating',
        targetRecordId: '01k_RATING',
        source: { read: false, edit: false },
        target: { read: true, edit: false },
      }),
    ]);

    expect(results.get('field:Account.Rating')).toEqual({ rowId: 'field:Account.Rating', success: true });
  });

  it('still reports ENTITY_IS_DELETED as a failure when granting field access', async () => {
    sobjectOperationMock.mockResolvedValue([
      { success: false, errors: [{ fields: [], message: 'entity is deleted', statusCode: 'ENTITY_IS_DELETED' }] },
    ]);

    const results = await applyPermissionDifferences(targetOrg, [
      fieldRow({
        id: 'field:Account.Rating',
        targetRecordId: '01k_RATING',
        source: { read: true, edit: true },
        target: { read: true, edit: false },
      }),
    ]);

    expect(results.get('field:Account.Rating')?.success).toBe(false);
  });

  it('retries failed field permissions after system permissions are updated', async () => {
    sobjectOperationMock
      .mockResolvedValueOnce([
        { success: false, errors: [{ fields: [], message: 'Read permission is required', statusCode: 'FIELD_INTEGRITY_EXCEPTION' }] },
      ])
      .mockResolvedValueOnce([{ success: true, id: '0PS_TARGET' }])
      .mockResolvedValueOnce([{ success: true, id: '01k_RATING' }]);

    const results = await applyPermissionDifferences(targetOrg, [
      fieldRow({
        id: 'field:Account.Rating',
        targetRecordId: '01k_RATING',
        source: { read: false, edit: false },
        target: { read: true, edit: false },
      }),
      systemRow({ id: 'system:PermissionsViewAllData', itemName: 'PermissionsViewAllData', source: false, target: true }),
    ]);

    expect(results.get('field:Account.Rating')?.success).toBe(true);
    expect(results.get('system:PermissionsViewAllData')?.success).toBe(true);
  });

  it('flags modified profiles and permission sets for SFDX change tracking after object/field/tab changes', async () => {
    sobjectOperationMock.mockResolvedValue([{ success: true, id: '1' }]);

    await applyPermissionDifferences(targetOrg, [
      objectRow({ id: 'object:ProfileAccount', parentType: 'Profile', targetParentId: '0PS_PROF', targetProfileId: '00e_PROF' }),
      fieldRow({ id: 'field:PermSetRating', parentType: 'PermissionSet', targetParentId: '0PS_TARGET' }),
    ]);

    expect(updatePermissionSetRecordsMock).toHaveBeenCalledWith(targetOrg, {
      profileIds: ['00e_PROF'],
      permissionSetIds: ['0PS_TARGET'],
    });
  });
});
