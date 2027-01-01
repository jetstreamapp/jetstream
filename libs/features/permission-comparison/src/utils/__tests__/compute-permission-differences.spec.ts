import type { PermissionSetRecord } from '@jetstream/types';
import { computePermissionDifferences, EMPTY_OBJECT_ACCESS, getComparisonCoverage } from '../compute-permission-differences';
import type { PermissionCatalog, PermissionSetMatch, PermissionSnapshot, SetupEntityCatalogItem } from '../permission-comparison-types';

const SOURCE_ID = '0PS_SOURCE';
const TARGET_ID = '0PS_TARGET';

function getMatch(overrides: Partial<PermissionSetMatch> = {}): PermissionSetMatch {
  return {
    key: 'PermissionSet::sales_ops',
    type: 'PermissionSet',
    label: 'Sales Ops',
    name: 'Sales_Ops',
    source: { Id: SOURCE_ID } as PermissionSetRecord,
    target: { Id: TARGET_ID } as PermissionSetRecord,
    targetReadOnlyReason: null,
    targetSystemPermissionsReadOnlyReason: null,
    ...overrides,
  };
}

function getSetupItems(items: Record<string, string>): Map<string, SetupEntityCatalogItem> {
  return new Map(Object.entries(items).map(([name, id]) => [name, { id, name, label: name }]));
}

/** Lists everything the tests use, so a test only spells out the catalog when something missing from it matters */
function getCatalog(overrides: Partial<PermissionCatalog> = {}): PermissionCatalog {
  return {
    objects: new Set(['Account', 'Lead', 'Legacy__c', 'New__c']),
    fields: new Set(['Account.Rating', 'Account.New__c', 'Lead.Rating']),
    tabs: new Map([
      ['standard-Account', 'Accounts'],
      ['standard-Lead', 'Leads'],
      ['New__c', 'News'],
    ]),
    setupEntities: { ApexClass: getSetupItems({}), ApexPage: getSetupItems({}), CustomPermission: getSetupItems({}) },
    ...overrides,
  };
}

function getSnapshot(overrides: Partial<PermissionSnapshot> = {}): PermissionSnapshot {
  return {
    objectPermissions: [],
    fieldPermissions: [],
    tabSettings: [],
    setupEntityAccess: [],
    systemPermissionFields: [],
    systemPermissionsByParentId: {},
    catalog: getCatalog(),
    unresolvedSetupEntityCount: 0,
    warnings: [],
    ...overrides,
  };
}

