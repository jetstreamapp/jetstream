import type { SalesforceOrgUi } from '@jetstream/types';
import { getApplyReportExport, getPermissionDifferencesExport } from '../permission-comparison-export';
import {
  FieldPermissionDifference,
  PERMISSION_DIFFERENCE_CATEGORIES,
  PermissionDifferencesByCategory,
} from '../permission-comparison-types';

function getOrg(label: string): SalesforceOrgUi {
  return {
    label,
    username: `${label}@example.com`,
    organizationId: `00D_${label}`,
    instanceUrl: `https://${label}.example.com`,
  } as SalesforceOrgUi;
}

const fieldRow: FieldPermissionDifference = {
  id: 'field:1',
  matchKey: 'key',
  parentLabel: 'Sales Ops',
  parentName: 'Sales_Ops',
  targetParentLabel: 'Sales Operations',
  parentType: 'PermissionSet',
  targetParentId: '0PS_TARGET',
  targetProfileId: null,
  targetRecordId: null,
  category: 'field',
  sobject: 'Account',
  itemName: 'Account.Rating',
  itemLabel: 'Rating',
  source: { read: true, edit: false },
  target: { read: false, edit: false },
  sourceDisplay: 'Read',
  targetDisplay: 'No Access',
  changeDisplay: 'Grant Read',
  direction: 'grant',
  blockedReason: null,
};

const differences: PermissionDifferencesByCategory = { object: [], field: [fieldRow], tab: [], setup: [], system: [] };

describe('getPermissionDifferencesExport', () => {
  const options = {
    sourceReadAt: new Date('2026-12-26T00:00:00.000Z'),
    targetReadAt: new Date('2026-12-26T01:00:00.000Z'),
    matches: [],
    sobjects: [],
    categories: PERMISSION_DIFFERENCE_CATEGORIES,
    coverage: new Map(),
    differences,
    unmatched: { sourceOnly: [], targetOnly: [], ambiguous: [] },
    warnings: [],
    applyErrors: new Map(),
  };

  it('keeps sheet names within the limit Excel has', () => {
    const { data } = getPermissionDifferencesExport({ ...options, sourceOrg: getOrg('uat'), targetOrg: getOrg('prod') });

    expect(Object.keys(data).filter((sheetName) => sheetName.length > 31)).toEqual([]);
  });

  it('keeps the source and target apart when both orgs have the same label', () => {
    const { data } = getPermissionDifferencesExport({ ...options, sourceOrg: getOrg('org'), targetOrg: getOrg('org') });

    expect(data['Field Permissions'][0]).toMatchObject({
      'Source (org)': 'Read',
      'Target (org)': 'No Access',
      'Label in Target': 'Sales Operations',
    });
  });

  it('says which permission types were not compared', () => {
    const { data } = getPermissionDifferencesExport({
      ...options,
      categories: ['field'],
      sourceOrg: getOrg('uat'),
      targetOrg: getOrg('prod'),
    });

    expect(data['Object Permissions']).toBeUndefined();
    expect(data['Summary']).toContainEqual({ Property: 'Object Permissions Differences', Value: 'Not compared' });
  });

  it('does not report zero differences for access that could not be read', () => {
    const { data } = getPermissionDifferencesExport({
      ...options,
      coverage: new Map([['setup', 'none']]),
      sourceOrg: getOrg('uat'),
      targetOrg: getOrg('prod'),
    });

    expect(data['Summary']).toContainEqual({
      Property: 'Class, Page and Custom Permission Access Differences',
      Value: 'Could not be compared, see the warnings below',
    });
  });

  it('does not claim an object scope for permission types it has no effect on', () => {
    const { data } = getPermissionDifferencesExport({
      ...options,
      categories: ['system'],
      sourceOrg: getOrg('uat'),
      targetOrg: getOrg('prod'),
    });

    expect(data['Summary']).toContainEqual({
      Property: 'Objects Compared',
      Value: 'Does not apply to the permission types that were compared',
    });
  });
});

describe('getApplyReportExport', () => {
  it('records the access before, requested and after every change', () => {
    const { data } = getApplyReportExport(
      {
        startedAt: new Date(0),
        finishedAt: new Date(1),
        rows: [fieldRow],
        results: new Map([[fieldRow.id, { rowId: fieldRow.id, outcome: 'applied', observedDisplay: 'Read' }]]),
        verification: 'verified',
        fatalError: null,
      },
      getOrg('uat'),
      getOrg('prod'),
    );

    expect(data['Changes']).toEqual([
      expect.objectContaining({ Outcome: 'Applied', Before: 'No Access', Requested: 'Read', Actual: 'Read', Reason: '' }),
    ]);
  });
});
