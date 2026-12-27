import { EMPTY_OBJECT_ACCESS } from '../compute-permission-differences';
import type {
  FieldPermissionDifference,
  ObjectPermissionDifference,
  PermissionDifferencesByCategory,
  SystemPermissionDifference,
} from '../permission-comparison-types';
import { getGrantOnlyRows, getPermissionChangeReview, getRelatedChanges, getUnchangedRows } from '../review-permission-changes';

vi.mock('@jetstream/feature/manage-permissions', () => ({
  SYSTEM_PERMISSION_REQUIRED_CLOSURE: { PermissionsModifyAllData: ['PermissionsViewAllData'] },
  SYSTEM_PERMISSION_DEPENDENT_CLOSURE: { PermissionsViewAllData: ['PermissionsModifyAllData'] },
}));

const BASE = {
  matchKey: 'key',
  parentLabel: 'Sales Ops',
  parentName: 'Sales_Ops',
  targetParentLabel: 'Sales Ops',
  parentType: 'PermissionSet' as const,
  targetParentId: '0PS_TARGET',
  targetProfileId: null,
  targetRecordId: null,
  sourceDisplay: '',
  targetDisplay: '',
  changeDisplay: '',
  blockedReason: null,
};

const objectRow: ObjectPermissionDifference = {
  ...BASE,
  id: 'object:key:Account',
  category: 'object',
  itemName: 'Account',
  itemLabel: 'Account',
  direction: 'grant',
  source: { ...EMPTY_OBJECT_ACCESS, read: true },
  target: EMPTY_OBJECT_ACCESS,
};

const fieldRow: FieldPermissionDifference = {
  ...BASE,
  id: 'field:key:Account.Rating',
  category: 'field',
  sobject: 'Account',
  itemName: 'Account.Rating',
  itemLabel: 'Rating',
  direction: 'grant',
  source: { read: true, edit: false },
  target: { read: false, edit: false },
};

function systemRow(itemName: string, enable: boolean): SystemPermissionDifference {
  return {
    ...BASE,
    id: `system:key:${itemName}`,
    category: 'system',
    itemName,
    itemLabel: itemName,
    direction: enable ? 'grant' : 'revoke',
    source: enable,
    target: !enable,
  };
}

function getDifferences(overrides: Partial<PermissionDifferencesByCategory> = {}): PermissionDifferencesByCategory {
  return { object: [], field: [], tab: [], setup: [], system: [], ...overrides };
}

describe('getGrantOnlyRows', () => {
  it('drops rows that only revoke and keeps what the target has on rows that do both', () => {
    const mixedRow: ObjectPermissionDifference = {
      ...objectRow,
      direction: 'mixed',
      source: { ...EMPTY_OBJECT_ACCESS, read: true, edit: true },
      target: { ...EMPTY_OBJECT_ACCESS, read: true, viewAll: true },
    };

    const rows = getGrantOnlyRows([mixedRow, systemRow('PermissionsApiEnabled', false), fieldRow]);

    expect(rows.map(({ id }) => id)).toEqual([mixedRow.id, fieldRow.id]);
    expect(rows[0]).toMatchObject({
      direction: 'grant',
      changeDisplay: 'Grant Edit',
      source: { ...EMPTY_OBJECT_ACCESS, read: true, edit: true, viewAll: true },
    });
  });
});

describe('getRelatedChanges', () => {
  function getRelatedIds(...args: Parameters<typeof getRelatedChanges>) {
    return getRelatedChanges(...args).map(({ row }) => row.id);
  }

  it('suggests only read access to the object of a granted field, whatever else the source grants or the target has', () => {
    const wideObjectRow: ObjectPermissionDifference = {
      ...objectRow,
      direction: 'mixed',
      source: { ...EMPTY_OBJECT_ACCESS, read: true, edit: true, modifyAll: true },
    };

    const related = getRelatedChanges([fieldRow], getDifferences({ object: [wideObjectRow], field: [fieldRow] }));

    expect(related).toHaveLength(1);
    expect(related[0].requiredBy).toBe('Account.Rating');
    expect(related[0].row).toMatchObject({
      id: objectRow.id,
      direction: 'grant',
      changeDisplay: 'Grant Read',
      source: { ...EMPTY_OBJECT_ACCESS, read: true },
    });
  });

  it('suggests nothing that is already selected, already there or cannot be applied', () => {
    const readableObjectRow = { ...objectRow, target: { ...EMPTY_OBJECT_ACCESS, read: true } };

    expect(getRelatedIds([fieldRow, objectRow], getDifferences({ object: [objectRow] }))).toEqual([]);
    expect(getRelatedIds([fieldRow], getDifferences({ object: [readableObjectRow] }))).toEqual([]);
    expect(getRelatedIds([fieldRow], getDifferences({ object: [{ ...objectRow, blockedReason: 'Locked' }] }))).toEqual([]);
  });

  it('follows system permission dependencies in the direction of the change', () => {
    const enable = [systemRow('PermissionsModifyAllData', true), systemRow('PermissionsViewAllData', true)];
    const disable = [systemRow('PermissionsModifyAllData', false), systemRow('PermissionsViewAllData', false)];

    expect(getRelatedIds([enable[0]], getDifferences({ system: enable }))).toEqual([enable[1].id]);
    expect(getRelatedIds([disable[1]], getDifferences({ system: disable }))).toEqual([disable[0].id]);
    expect(getRelatedIds([disable[0]], getDifferences({ system: disable }))).toEqual([]);
  });
});

describe('getUnchangedRows', () => {
  const reviewedRow = { ...objectRow, changeDisplay: 'Grant Read', targetDisplay: 'No Access' };

  it('returns the refreshed row when it would make the same change', () => {
    const refreshedRow = { ...reviewedRow, targetRecordId: '110_NEW' };

    expect(getUnchangedRows([reviewedRow], getDifferences({ object: [refreshedRow] }))).toEqual([refreshedRow]);
  });

  it('leaves out rows that are gone, blocked or would change something else than what was reviewed', () => {
    const variants: ObjectPermissionDifference[][] = [
      [],
      [{ ...reviewedRow, blockedReason: 'Locked' }],
      [{ ...reviewedRow, targetDisplay: 'View All' }],
      // Only the grant was reviewed, so the part that revokes must not come back selected
      [{ ...reviewedRow, changeDisplay: 'Grant Read · Revoke View All' }],
    ];

    variants.forEach((object) => expect(getUnchangedRows([reviewedRow], getDifferences({ object }))).toEqual([]));
  });
});

describe('getPermissionChangeReview', () => {
  it('counts what is granted and revoked and names what grants broad access', () => {
    const review = getPermissionChangeReview([
      fieldRow,
      systemRow('PermissionsModifyAllData', true),
      systemRow('PermissionsViewAllData', false),
      { ...objectRow, source: { ...EMPTY_OBJECT_ACCESS, read: true, viewAll: true, modifyAll: true } },
    ]);

    expect(review.directions).toEqual({ grant: 3, revoke: 1, mixed: 0 });
    expect(review.parents).toHaveLength(1);
    expect(review.highRiskGrants.map(({ permission, parentName }) => `${permission} - ${parentName}`)).toEqual([
      'PermissionsModifyAllData - Sales Ops (Sales_Ops)',
      'Modify All on Account - Sales Ops (Sales_Ops)',
    ]);
  });
});
