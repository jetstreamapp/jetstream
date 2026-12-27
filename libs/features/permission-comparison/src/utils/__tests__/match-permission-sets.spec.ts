import type { PermissionSetRecord } from '@jetstream/types';
import { matchPermissionSets } from '../match-permission-sets';

vi.mock('@jetstream/feature/manage-permissions', () => ({
  getQualifiedApiName: (name: string, namespacePrefix: string | null) => (namespacePrefix ? `${namespacePrefix}__${name}` : name),
}));
vi.mock('@jetstream/shared/data', () => ({ queryAll: vi.fn() }));

function profile(id: string, name: string): PermissionSetRecord {
  return {
    Id: id,
    Name: `X${id}`,
    Label: `X${id}`,
    Type: 'Profile',
    IsCustom: false,
    IsOwnedByProfile: true,
    NamespacePrefix: null,
    ProfileId: `00e${id}`,
    Profile: { Id: `00e${id}`, Name: name, UserType: 'Standard' },
  } as unknown as PermissionSetRecord;
}

function permissionSet(id: string, name: string, overrides: Partial<PermissionSetRecord> = {}): PermissionSetRecord {
  return {
    Id: id,
    Name: name,
    Label: `${name} Label`,
    Type: 'Regular',
    IsCustom: true,
    IsOwnedByProfile: false,
    NamespacePrefix: null,
    ProfileId: null,
    ...overrides,
  } as unknown as PermissionSetRecord;
}

describe('matchPermissionSets', () => {
  it('pairs profiles by profile name and permission sets by api name, never by id', () => {
    const result = matchPermissionSets(
      [profile('s1', 'System Administrator'), permissionSet('s2', 'Sales_Ops')],
      [permissionSet('t2', 'Sales_Ops'), profile('t1', 'System Administrator')],
      null,
    );

    expect(result.matched.map(({ type, label, source, target }) => ({ type, label, source: source.Id, target: target.Id }))).toEqual([
      { type: 'Profile', label: 'System Administrator', source: 's1', target: 't1' },
      { type: 'PermissionSet', label: 'Sales_Ops Label', source: 's2', target: 't2' },
    ]);
    expect(result.sourceOnly).toEqual([]);
    expect(result.targetOnly).toEqual([]);
  });

  it('reports profiles and permission sets that exist in only one org', () => {
    const result = matchPermissionSets(
      [profile('s1', 'Sales User'), permissionSet('s2', 'Only_In_Source')],
      [profile('t1', 'Support User'), permissionSet('t2', 'Only_In_Target')],
      null,
    );

    expect(result.matched).toEqual([]);
    expect(result.sourceOnly.map(({ name }) => name)).toEqual(['Sales User', 'Only_In_Source']);
    expect(result.targetOnly.map(({ name }) => name)).toEqual(['Support User', 'Only_In_Target']);
  });

  it('does not pair a profile with a permission set of the same name', () => {
    const result = matchPermissionSets([profile('s1', 'Sales')], [permissionSet('t1', 'Sales')], null);

    expect(result.matched).toEqual([]);
    expect(result.sourceOnly).toHaveLength(1);
    expect(result.targetOnly).toHaveLength(1);
  });

  it('keeps permission sets with the same api name in different namespaces apart', () => {
    const result = matchPermissionSets(
      [permissionSet('s1', 'Admin', { NamespacePrefix: 'pkgA' })],
      [permissionSet('t1', 'Admin', { NamespacePrefix: 'pkgB' }), permissionSet('t2', 'Admin', { NamespacePrefix: 'pkgA' })],
      null,
    );

    expect(result.matched.map(({ name, target }) => ({ name, target: target.Id }))).toEqual([{ name: 'pkgA__Admin', target: 't2' }]);
    expect(result.targetOnly.map(({ name }) => name)).toEqual(['pkgB__Admin']);
  });

  it('marks managed and Salesforce standard permission sets in the target as read-only', () => {
    const result = matchPermissionSets(
      [
        permissionSet('s1', 'Managed', { NamespacePrefix: 'pkg' }),
        permissionSet('s2', 'Standard_One', { Type: 'Standard' }),
        permissionSet('s3', 'Own_Namespace', { NamespacePrefix: 'acme' }),
      ],
      [
        permissionSet('t1', 'Managed', { NamespacePrefix: 'pkg' }),
        permissionSet('t2', 'Standard_One', { Type: 'Standard' }),
        permissionSet('t3', 'Own_Namespace', { NamespacePrefix: 'acme' }),
      ],
      'acme',
    );

    const readOnlyByName = Object.fromEntries(result.matched.map(({ name, targetReadOnlyReason }) => [name, !!targetReadOnlyReason]));
    expect(readOnlyByName).toEqual({ pkg__Managed: true, Standard_One: true, acme__Own_Namespace: false });
  });

  it('never pairs a name that is used more than once in either org', () => {
    const result = matchPermissionSets(
      [profile('s1', 'Authenticated Website'), profile('s2', 'Authenticated Website'), profile('s3', 'Sales User')],
      [profile('t1', 'Authenticated Website'), profile('t2', 'Sales User'), profile('t3', 'Sales User')],
      null,
    );

    expect(result.matched).toEqual([]);
    expect(result.sourceOnly).toEqual([]);
    expect(result.targetOnly).toEqual([]);
    expect(result.ambiguous.map(({ label, sourceCount, targetCount }) => ({ label, sourceCount, targetCount }))).toEqual([
      { label: 'Authenticated Website', sourceCount: 2, targetCount: 1 },
      { label: 'Sales User', sourceCount: 1, targetCount: 2 },
    ]);
  });

  it('only locks the system permissions of a standard profile', () => {
    const customProfile = { ...profile('t2', 'Custom'), IsCustom: true } as PermissionSetRecord;
    const { matched } = matchPermissionSets(
      [profile('s1', 'Standard User'), profile('s2', 'Custom')],
      [profile('t1', 'Standard User'), customProfile],
      null,
    );

    expect(
      matched.map(({ label, targetReadOnlyReason, targetSystemPermissionsReadOnlyReason }) => ({
        label,
        readOnly: !!targetReadOnlyReason,
        systemReadOnly: !!targetSystemPermissionsReadOnlyReason,
      })),
    ).toEqual([
      { label: 'Custom', readOnly: false, systemReadOnly: false },
      { label: 'Standard User', readOnly: false, systemReadOnly: true },
    ]);
  });

  it('skips profiles whose name is hidden by profile filtering', () => {
    const hiddenProfile = { ...profile('s1', 'Hidden'), Profile: null } as unknown as PermissionSetRecord;

    const result = matchPermissionSets([hiddenProfile], [profile('t1', 'Hidden')], null);

    expect(result.matched).toEqual([]);
    expect(result.sourceOnly).toEqual([]);
    expect(result.targetOnly.map(({ name }) => name)).toEqual(['Hidden']);
  });
});
