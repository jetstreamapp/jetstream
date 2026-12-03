import { PermissionSetRecord } from '@jetstream/types';
import { getProfileAndPermissionSetListItems } from '../hooks/useProfilesAndPermSets';
import { getPermissionSetPortableItem, getProfilePortableItem } from '../selection-set-portable-items';

function permissionSet(overrides: Partial<PermissionSetRecord>): PermissionSetRecord {
  return {
    attributes: { type: 'PermissionSet', url: '' },
    Id: '0PS000000000001',
    Name: 'Test',
    Label: 'Test',
    Type: 'Regular',
    IsCustom: true,
    IsOwnedByProfile: false,
    NamespacePrefix: null,
    ProfileId: null,
    ...overrides,
  };
}

function profilePermissionSet(id: string, profileName: string): PermissionSetRecord {
  return permissionSet({
    Id: `0PS${id}`,
    Name: `X00e${id}`,
    Label: `00e${id}`,
    Type: 'Profile',
    IsOwnedByProfile: true,
    ProfileId: `00e${id}`,
    Profile: { attributes: { type: 'Profile', url: '' }, Id: `00e${id}`, Name: profileName, UserType: 'Standard' },
  } as Partial<PermissionSetRecord>);
}

describe('selection set portable items', () => {
  it('keys a profile by its name, so the same profile matches in another org', () => {
    const prod = getProfileAndPermissionSetListItems([profilePermissionSet('PROD1', 'System Administrator')], null);
    const sandbox = getProfileAndPermissionSetListItems([profilePermissionSet('SBX1', 'System Administrator')], null);

    expect(prod.profiles[0].id).not.toBe(sandbox.profiles[0].id);
    expect(getProfilePortableItem(prod.profiles[0])).toEqual({ key: 'System Administrator', label: 'System Administrator' });
    expect(getProfilePortableItem(sandbox.profiles[0])).toEqual(getProfilePortableItem(prod.profiles[0]));
  });

  it('keys a permission set by its API name, not its label or id', () => {
    const { permissionSets } = getProfileAndPermissionSetListItems(
      [permissionSet({ Id: '0PS000000000009', Name: 'Billing_Admin', Label: 'Billing Admin' })],
      null,
    );
    expect(getPermissionSetPortableItem(permissionSets[0])).toEqual({ key: 'Billing_Admin', label: 'Billing Admin' });
  });

  it('qualifies a namespaced permission set, so it never matches an unpackaged one with the same name', () => {
    const { permissionSets, managedPermissionSets } = getProfileAndPermissionSetListItems(
      [
        permissionSet({ Id: '0PS000000000001', Name: 'Admin', Label: 'Admin' }),
        permissionSet({ Id: '0PS000000000002', Name: 'Admin', Label: 'Admin', NamespacePrefix: 'acme', IsCustom: false }),
        // The org's own namespace is listed with the editable permission sets, but is still namespaced
        permissionSet({ Id: '0PS000000000003', Name: 'Ops', Label: 'Ops', NamespacePrefix: 'myns' }),
      ],
      'myns',
    );

    expect(permissionSets.map(getPermissionSetPortableItem).map(({ key }) => key)).toEqual(['Admin', 'myns__Ops']);
    expect(managedPermissionSets.map(getPermissionSetPortableItem).map(({ key }) => key)).toEqual(['acme__Admin']);
  });
});
