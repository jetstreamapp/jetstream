import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queryAll, describeSObject } = vi.hoisted(() => ({ queryAll: vi.fn(), describeSObject: vi.fn() }));
vi.mock('@jetstream/shared/data', () => ({ query: vi.fn(), queryAll, describeSObject }));

import type { SalesforceOrgUi } from '@jetstream/types';
import {
  buildUserSearchSoql,
  explainAccessForUser,
  loadSetupEntityOptions,
  loadSystemPermissionOptions,
  loadUserAccessSnapshot,
} from '../load-user-access-data';

const org = { uniqueId: 'org' } as SalesforceOrgUi;

/** Returns canned records for the most specific (longest) registered fragment found in the SOQL */
function mockSoql(responses: Record<string, unknown[]>) {
  queryAll.mockImplementation(async (_org: unknown, soql: string) => {
    const match = Object.keys(responses)
      .sort((first, second) => second.length - first.length)
      .find((fragment) => soql.includes(fragment));
    return { queryResults: { records: match ? responses[match] : [] } };
  });
}

const assignments = [
  {
    PermissionSetId: '0PS-profile',
    PermissionSetGroupId: null,
    PermissionSet: { Label: 'X00e', IsOwnedByProfile: true, Profile: { Name: 'Standard User' } },
  },
  {
    PermissionSetId: '0PS-aggregate',
    PermissionSetGroupId: '0PG-1',
    PermissionSet: { Label: 'Aggregate', IsOwnedByProfile: false },
    PermissionSetGroup: { MasterLabel: 'Sales Group' },
  },
];

const groupResponses = {
  'FROM PermissionSetAssignment': assignments,
  'FROM PermissionSetGroupComponent': [
    { PermissionSetGroupId: '0PG-1', PermissionSetId: '0PS-member' },
    { PermissionSetGroupId: '0PG-1', PermissionSetId: '0QM-mute' },
  ],
  'FROM PermissionSet WHERE Id IN': [{ Id: '0PS-member', Label: 'Member', IsOwnedByProfile: false }],
  'FROM MutingPermissionSet': [{ Id: '0QM-mute', MasterLabel: 'Mute Manage Users' }],
};

describe('loadUserAccessSnapshot', () => {
  beforeEach(() => {
    queryAll.mockReset();
    describeSObject.mockReset();
  });

  it('uses the profile name, replaces the group aggregate with its components and splits muting sets', async () => {
    mockSoql(groupResponses);
    const snapshot = await loadUserAccessSnapshot(org, 'user');
    expect(snapshot.directSources).toEqual([{ id: '0PS-profile', label: 'Standard User', kind: 'profile' }]);
    expect(snapshot.groups).toEqual([
      {
        id: '0PG-1',
        label: 'Sales Group',
        members: [{ id: '0PS-member', label: 'Member', kind: 'permission-set' }],
        mutingSets: [{ id: '0QM-mute', label: 'Mute Manage Users', kind: 'muting-permission-set' }],
      },
    ]);
  });
});