describe('computePermissionDifferences', () => {
  it('returns nothing when both orgs grant the same access', () => {
    const access = { ...EMPTY_OBJECT_ACCESS, read: true, edit: true };
    const differences = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        objectPermissions: [{ id: 's1', parentId: SOURCE_ID, sobject: 'Account', access }],
        fieldPermissions: [
          { id: 's2', parentId: SOURCE_ID, sobject: 'Account', field: 'Account.Rating', access: { read: true, edit: false } },
        ],
        tabSettings: [{ id: 's3', parentId: SOURCE_ID, name: 'standard-Account', visibility: 'DefaultOn' }],
        systemPermissionFields: [{ name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: true }],
        systemPermissionsByParentId: { [SOURCE_ID]: { PermissionsApiEnabled: true } },
      }),
      getSnapshot({
        objectPermissions: [{ id: 't1', parentId: TARGET_ID, sobject: 'Account', access }],
        fieldPermissions: [
          { id: 't2', parentId: TARGET_ID, sobject: 'Account', field: 'Account.Rating', access: { read: true, edit: false } },
        ],
        tabSettings: [{ id: 't3', parentId: TARGET_ID, name: 'standard-Account', visibility: 'DefaultOn' }],
        systemPermissionFields: [{ name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: true }],
        systemPermissionsByParentId: { [TARGET_ID]: { PermissionsApiEnabled: true } },
      }),
    );

    expect(differences).toEqual({ object: [], field: [], tab: [], setup: [], system: [] });
  });

  it('describes object access that has to be granted and revoked in the target', () => {
    const { object } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        objectPermissions: [
          { id: 's1', parentId: SOURCE_ID, sobject: 'Account', access: { ...EMPTY_OBJECT_ACCESS, read: true, create: true, edit: true } },
        ],
      }),
      getSnapshot({
        objectPermissions: [
          { id: 't1', parentId: TARGET_ID, sobject: 'Account', access: { ...EMPTY_OBJECT_ACCESS, read: true, viewAll: true } },
        ],
      }),
    );

    expect(object).toHaveLength(1);
    expect(object[0]).toMatchObject({
      id: 'object:PermissionSet::sales_ops:Account',
      targetParentId: TARGET_ID,
      targetRecordId: 't1',
      sourceDisplay: 'Read, Create, Edit',
      targetDisplay: 'Read, View All',
      changeDisplay: 'Grant Create, Edit · Revoke View All',
      blockedReason: null,
    });
  });

  it('treats a missing record as no access in either direction', () => {
    const { object, field } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        objectPermissions: [{ id: 's1', parentId: SOURCE_ID, sobject: 'Lead', access: { ...EMPTY_OBJECT_ACCESS, read: true } }],
      }),
      getSnapshot({
        fieldPermissions: [{ id: 't1', parentId: TARGET_ID, sobject: 'Lead', field: 'Lead.Rating', access: { read: true, edit: true } }],
      }),
    );

    expect(object[0]).toMatchObject({ targetRecordId: null, targetDisplay: 'No Access', changeDisplay: 'Grant Read' });
    expect(field[0]).toMatchObject({
      itemName: 'Lead.Rating',
      itemLabel: 'Rating',
      sobject: 'Lead',
      targetRecordId: 't1',
      sourceDisplay: 'No Access',
      changeDisplay: 'Revoke Read, Edit',
    });
  });

  it('only compares permissions of the matched pair', () => {
    const { object } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        objectPermissions: [{ id: 's1', parentId: 'OTHER_SOURCE', sobject: 'Account', access: { ...EMPTY_OBJECT_ACCESS, read: true } }],
      }),
      getSnapshot(),
    );

    expect(object).toEqual([]);
  });

  it('blocks granting access to objects, fields and tabs the target org does not have', () => {
    const { object, field, tab } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        objectPermissions: [{ id: 's1', parentId: SOURCE_ID, sobject: 'New__c', access: { ...EMPTY_OBJECT_ACCESS, read: true } }],
        fieldPermissions: [
          { id: 's2', parentId: SOURCE_ID, sobject: 'Account', field: 'Account.New__c', access: { read: true, edit: true } },
        ],
        tabSettings: [{ id: 's3', parentId: SOURCE_ID, name: 'New__c', visibility: 'DefaultOn' }],
      }),
      getSnapshot({
        catalog: getCatalog({
          objects: new Set(['Account']),
          fields: new Set(['Account.Rating']),
          tabs: new Map([['standard-Account', 'Accounts']]),
        }),
      }),
    );

    expect(object[0].blockedReason).toContain('does not exist in the target org');
    expect(field[0].blockedReason).toContain('does not exist in the target org');
    expect(tab[0].blockedReason).toContain('does not exist in the target org');
    expect(object[0]).toMatchObject({ targetDisplay: 'Not Available' });
    expect(field[0]).toMatchObject({ targetDisplay: 'Not Available' });
    expect(tab[0]).toMatchObject({ targetDisplay: 'Not Available' });
  });

  it('blocks rows for anything the source org does not have, so its access in the target is never revoked by accident', () => {
    const { object, field, tab } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        catalog: getCatalog({
          objects: new Set(['Account']),
          fields: new Set(['Account.Rating']),
          tabs: new Map([['standard-Account', 'Accounts']]),
        }),
      }),
      getSnapshot({
        objectPermissions: [{ id: 't1', parentId: TARGET_ID, sobject: 'Prod_Only__c', access: { ...EMPTY_OBJECT_ACCESS, read: true } }],
        fieldPermissions: [
          { id: 't2', parentId: TARGET_ID, sobject: 'Account', field: 'Account.Prod_Only__c', access: { read: true, edit: true } },
          { id: 't3', parentId: TARGET_ID, sobject: 'Account', field: 'Account.Rating', access: { read: true, edit: false } },
        ],
        tabSettings: [{ id: 't4', parentId: TARGET_ID, name: 'Prod_Only__c', visibility: 'DefaultOn' }],
      }),
    );

    expect(object[0].blockedReason).toContain('does not exist in the source org');
    expect(tab[0].blockedReason).toContain('does not exist in the source org');
    expect(object[0]).toMatchObject({ sourceDisplay: 'Not Available', changeDisplay: '' });
    expect(tab[0]).toMatchObject({ sourceDisplay: 'Not Available', changeDisplay: '' });
    expect(field.map(({ itemName, blockedReason }) => ({ itemName, blocked: !!blockedReason }))).toEqual([
      { itemName: 'Account.Prod_Only__c', blocked: true },
      // The source has the field and grants nothing on it, which is a real difference
      { itemName: 'Account.Rating', blocked: false },
    ]);
  });

  it('compares system permissions the connected user cannot change and only blocks them in the target', () => {
    const { system } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        systemPermissionFields: [
          { name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: false },
          { name: 'PermissionsRunFlow', label: 'Run Flows', updateable: false },
        ],
        systemPermissionsByParentId: { [SOURCE_ID]: { PermissionsApiEnabled: true, PermissionsRunFlow: true } },
      }),
      getSnapshot({
        systemPermissionFields: [
          { name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: true },
          { name: 'PermissionsRunFlow', label: 'Run Flows', updateable: false },
        ],
        systemPermissionsByParentId: { [TARGET_ID]: { PermissionsApiEnabled: false, PermissionsRunFlow: false } },
      }),
    );

    expect(system.map(({ itemName, changeDisplay, blockedReason }) => ({ itemName, changeDisplay, blockedReason }))).toEqual([
      { itemName: 'PermissionsApiEnabled', changeDisplay: 'Enable', blockedReason: null },
      {
        itemName: 'PermissionsRunFlow',
        changeDisplay: 'Enable',
        blockedReason: 'The user connected to the target org is not allowed to change this permission.',
      },
    ]);
  });

  it('never blocks revoking access, even when the target catalog does not list the item', () => {
    const { object } = computePermissionDifferences(
      [getMatch()],
      getSnapshot(),
      getSnapshot({
        objectPermissions: [{ id: 't1', parentId: TARGET_ID, sobject: 'Legacy__c', access: { ...EMPTY_OBJECT_ACCESS, read: true } }],
        catalog: getCatalog({ objects: new Set(['Account']) }),
      }),
    );

    // What is revoked has to be visible, even though the target does not list the object
    expect(object[0]).toMatchObject({ changeDisplay: 'Revoke Read', targetDisplay: 'Read', blockedReason: null });
    expect(object[0].note).toContain('does not list what it is for');
  });

  it('never revokes access on the word of a source catalog that could not be read', () => {
    const { object } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        objectPermissions: [{ id: 's1', parentId: SOURCE_ID, sobject: 'Lead', access: { ...EMPTY_OBJECT_ACCESS, read: true } }],
        catalog: getCatalog({ objects: null }),
      }),
      getSnapshot({
        objectPermissions: [{ id: 't1', parentId: TARGET_ID, sobject: 'Account', access: { ...EMPTY_OBJECT_ACCESS, read: true } }],
      }),
    );

    expect(object.map(({ itemName, blockedReason }) => ({ itemName, blocked: !!blockedReason }))).toEqual([
      { itemName: 'Account', blocked: true },
      // The source has a record for it, which is proof enough that it exists
      { itemName: 'Lead', blocked: false },
    ]);
  });

  it('says whether applying a row grants access, revokes it or does both', () => {
    const { object, tab } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        objectPermissions: [
          { id: 's1', parentId: SOURCE_ID, sobject: 'Account', access: { ...EMPTY_OBJECT_ACCESS, read: true, edit: true } },
          { id: 's2', parentId: SOURCE_ID, sobject: 'Lead', access: { ...EMPTY_OBJECT_ACCESS, read: true } },
        ],
        tabSettings: [{ id: 's3', parentId: SOURCE_ID, name: 'standard-Account', visibility: 'DefaultOff' }],
      }),
      getSnapshot({
        objectPermissions: [
          { id: 't1', parentId: TARGET_ID, sobject: 'Account', access: { ...EMPTY_OBJECT_ACCESS, read: true, viewAll: true } },
        ],
        tabSettings: [{ id: 't3', parentId: TARGET_ID, name: 'standard-Account', visibility: 'DefaultOn' }],
      }),
    );

    expect(object.map(({ itemName, direction }) => ({ itemName, direction }))).toEqual([
      { itemName: 'Account', direction: 'mixed' },
      { itemName: 'Lead', direction: 'grant' },
    ]);
    expect(tab[0]).toMatchObject({ itemLabel: 'Accounts', direction: 'revoke' });
  });

  it('compares class access by name and grants it with the id from the target org', () => {
    const { setup } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        setupEntityAccess: [
          { id: 's1', parentId: SOURCE_ID, entityType: 'ApexClass', name: 'Same' },
          { id: 's2', parentId: SOURCE_ID, entityType: 'ApexClass', name: 'Granted' },
          { id: 's3', parentId: SOURCE_ID, entityType: 'ApexClass', name: 'Not_Deployed' },
        ],
        catalog: getCatalog({
          setupEntities: {
            ApexClass: getSetupItems({ Same: '01pS1', Granted: '01pS2', Not_Deployed: '01pS3', Revoked: '01pS4' }),
            ApexPage: null,
            CustomPermission: getSetupItems({}),
          },
        }),
      }),
      getSnapshot({
        setupEntityAccess: [
          { id: 't1', parentId: TARGET_ID, entityType: 'ApexClass', name: 'Same' },
          { id: 't4', parentId: TARGET_ID, entityType: 'ApexClass', name: 'Revoked' },
          { id: 't5', parentId: TARGET_ID, entityType: 'ApexPage', name: 'Unreadable_In_Source' },
        ],
        catalog: getCatalog({
          setupEntities: {
            ApexClass: getSetupItems({ Same: '01pT1', Granted: '01pT2', Revoked: '01pT4' }),
            ApexPage: getSetupItems({ Unreadable_In_Source: '066T5' }),
            CustomPermission: getSetupItems({}),
          },
        }),
      }),
    );

    expect(
      setup.map(({ itemName, direction, targetSetupEntityId, targetRecordId, blockedReason }) => ({
        itemName,
        direction,
        targetSetupEntityId,
        targetRecordId,
        blocked: !!blockedReason,
      })),
    ).toEqual([
      { itemName: 'Granted', direction: 'grant', targetSetupEntityId: '01pT2', targetRecordId: null, blocked: false },
      { itemName: 'Not_Deployed', direction: 'grant', targetSetupEntityId: null, targetRecordId: null, blocked: true },
      { itemName: 'Revoked', direction: 'revoke', targetSetupEntityId: '01pT4', targetRecordId: 't4', blocked: false },
    ]);
  });

  it('locks only the system permissions of a standard profile', () => {
    const { object, system } = computePermissionDifferences(
      [
        getMatch({
          type: 'Profile',
          target: { Id: TARGET_ID, ProfileId: '00e_TARGET' } as PermissionSetRecord,
          targetSystemPermissionsReadOnlyReason: 'Standard profile',
        }),
      ],
      getSnapshot({
        objectPermissions: [{ id: 's1', parentId: SOURCE_ID, sobject: 'Account', access: { ...EMPTY_OBJECT_ACCESS, read: true } }],
        systemPermissionFields: [{ name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: true }],
        systemPermissionsByParentId: { [SOURCE_ID]: { PermissionsApiEnabled: true } },
      }),
      getSnapshot({
        systemPermissionFields: [{ name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: true }],
        systemPermissionsByParentId: { [TARGET_ID]: { PermissionsApiEnabled: false } },
      }),
    );

    expect(object[0].blockedReason).toBeNull();
    expect(system[0].blockedReason).toBe('Standard profile');
  });

  it('blocks every difference of a read-only target permission set', () => {
    const { object, system } = computePermissionDifferences(
      [getMatch({ targetReadOnlyReason: 'Managed' })],
      getSnapshot({
        objectPermissions: [{ id: 's1', parentId: SOURCE_ID, sobject: 'Account', access: { ...EMPTY_OBJECT_ACCESS, read: true } }],
        systemPermissionFields: [{ name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: true }],
        systemPermissionsByParentId: { [SOURCE_ID]: { PermissionsApiEnabled: true } },
      }),
      getSnapshot({
        systemPermissionFields: [{ name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: true }],
        systemPermissionsByParentId: { [TARGET_ID]: { PermissionsApiEnabled: false } },
      }),
    );

    expect(object[0].blockedReason).toBe('Managed');
    expect(system[0].blockedReason).toBe('Managed');
  });

  it('compares tab visibility, treating no setting as hidden', () => {
    const { tab } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        tabSettings: [{ id: 's1', parentId: SOURCE_ID, name: 'standard-Account', visibility: 'DefaultOff' }],
      }),
      getSnapshot({
        tabSettings: [
          { id: 't1', parentId: TARGET_ID, name: 'standard-Account', visibility: 'DefaultOn' },
          { id: 't2', parentId: TARGET_ID, name: 'standard-Lead', visibility: 'DefaultOn' },
        ],
      }),
    );

    expect(
      tab.map(({ itemName, sourceDisplay, targetDisplay, changeDisplay, targetRecordId }) => ({
        itemName,
        sourceDisplay,
        targetDisplay,
        changeDisplay,
        targetRecordId,
      })),
    ).toEqual([
      {
        itemName: 'standard-Account',
        sourceDisplay: 'Default Off',
        targetDisplay: 'Default On',
        changeDisplay: 'Set to Default Off',
        targetRecordId: 't1',
      },
      {
        itemName: 'standard-Lead',
        sourceDisplay: 'Hidden',
        targetDisplay: 'Default On',
        changeDisplay: 'Set to Hidden',
        targetRecordId: 't2',
      },
    ]);
  });

  it('compares system permissions and writes profile permissions to the profile record', () => {
    const { system } = computePermissionDifferences(
      [getMatch({ type: 'Profile', target: { Id: TARGET_ID, ProfileId: '00e_TARGET' } as PermissionSetRecord })],
      getSnapshot({
        systemPermissionFields: [
          { name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: true },
          { name: 'PermissionsViewSetup', label: 'View Setup and Configuration', updateable: true },
        ],
        systemPermissionsByParentId: { [SOURCE_ID]: { PermissionsApiEnabled: true, PermissionsViewSetup: false } },
      }),
      getSnapshot({
        systemPermissionFields: [
          { name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: true },
          { name: 'PermissionsViewSetup', label: 'View Setup and Configuration', updateable: true },
        ],
        systemPermissionsByParentId: { [TARGET_ID]: { PermissionsApiEnabled: false, PermissionsViewSetup: true } },
      }),
    );

    expect(
      system.map(({ itemName, itemLabel, changeDisplay, targetProfileId }) => ({ itemName, itemLabel, changeDisplay, targetProfileId })),
    ).toEqual([
      { itemName: 'PermissionsApiEnabled', itemLabel: 'API Enabled', changeDisplay: 'Enable', targetProfileId: '00e_TARGET' },
      {
        itemName: 'PermissionsViewSetup',
        itemLabel: 'View Setup and Configuration',
        changeDisplay: 'Disable',
        targetProfileId: '00e_TARGET',
      },
    ]);
  });

  it('only reports a system permission one org lacks when the other org grants it', () => {
    const { system } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        systemPermissionFields: [
          { name: 'PermissionsOnlySourceEnabled', label: 'Only Source Enabled', updateable: true },
          { name: 'PermissionsOnlySourceDisabled', label: 'Only Source Disabled', updateable: true },
        ],
        systemPermissionsByParentId: { [SOURCE_ID]: { PermissionsOnlySourceEnabled: true, PermissionsOnlySourceDisabled: false } },
      }),
      getSnapshot({
        systemPermissionFields: [{ name: 'PermissionsOnlyTargetEnabled', label: 'Only Target Enabled', updateable: true }],
        systemPermissionsByParentId: { [TARGET_ID]: { PermissionsOnlyTargetEnabled: true } },
      }),
    );

    expect(
      system.map(({ itemName, sourceDisplay, targetDisplay, blockedReason }) => ({
        itemName,
        sourceDisplay,
        targetDisplay,
        blockedReason,
      })),
    ).toEqual([
      {
        itemName: 'PermissionsOnlySourceEnabled',
        sourceDisplay: 'Enabled',
        targetDisplay: 'Not Available',
        blockedReason: 'The target org does not have this permission, usually because of its edition, licenses or release.',
      },
      {
        itemName: 'PermissionsOnlyTargetEnabled',
        sourceDisplay: 'Not Available',
        targetDisplay: 'Enabled',
        blockedReason: 'The source org does not have this permission. The access in the target org is left as it is.',
      },
    ]);
  });

  it('sorts system permission differences alphabetically by label', () => {
    const { system } = computePermissionDifferences(
      [getMatch()],
      getSnapshot({
        systemPermissionFields: [
          { name: 'PermissionsViewSetup', label: 'View Setup and Configuration', updateable: true },
          { name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: true },
          { name: 'PermissionsModifyAllData', label: 'Modify All Data', updateable: true },
        ],
        systemPermissionsByParentId: {
          [SOURCE_ID]: { PermissionsViewSetup: true, PermissionsApiEnabled: true, PermissionsModifyAllData: true },
        },
      }),
      getSnapshot({
        systemPermissionFields: [
          { name: 'PermissionsViewSetup', label: 'View Setup and Configuration', updateable: true },
          { name: 'PermissionsApiEnabled', label: 'API Enabled', updateable: true },
          { name: 'PermissionsModifyAllData', label: 'Modify All Data', updateable: true },
        ],
        systemPermissionsByParentId: {
          [TARGET_ID]: { PermissionsViewSetup: false, PermissionsApiEnabled: false, PermissionsModifyAllData: false },
        },
      }),
    );

    expect(system.map(({ itemLabel }) => itemLabel)).toEqual(['API Enabled', 'Modify All Data', 'View Setup and Configuration']);
  });
});

describe('getComparisonCoverage', () => {
  it('is complete when everything could be read', () => {
    expect(Array.from(getComparisonCoverage(['object', 'setup'], getSnapshot(), getSnapshot()).values())).toEqual(['complete', 'complete']);
  });

  it('is partial when a type is unreadable or access could not be resolved in one org', () => {
    const unreadableType = getSnapshot({
      catalog: getCatalog({ setupEntities: { ApexClass: getSetupItems({}), ApexPage: null, CustomPermission: getSetupItems({}) } }),
    });

    expect(getComparisonCoverage(['setup'], getSnapshot(), unreadableType).get('setup')).toBe('partial');
    expect(getComparisonCoverage(['setup'], getSnapshot({ unresolvedSetupEntityCount: 1 }), getSnapshot()).get('setup')).toBe('partial');
  });

  it('is none when no type could be read in both orgs', () => {
    const nothingReadable = getSnapshot({
      catalog: getCatalog({ setupEntities: { ApexClass: null, ApexPage: null, CustomPermission: null } }),
    });

    expect(getComparisonCoverage(['setup'], nothingReadable, getSnapshot()).get('setup')).toBe('none');
  });
});
