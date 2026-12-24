import { HIGH_RISK_SYSTEM_PERMISSIONS } from '@jetstream/shared/constants';
import type { SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runPermissionExport } from '../run-permission-export';

const { mockedQuery, mockedQueryMore, mockedDescribeSObject } = vi.hoisted(() => ({
  mockedQuery: vi.fn(),
  mockedQueryMore: vi.fn(),
  mockedDescribeSObject: vi.fn(),
}));

vi.mock('@jetstream/shared/data', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jetstream/shared/data')>();
  async function queryWithRecordBudget(
    org: unknown,
    soql: string,
    isTooling: boolean,
    budget: { remaining: number },
    onPage: (records: Record<string, unknown>[]) => void,
  ): Promise<{ truncated: boolean }> {
    let response = await mockedQuery(org, soql, isTooling);
    while (true) {
      const records = response.queryResults.records as Record<string, unknown>[];
      if (budget.remaining <= 0) {
        return { truncated: true };
      }
      if (records.length > budget.remaining) {
        onPage(records.slice(0, budget.remaining));
        budget.remaining = 0;
        return { truncated: true };
      }
      onPage(records);
      budget.remaining -= records.length;
      if (response.queryResults.done) {
        break;
      }
      const nextUrl = response.queryResults.nextRecordsUrl;
      if (!nextUrl) {
        break;
      }
      response = await mockedQueryMore(org, nextUrl, isTooling);
    }
    return { truncated: false };
  }
  return {
    ...actual,
    query: mockedQuery,
    queryMore: mockedQueryMore,
    describeSObject: mockedDescribeSObject,
    describeGlobal: async () => ({ data: { sobjects: [{ name: 'Account' }] } }),
    queryWithRecordBudget,
  };
});

/** Builds a PermissionSet describe response containing the provided `Permissions*` columns. */
function permissionSetDescribe(permissionFieldNames: string[]) {
  return {
    data: {
      name: 'PermissionSet',
      fields: ['Id', 'Name', 'Label', ...permissionFieldNames].map((name) => ({ name })),
    },
  } as any;
}

function done<T>(records: T[]) {
  return {
    queryResults: {
      records,
      done: true,
      totalSize: records.length,
    },
  } as any;
}

const PROFILE_PERM_SET_ID = '0PS000000000001';
const PERM_SET_ID = '0PS000000000002';
const GROUP_ID = '0PG000000000001';

const ORG = { uniqueId: 'org-1' } as unknown as SalesforceOrgUi;

