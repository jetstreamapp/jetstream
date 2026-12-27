// @vitest-environment node
import { gzipEncode } from '@jetstream/shared/utils';
import { PERMISSION_EXPORT_COVERAGE_VERSION, type PermissionExportFullResult } from '@jetstream/types';
import { describe, expect, it } from 'vitest';
import { comparePermissionExportBlobs } from '../compare-permission-export-blobs';
import { comparePermissionExports } from '../compare-permission-exports';
import { getPermissionComparisonCsvRows } from '../permission-comparison-csv';

const PERMSET = '0PS000000000001';
const USER = '005000000000001';
const GROUP = '0PG000000000001';

function buildRun(overrides: Partial<PermissionExportFullResult> = {}, coverage: Partial<PermissionExportFullResult['coverage']> = {}) {
  return {
    requestPayload: { profileIds: [], permissionSetIds: [PERMSET] },
    phase: 'permission_export_v1',
    summary: '',
    truncated: false,
    counts: {} as PermissionExportFullResult['counts'],
    findings: [],
    issueCodeSummary: {},
    coverage: {
      version: PERMISSION_EXPORT_COVERAGE_VERSION,
      truncatedCategories: [],
      objectScope: [],
      systemPermissionFields: ['PermissionsModifyAllData'],
      knownObjectApiNames: ['Account', 'Contact'],
      ...coverage,
    },
    permissionSets: [{ Id: PERMSET, Label: 'Sales', Name: 'Sales', PermissionsModifyAllData: false }],
    permissionSetAssignments: [{ Id: '0Pa1', PermissionSetId: PERMSET, AssigneeId: USER }],
    permissionSetGroups: [],
    permissionSetGroupComponents: [],
    mutingPermissionSets: [],
    objectPermissions: [{ ParentId: PERMSET, SobjectType: 'Account', PermissionsRead: true }],
    fieldPermissions: [{ ParentId: PERMSET, SobjectType: 'Account', Field: 'Account.Rating', PermissionsRead: true }],
    permissionSetTabSettings: [],
    ...overrides,
  } satisfies PermissionExportFullResult;
}

function compared(baseline: PermissionExportFullResult, current: PermissionExportFullResult) {
  const result = comparePermissionExports(baseline, current);
  if (result.status !== 'compared') {
    throw new Error(result.reasons.join(' '));
  }
  return result;
}

const contactRead = { ParentId: PERMSET, SobjectType: 'Contact', PermissionsRead: true };

describe('comparePermissionExports', () => {
  it('reports nothing for identical runs, even when rows are reordered and labels renamed', () => {
    const baseline = buildRun({ objectPermissions: [...buildRun().objectPermissions, contactRead] });
    const current = buildRun({
      objectPermissions: [contactRead, ...buildRun().objectPermissions],
      permissionSets: [{ Id: PERMSET, Label: 'Renamed', PermissionsModifyAllData: false }],
    });

    const result = compared(baseline, current);

    expect(result.changes).toEqual([]);
    expect(result.findings).toMatchObject({ status: 'compared', changes: [] });
    expect(result.warnings).toEqual([]);
  });

  it('reports a single new read grant exactly once, even if Salesforce returns the row twice', () => {
    const current = buildRun({ objectPermissions: [...buildRun().objectPermissions, contactRead, contactRead] });

    expect(compared(buildRun(), current).changes).toEqual([
      expect.objectContaining({ change: 'added', category: 'object', parentLabel: 'Sales', target: 'Contact', permission: 'Read' }),
    ]);
  });

  it('separates permission changes from new and resolved issues', () => {
    const elevated = buildRun({ permissionSets: [{ Id: PERMSET, Label: 'Sales', PermissionsModifyAllData: true }] });

    const added = compared(buildRun(), elevated);
    const removed = compared(elevated, buildRun());

    expect(added.changes).toEqual([expect.objectContaining({ category: 'system', change: 'added', target: 'ModifyAllData' })]);
    expect(added.findings).toMatchObject({ changes: [{ change: 'new', code: 'SYSTEM_PERM_HIGH_RISK' }] });
    expect(removed.findings).toMatchObject({ changes: [{ change: 'resolved', code: 'SYSTEM_PERM_HIGH_RISK' }] });
  });

  it('never reports rows from a truncated category as removed, or compares issues', () => {
    const partial = buildRun({ fieldPermissions: [] }, { truncatedCategories: ['fieldPermissions'] });

    const result = compared(buildRun(), partial);

    expect(result.changes).toEqual([]);
    expect(result.findings.status).toBe('skipped');
    expect(result.warnings).toEqual([expect.stringContaining('Field permission')]);
  });

  it('ignores assignments of a group that only one run loaded', () => {
    const inGroup = buildRun({
      permissionSetGroupComponents: [{ PermissionSetGroupId: GROUP, PermissionSetId: PERMSET }],
      permissionSetAssignments: [
        ...buildRun().permissionSetAssignments,
        { PermissionSetId: '0PSgroup', PermissionSetGroupId: GROUP, AssigneeId: '005000000000002' },
      ],
    });

    const result = compared(buildRun(), inGroup);

    expect(result.changes).toEqual([expect.objectContaining({ category: 'groupMembership', change: 'added' })]);
    expect(result.warnings).toEqual([expect.stringContaining('permission set groups')]);
  });

  it.each([
    ['legacy run', { ...buildRun(), coverage: undefined }],
    ['different selection', buildRun({ requestPayload: { permissionSetIds: ['0PSother'] } })],
    ['different object scope', buildRun({}, { objectScope: ['Account'] })],
  ])('refuses to compare a %s', (_, baseline) => {
    expect(comparePermissionExports(baseline, buildRun()).status).toBe('incomparable');
  });

  it('writes a row with the dates and scope even when nothing changed', () => {
    const rows = getPermissionComparisonCsvRows(compared(buildRun(), buildRun()), {
      baselineDate: new Date('2026-01-01T00:00:00Z'),
      currentDate: new Date('2026-02-01T00:00:00Z'),
    });

    expect(rows).toEqual([expect.objectContaining({ Result: 'No changes observed', 'Object scope': 'All objects' })]);
  });

  it('rejects a corrupt saved run', async () => {
    await expect(comparePermissionExportBlobs(new Uint8Array([1, 2, 3]), await gzipEncode(buildRun()))).rejects.toThrow();
  });

  it('compares a large export', async () => {
    const fields = Array.from({ length: 250_000 }, (_, i) => ({
      Id: `01k${i}`,
      ParentId: PERMSET,
      SobjectType: 'Account',
      Field: `Account.Field_${i}__c`,
      PermissionsRead: true,
      PermissionsEdit: false,
    }));
    const baselineBlob = await gzipEncode(buildRun({ fieldPermissions: fields.slice(1) }));
    const currentBlob = await gzipEncode(buildRun({ fieldPermissions: fields }));
    const startHeap = process.memoryUsage().heapUsed;
    const start = performance.now();

    const result = await comparePermissionExportBlobs(baselineBlob, currentBlob);

    process.stdout.write(
      `250k field rows: ${Math.round(performance.now() - start)}ms, heap +${Math.round((process.memoryUsage().heapUsed - startHeap) / 1e6)}MB\n`,
    );
    expect(result).toMatchObject({ status: 'compared', changes: [{ change: 'added', target: 'Account.Field_0__c' }] });
  }, 60_000);
});