describe('explainAccessForUser', () => {
  const user = { id: 'user', name: 'Test User', username: 'test@example.com', isActive: true };

  beforeEach(() => {
    queryAll.mockReset();
    describeSObject.mockReset();
  });

  it('reads system permissions from muting sets so a muted permission is denied', async () => {
    mockSoql({
      ...groupResponses,
      'PermissionsManageUsers FROM PermissionSet': [
        { Id: '0PS-profile', PermissionsManageUsers: false },
        { Id: '0PS-member', PermissionsManageUsers: true },
      ],
      'PermissionsManageUsers FROM MutingPermissionSet': [{ Id: '0QM-mute', PermissionsManageUsers: true }],
    });
    describeSObject.mockResolvedValue({ data: { fields: [{ name: 'PermissionsManageUsers', type: 'boolean' }] } });
    const explanation = await explainAccessForUser(org, user, {
      type: 'system-permission',
      permissionField: 'PermissionsManageUsers',
      label: 'Manage Users',
    });
    expect(explanation.verdicts[0].allowed).toBe(false);
    expect(explanation.verdicts[0].grants[0].mutedBy[0].id).toBe('0QM-mute');
    expect(explanation.outcomes).toEqual([
      { label: 'Manage Users', allowed: false, reason: 'Every grant is muted inside its permission set group' },
    ]);
  });

  it('does not select a system permission from muting sets when it has no column there', async () => {
    mockSoql({
      ...groupResponses,
      'PermissionsManageUsers FROM PermissionSet': [{ Id: '0PS-member', PermissionsManageUsers: true }],
    });
    describeSObject.mockResolvedValue({ data: { fields: [{ name: 'PermissionsOther', type: 'boolean' }] } });
    const explanation = await explainAccessForUser(org, user, {
      type: 'system-permission',
      permissionField: 'PermissionsManageUsers',
      label: 'Manage Users',
    });
    expect(explanation.verdicts[0].allowed).toBe(true);
    expect(queryAll.mock.calls.some(([, soql]) => String(soql).includes('PermissionsManageUsers FROM MutingPermissionSet'))).toBe(false);
  });

  it('explains a setup entity by the id that was picked', async () => {
    mockSoql({ ...groupResponses, 'FROM SetupEntityAccess': [{ ParentId: '0PS-profile', SetupEntityId: '01p-1' }] });
    const explanation = await explainAccessForUser(org, user, { type: 'apex-class', id: '01p-1', name: 'MyClass' });
    expect(explanation.outcomes).toEqual([{ label: 'Enabled', allowed: true }]);
    expect(queryAll.mock.calls.some(([, soql]) => String(soql).includes("SetupEntityId IN ('01p-1')"))).toBe(true);
  });

  it('reports a readable field as unusable when the object cannot be read', async () => {
    mockSoql({
      ...groupResponses,
      'FROM FieldPermissions': [{ ParentId: '0PS-profile', Field: 'Account.Rating', PermissionsRead: true, PermissionsEdit: false }],
    });
    describeSObject.mockResolvedValue({ data: { name: 'Account', fields: [{ name: 'Rating', permissionable: true }] } });
    const explanation = await explainAccessForUser(org, user, { type: 'field', sobject: 'Account', field: 'Account.Rating' });
    expect(explanation.outcomes).toEqual([
      { label: 'Read this field', allowed: false, reason: 'Granted, but unusable without Object: Read' },
      { label: 'Edit this field', allowed: false, reason: 'Not granted by the profile or any assigned permission set or group' },
    ]);
  });

  it('matches a field name regardless of case and canonicalizes it from the describe', async () => {
    mockSoql({
      ...groupResponses,
      'FROM FieldPermissions': [{ ParentId: '0PS-profile', Field: 'Account.Rating', PermissionsRead: true, PermissionsEdit: false }],
    });
    describeSObject.mockResolvedValue({
      data: { name: 'Account', fields: [{ name: 'Rating', permissionable: true }] },
    });
    const explanation = await explainAccessForUser(org, user, { type: 'field', sobject: 'account', field: 'account.rating' });
    expect(explanation.question).toEqual({ type: 'field', sobject: 'Account', field: 'Account.Rating' });
    expect(explanation.verdicts[0]).toMatchObject({ permission: 'Field: Read', allowed: true });
  });

  it('rejects a field that does not exist instead of reporting Denied', async () => {
    mockSoql(groupResponses);
    describeSObject.mockResolvedValue({ data: { name: 'Account', fields: [{ name: 'Rating', permissionable: true }] } });
    await expect(explainAccessForUser(org, user, { type: 'field', sobject: 'Account', field: 'Account.Nope' })).rejects.toThrow(
      'Could not find field "Nope" on Account',
    );
  });

  it('notes fields that are not governed by field-level security', async () => {
    mockSoql(groupResponses);
    describeSObject.mockResolvedValue({ data: { name: 'Account', fields: [{ name: 'Name', permissionable: false }] } });
    const explanation = await explainAccessForUser(org, user, { type: 'field', sobject: 'Account', field: 'Account.Name' });
    expect(explanation.caveats[0]).toContain('not governed by field-level security');
    expect(explanation.verdicts.map(({ permission }) => permission)).not.toContain('Field: Read');
    expect(explanation.outcomes.map(({ label }) => label)).toEqual(['Read this field', 'Edit this field']);
  });
});

describe('picker options', () => {
  beforeEach(() => {
    queryAll.mockReset();
    describeSObject.mockReset();
  });

  it('lists active users for a blank search and matches name, username, email or id otherwise', () => {
    expect(buildUserSearchSoql('  ')).toContain('WHERE IsActive = true');
    expect(buildUserSearchSoql("o'brien")).toContain("Email LIKE '%o\\'brien%'");
    expect(buildUserSearchSoql('005000000000001AAA')).toContain("OR Id = '005000000000001AAA'");
  });

  it('lists system permissions from the PermissionSet describe, sorted by label', async () => {
    describeSObject.mockResolvedValue({
      data: {
        fields: [
          { name: 'PermissionsViewSetup', label: 'View Setup', type: 'boolean' },
          { name: 'Name', label: 'Name', type: 'string' },
          { name: 'PermissionsApiEnabled', label: 'API Enabled', type: 'boolean' },
        ],
      },
    });
    expect(await loadSystemPermissionOptions(org)).toEqual([
      { id: 'PermissionsApiEnabled', label: 'API Enabled', apiName: 'PermissionsApiEnabled' },
      { id: 'PermissionsViewSetup', label: 'View Setup', apiName: 'PermissionsViewSetup' },
    ]);
  });

  it('lists setup entities with their namespace', async () => {
    mockSoql({ 'FROM CustomPermission': [{ Id: '0CP-1', DeveloperName: 'Can_Export', MasterLabel: 'Can Export', NamespacePrefix: 'ns' }] });
    expect(await loadSetupEntityOptions(org, 'custom-permission')).toEqual([
      { id: '0CP-1', label: 'Can Export', apiName: 'ns__Can_Export' },
    ]);
  });

  it('sorts setup entities by the namespaced name the picker shows', async () => {
    mockSoql({
      'FROM ApexClass': [
        { Id: '1', Name: 'ApexClassesSelector', NamespacePrefix: 'dlrs' },
        { Id: '2', Name: 'commonConstants', NamespacePrefix: null },
        { Id: '3', Name: 'ApexDifferences', NamespacePrefix: null },
      ],
    });
    const options = await loadSetupEntityOptions(org, 'apex-class');
    expect(options.map(({ label }) => label)).toEqual(['ApexDifferences', 'commonConstants', 'dlrs__ApexClassesSelector']);
  });
});