describe('runPermissionExport', () => {
  beforeEach(() => {
    mockedQuery.mockReset();
    mockedQueryMore.mockReset();
    mockedDescribeSObject.mockReset();
    mockedDescribeSObject.mockResolvedValue(permissionSetDescribe(HIGH_RISK_SYSTEM_PERMISSIONS.map(({ field }) => field)));
  });

  it('returns an empty merged result when no valid parent ids are provided', async () => {
    const result = await runPermissionExport(ORG, [], []);
    expect(mockedQuery).not.toHaveBeenCalled();
    expect(result.truncated).toBe(false);
    expect(result.full.counts).toEqual({
      permissionSets: 0,
      permissionSetAssignments: 0,
      permissionSetGroups: 0,
      permissionSetGroupComponents: 0,
      mutingPermissionSets: 0,
      objectPermissions: 0,
      fieldPermissions: 0,
      permissionSetTabSettings: 0,
    });
    expect(result.full.findings).toEqual([]);
    expect(result.full.summary).toContain('Exported 0 permission sets');
  });

  it('aggregates query results and builds the merged PermissionExportFullResult shape', async () => {
    const permissionSetRows = [
      { Id: PROFILE_PERM_SET_ID, Name: 'Admin Profile', IsOwnedByProfile: true },
      { Id: PERM_SET_ID, Name: 'CustomPermSet', IsOwnedByProfile: false },
    ];
    const objectPermissionRows = [
      {
        Id: '01p000000000001',
        ParentId: PERM_SET_ID,
        SobjectType: 'Account',
        PermissionsRead: true,
        PermissionsCreate: true,
        PermissionsEdit: true,
        PermissionsDelete: false,
        PermissionsViewAllRecords: false,
        PermissionsModifyAllRecords: false,
        PermissionsViewAllFields: false,
      },
    ];
    const fieldPermissionRows = [
      {
        Id: '01k000000000001',
        ParentId: PERM_SET_ID,
        SobjectType: 'Account',
        Field: 'Account.Name',
        PermissionsRead: true,
        PermissionsEdit: true,
      },
    ];
    const tabSettingRows = [{ Id: '0t0000000000001', ParentId: PERM_SET_ID, Name: 'Account', Visibility: 'DefaultOn' }];
    const assignmentRows = [{ Id: '0Pa000000000001', PermissionSetId: PERM_SET_ID, AssigneeId: '005000000000001' }];
    const componentRows = [{ Id: '0PC000000000001', PermissionSetGroupId: GROUP_ID, PermissionSetId: PERM_SET_ID }];
    const groupRows = [{ Id: GROUP_ID, DeveloperName: 'GroupA', MasterLabel: 'Group A' }];
    const mutingRows: Record<string, unknown>[] = [];

    // The order of queries matches the algorithm: permission sets, then (per parent chunk) object,
    // field, tabs, assignments, components, then (per group chunk) group, group assignments + component-by-group muting
    // discovery. No muting members here, so no MutingPermissionSet query is issued.
    mockedQuery
      .mockResolvedValueOnce(done(permissionSetRows))
      .mockResolvedValueOnce(done(objectPermissionRows))
      .mockResolvedValueOnce(done(fieldPermissionRows))
      .mockResolvedValueOnce(done(tabSettingRows))
      .mockResolvedValueOnce(done(assignmentRows))
      .mockResolvedValueOnce(done(componentRows))
      .mockResolvedValueOnce(done(groupRows))
      .mockResolvedValueOnce(done([])) // group assignments
      .mockResolvedValueOnce(done(componentRows));

    const onProgress = vi.fn();

    const result = await runPermissionExport(ORG, [PROFILE_PERM_SET_ID], [PERM_SET_ID], { onProgress });

    expect(result.truncated).toBe(false);
    expect(result.full.counts).toEqual({
      permissionSets: 2,
      permissionSetAssignments: 1,
      permissionSetGroups: 1,
      permissionSetGroupComponents: 1,
      mutingPermissionSets: 0,
      objectPermissions: 1,
      fieldPermissions: 1,
      permissionSetTabSettings: 1,
    });

    expect(result.full.permissionSets).toEqual(permissionSetRows);
    expect(result.full.objectPermissions).toEqual(objectPermissionRows);
    expect(result.full.fieldPermissions).toEqual(fieldPermissionRows);
    expect(result.full.permissionSetTabSettings).toEqual(tabSettingRows);
    expect(result.full.permissionSetAssignments).toEqual(assignmentRows);
    expect(result.full.permissionSetGroupComponents).toEqual(componentRows);
    expect(result.full.permissionSetGroups).toEqual(groupRows);
    expect(result.full.mutingPermissionSets).toEqual(mutingRows);

    expect(result.full.phase).toBe('permission_export_v1');
    expect(result.full.summary).toBe(
      'Exported 2 permission sets, 1 assignments, 1 permission set groups (1 components, 0 muting permission sets), 1 object permission rows, 1 field permission rows, 1 tab settings (truncated=false). 0 issue(s).',
    );

    expect(result.full.requestPayload).toEqual({
      profileIds: [PROFILE_PERM_SET_ID],
      permissionSetIds: [PERM_SET_ID],
    });

    expect(onProgress).toHaveBeenCalled();
    const lastProgressCall = onProgress.mock.calls.at(-1)?.[0];
    expect(lastProgressCall?.label).toBe('Complete');
    expect(lastProgressCall?.percent).toBe(100);

    // No group member had the muting key prefix, so the MutingPermissionSet query is skipped entirely.
    expect(mockedQuery).toHaveBeenCalledTimes(9);
    expect(mockedQuery.mock.calls.some(([, soql]) => (soql as string).includes('FROM MutingPermissionSet'))).toBe(false);
  });

  it('discovers muting permission sets via group components and stamps the group id onto each row', async () => {
    const mutingPermissionSetId = '0QM000000000001';
    const permissionSetRows = [{ Id: PERM_SET_ID, Name: 'CustomPermSet', IsOwnedByProfile: false }];
    const memberComponentRows = [{ Id: '0PC000000000001', PermissionSetGroupId: GROUP_ID, PermissionSetId: PERM_SET_ID }];
    const groupComponentRows = [
      ...memberComponentRows,
      { Id: '0PC000000000002', PermissionSetGroupId: GROUP_ID, PermissionSetId: mutingPermissionSetId },
    ];
    const mutingRows = [{ Id: mutingPermissionSetId, DeveloperName: 'Muting_A', MasterLabel: 'Muting A' }];

    mockedQuery
      .mockResolvedValueOnce(done(permissionSetRows))
      .mockResolvedValueOnce(done([])) // object permissions
      .mockResolvedValueOnce(done([])) // field permissions
      .mockResolvedValueOnce(done([])) // tab settings
      .mockResolvedValueOnce(done([])) // assignments
      .mockResolvedValueOnce(done(memberComponentRows))
      .mockResolvedValueOnce(done([{ Id: GROUP_ID, DeveloperName: 'GroupA', MasterLabel: 'Group A' }]))
      .mockResolvedValueOnce(done([])) // group assignments
      .mockResolvedValueOnce(done(groupComponentRows))
      .mockResolvedValueOnce(done(mutingRows));

    const result = await runPermissionExport(ORG, [], [PERM_SET_ID]);

    expect(result.truncated).toBe(false);
    expect(result.full.counts.mutingPermissionSets).toBe(1);
    expect(result.full.mutingPermissionSets).toEqual([
      { Id: mutingPermissionSetId, DeveloperName: 'Muting_A', MasterLabel: 'Muting A', PermissionSetGroupId: GROUP_ID },
    ]);
    // Only member components for the selected permission sets are retained in the export payload.
    expect(result.full.permissionSetGroupComponents).toEqual(memberComponentRows);

    const mutingSoql = mockedQuery.mock.calls.at(-1)?.[1] as string;
    expect(mutingSoql).toContain('FROM MutingPermissionSet');
    expect(mutingSoql).toContain(`Id IN ('${mutingPermissionSetId}')`);
    expect(mutingSoql).not.toContain('PermissionSetGroupId');
  });

  it('still discovers muting permission sets when the component budget is exhausted by the member pass', async () => {
    const mutingPermissionSetId = '0QM000000000001';
    // One more member component row than the 50k retained-row budget, so the member pass exhausts it.
    const memberComponentRows = Array.from({ length: 50_001 }, (_, i) => ({
      Id: `0PC${String(i).padStart(12, '0')}`,
      PermissionSetGroupId: GROUP_ID,
      PermissionSetId: PERM_SET_ID,
    }));
    const groupComponentRows = [
      { Id: '0PC000000000001', PermissionSetGroupId: GROUP_ID, PermissionSetId: PERM_SET_ID },
      { Id: '0PC000000000002', PermissionSetGroupId: GROUP_ID, PermissionSetId: mutingPermissionSetId },
    ];
    const mutingRows = [{ Id: mutingPermissionSetId, DeveloperName: 'Muting_A', MasterLabel: 'Muting A' }];

    mockedQuery
      .mockResolvedValueOnce(done([{ Id: PERM_SET_ID, Name: 'CustomPermSet', IsOwnedByProfile: false }]))
      .mockResolvedValueOnce(done([])) // object permissions
      .mockResolvedValueOnce(done([])) // field permissions
      .mockResolvedValueOnce(done([])) // tab settings
      .mockResolvedValueOnce(done([])) // assignments
      .mockResolvedValueOnce(done(memberComponentRows))
      .mockResolvedValueOnce(done([{ Id: GROUP_ID, DeveloperName: 'GroupA', MasterLabel: 'Group A' }]))
      .mockResolvedValueOnce(done([])) // group assignments
      .mockResolvedValueOnce(done(groupComponentRows))
      .mockResolvedValueOnce(done(mutingRows));

    const result = await runPermissionExport(ORG, [], [PERM_SET_ID]);

    // Component truncation is reported, but discovery runs on its own transient budget so the muting
    // permission set is still found and mutingPermissionSets is NOT marked truncated.
    expect(result.truncated).toBe(true);
    expect(result.full.summary).toContain('PermissionSetGroupComponent');
    expect(result.full.summary).not.toContain('MutingPermissionSet');
    expect(result.full.counts.permissionSetGroupComponents).toBe(50_000);
    expect(result.full.mutingPermissionSets).toEqual([
      { Id: mutingPermissionSetId, DeveloperName: 'Muting_A', MasterLabel: 'Muting A', PermissionSetGroupId: GROUP_ID },
    ]);
  });

  it('includes the users that are assigned to the groups of the selected permission sets', async () => {
    const directAssignment = { Id: '0Pa1', PermissionSetId: PERM_SET_ID, PermissionSetGroupId: null, AssigneeId: '005000000000001' };
    const groupAssignment = {
      Id: '0Pa2',
      PermissionSetId: '0PS000000000099',
      PermissionSetGroupId: GROUP_ID,
      AssigneeId: '005000000000002',
    };
    mockedQuery.mockImplementation(async (_org, soql: string) => {
      if (soql.includes('FROM PermissionSetAssignment')) {
        return done([soql.includes(`PermissionSetGroupId IN ('${GROUP_ID}')`) ? groupAssignment : directAssignment]);
      }
      if (soql.includes('FROM PermissionSetGroupComponent')) {
        return done([{ Id: '0PC000000000001', PermissionSetGroupId: GROUP_ID, PermissionSetId: PERM_SET_ID }]);
      }
      return done([]);
    });

    const result = await runPermissionExport(ORG, [], [PERM_SET_ID]);

    expect(result.full.permissionSetAssignments).toEqual([directAssignment, groupAssignment]);
  });

  it('queries every selected object when a large number are selected', async () => {
    const objectApiNames = Array.from({ length: 650 }, (_, i) => `Object_${i}__c`);
    mockedQuery.mockResolvedValue(done([]));

    await runPermissionExport(ORG, [], [PERM_SET_ID], { objectApiNames });

    const objectPermissionSoql = mockedQuery.mock.calls
      .map(([, soql]) => soql as string)
      .filter((soql) => soql.includes('FROM ObjectPermissions'));
    const queriedObjects = objectPermissionSoql.flatMap((soql) => soql.match(/Object_\d+__c/g) ?? []);
    expect(new Set(queriedObjects)).toEqual(new Set(objectApiNames));
  });

  it('throws when isCanceled returns true before queries run', async () => {
    await expect(runPermissionExport(ORG, [PROFILE_PERM_SET_ID], [], { isCanceled: () => true })).rejects.toThrow('Job canceled');
    expect(mockedQuery).not.toHaveBeenCalled();
  });

  it('omits system permission columns the org does not have from the PermissionSet SOQL', async () => {
    mockedDescribeSObject.mockResolvedValue(permissionSetDescribe(['PermissionsModifyAllData', 'PermissionsViewAllData']));
    mockedQuery.mockResolvedValue(done([]));

    await runPermissionExport(ORG, [], [PERM_SET_ID]);

    const permissionSetSoql = mockedQuery.mock.calls[0][1] as string;
    expect(permissionSetSoql).toContain('PermissionsModifyAllData');
    expect(permissionSetSoql).toContain('PermissionsViewAllData');
    expect(permissionSetSoql).not.toContain('PermissionsAuthorApex');
    expect(permissionSetSoql).not.toContain('PermissionsManageUsers');
  });

  it('selects the full system permission catalog when the PermissionSet describe fails', async () => {
    mockedDescribeSObject.mockRejectedValue(new Error('describe unavailable'));
    mockedQuery.mockResolvedValue(done([]));

    await runPermissionExport(ORG, [], [PERM_SET_ID]);

    const permissionSetSoql = mockedQuery.mock.calls[0][1] as string;
    for (const { field } of HIGH_RISK_SYSTEM_PERMISSIONS) {
      expect(permissionSetSoql).toContain(field);
    }
  });

  it('never emits a lower percent after totalSteps grows for group chunks', async () => {
    const permissionSetRows = [{ Id: PERM_SET_ID, Name: 'CustomPermSet', IsOwnedByProfile: false }];
    const componentRows = [{ Id: '0PC000000000001', PermissionSetGroupId: GROUP_ID, PermissionSetId: PERM_SET_ID }];
    mockedQuery
      .mockResolvedValueOnce(done(permissionSetRows))
      .mockResolvedValueOnce(done([])) // object permissions
      .mockResolvedValueOnce(done([])) // field permissions
      .mockResolvedValueOnce(done([])) // tab settings
      .mockResolvedValueOnce(done([])) // assignments
      .mockResolvedValueOnce(done(componentRows))
      .mockResolvedValueOnce(done([{ Id: GROUP_ID, DeveloperName: 'GroupA', MasterLabel: 'Group A' }]))
      .mockResolvedValueOnce(done([])) // group assignments
      .mockResolvedValueOnce(done([]));

    const onProgress = vi.fn();
    await runPermissionExport(ORG, [], [PERM_SET_ID], { onProgress });

    const percents = onProgress.mock.calls.map(([progress]) => progress.percent as number);
    for (let i = 1; i < percents.length; i++) {
      expect(percents[i]).toBeGreaterThanOrEqual(percents[i - 1]);
    }
    expect(percents.at(-1)).toBe(100);
  });
});
