import type { AccessSource, UserAccessSnapshot } from '../access-explainer.types';
import { explainUserAccess, getQuestionCaveats } from '../explain-user-access';
import { getAllSourceIds, resolveUserPermission } from '../resolve-user-access';

const profile: AccessSource = { id: '0PS-profile', label: 'Standard User', kind: 'profile' };
const directSet: AccessSource = { id: '0PS-direct', label: 'Sales Extras', kind: 'permission-set' };
const memberA: AccessSource = { id: '0PS-a', label: 'Member A', kind: 'permission-set' };
const memberB: AccessSource = { id: '0PS-b', label: 'Member B', kind: 'permission-set' };
const muting: AccessSource = { id: '0QM-mute', label: 'Mute Delete', kind: 'muting-permission-set' };

const snapshot: UserAccessSnapshot = {
  directSources: [profile, directSet],
  groups: [{ id: '0PG-1', label: 'Sales Group', members: [memberA, memberB], mutingSets: [muting] }],
};

const emptyRows = { objectPermissions: [], fieldPermissions: [], permissionSets: [], setupEntityAccess: [] };

describe('resolveUserPermission', () => {
  it('denies when nothing grants the permission', () => {
    const verdict = resolveUserPermission(snapshot, 'Read', () => false);
    expect(verdict).toEqual({ permission: 'Read', allowed: false, grants: [] });
  });

  it('allows through a direct source', () => {
    const verdict = resolveUserPermission(snapshot, 'Read', (id) => id === profile.id);
    expect(verdict.allowed).toBe(true);
    expect(verdict.grants).toHaveLength(1);
    expect(verdict.grants[0].viaGroup).toBeUndefined();
  });

  it('mutes a group member grant when a muting set in the same group carries the permission', () => {
    const verdict = resolveUserPermission(snapshot, 'Delete', (id) => id === memberA.id || id === muting.id);
    expect(verdict.allowed).toBe(false);
    expect(verdict.grants[0]).toMatchObject({ effective: false, viaGroup: { id: '0PG-1' }, mutedBy: [muting] });
  });

  it('keeps access when the muted permission is also granted directly', () => {
    const verdict = resolveUserPermission(snapshot, 'Delete', (id) => [memberA.id, muting.id, profile.id].includes(id));
    expect(verdict.allowed).toBe(true);
    expect(verdict.grants.map(({ effective }) => effective).sort()).toEqual([false, true]);
  });

  it('does not let a muting set affect another group', () => {
    const twoGroups: UserAccessSnapshot = {
      directSources: [],
      groups: [
        { id: 'g1', label: 'G1', members: [memberA], mutingSets: [muting] },
        { id: 'g2', label: 'G2', members: [memberA], mutingSets: [] },
      ],
    };
    const verdict = resolveUserPermission(twoGroups, 'Delete', (id) => id === memberA.id || id === muting.id);
    expect(verdict.allowed).toBe(true);
    expect(verdict.grants.find(({ viaGroup }) => viaGroup?.id === 'g1')?.effective).toBe(false);
  });

  it('collects every source id once', () => {
    expect(getAllSourceIds(snapshot).sort()).toEqual([profile.id, directSet.id, memberA.id, memberB.id, muting.id].sort());
  });
});

describe('explainUserAccess', () => {
  it('reports object permissions and attributes Modify All Data as an override', () => {
    const { verdicts } = explainUserAccess(
      snapshot,
      { type: 'object', sobject: 'Account' },
      {
        ...emptyRows,
        objectPermissions: [{ ParentId: profile.id, PermissionsRead: true, PermissionsEdit: false }],
        permissionSets: [{ Id: directSet.id, PermissionsModifyAllData: true, PermissionsViewAllData: false }],
      },
    );
    const byName = Object.fromEntries(verdicts.map((verdict) => [verdict.permission, verdict]));
    expect(byName['Read'].grants).toHaveLength(2);
    expect(byName['Edit'].allowed).toBe(true);
    expect(byName['Edit'].grants[0].overriddenBy).toBe('Modify All Data');
    expect(byName['Create'].grants[0].source).toEqual(directSet);
  });

  it('leaves out View All / Modify All Records on objects that do not support them', () => {
    const { verdicts } = explainUserAccess(snapshot, { type: 'object', sobject: 'Product2' }, emptyRows);
    expect(verdicts.map(({ permission }) => permission)).toEqual(['Read', 'Create', 'Edit', 'Delete', 'View All Fields']);
    expect(getQuestionCaveats({ type: 'object', sobject: 'Product2' }).some((caveat) => caveat.includes('Product2'))).toBe(true);
    expect(getQuestionCaveats({ type: 'object', sobject: 'Account' }).some((caveat) => caveat.includes('Modify All Records'))).toBe(false);
  });

  it('resolves field access with the object prerequisites', () => {
    const { verdicts } = explainUserAccess(
      snapshot,
      { type: 'field', sobject: 'Account', field: 'Account.Rating' },
      {
        ...emptyRows,
        fieldPermissions: [{ ParentId: memberA.id, PermissionsRead: true, PermissionsEdit: true }],
        objectPermissions: [{ ParentId: memberA.id, PermissionsRead: true, PermissionsEdit: false }],
      },
    );
    expect(verdicts.map(({ permission, allowed }) => [permission, allowed])).toEqual([
      ['Field: Read', true],
      ['Field: Edit', true],
      ['Object: Read', true],
      ['Object: Edit', false],
    ]);
  });

  it('resolves a muted Apex class', () => {
    const { verdicts } = explainUserAccess(
      snapshot,
      { type: 'apex-class', id: '01p-foo', name: 'Foo' },
      { ...emptyRows, setupEntityAccess: [{ ParentId: memberB.id }, { ParentId: muting.id }] },
    );
    expect(verdicts[0].allowed).toBe(false);
    expect(verdicts[0].grants[0].mutedBy).toEqual([muting]);
  });

  it('grants every Visualforce page through Customize Application', () => {
    const { verdicts } = explainUserAccess(
      snapshot,
      { type: 'visualforce-page', id: '066-foo', name: 'Foo' },
      { ...emptyRows, permissionSets: [{ Id: directSet.id, PermissionsCustomizeApplication: true }] },
    );
    expect(verdicts[0].allowed).toBe(true);
    expect(verdicts[0].grants[0]).toMatchObject({ source: directSet, overriddenBy: 'Customize Application' });
  });

  it('resolves a system permission', () => {
    const { verdicts } = explainUserAccess(
      snapshot,
      { type: 'system-permission', permissionField: 'PermissionsApiEnabled', label: 'API Enabled' },
      {
        ...emptyRows,
        permissionSets: [
          { Id: profile.id, PermissionsApiEnabled: true },
          { Id: directSet.id, PermissionsApiEnabled: false },
        ],
      },
    );
    expect(verdicts[0].allowed).toBe(true);
    expect(verdicts[0].grants).toHaveLength(1);
  });

  it('grants field read through View All Fields on the object', () => {
    const { verdicts } = explainUserAccess(
      snapshot,
      { type: 'field', sobject: 'Account', field: 'Account.Rating' },
      { ...emptyRows, objectPermissions: [{ ParentId: profile.id, PermissionsRead: true, PermissionsViewAllFields: true }] },
    );
    expect(verdicts[0]).toMatchObject({ permission: 'Field: Read', allowed: true });
    expect(verdicts[0].grants[0].overriddenBy).toBe('View All Fields');
    expect(verdicts[1]).toMatchObject({ permission: 'Field: Edit', allowed: false });
  });

  it('mutes a system permission carried by a muting set in the same group', () => {
    const { verdicts } = explainUserAccess(
      snapshot,
      { type: 'system-permission', permissionField: 'PermissionsManageUsers', label: 'Manage Users' },
      {
        ...emptyRows,
        permissionSets: [
          { Id: memberA.id, PermissionsManageUsers: true },
          { Id: muting.id, PermissionsManageUsers: true },
        ],
      },
    );
    expect(verdicts[0].allowed).toBe(false);
    expect(verdicts[0].grants[0].mutedBy).toEqual([muting]);
  });

  it('folds the object prerequisites into the field outcomes', () => {
    const { outcomes } = explainUserAccess(
      snapshot,
      { type: 'field', sobject: 'Account', field: 'Account.Rating' },
      {
        ...emptyRows,
        fieldPermissions: [{ ParentId: memberA.id, PermissionsRead: true, PermissionsEdit: true }],
        objectPermissions: [{ ParentId: memberA.id, PermissionsRead: true, PermissionsEdit: false }],
      },
    );
    expect(outcomes).toEqual([
      { label: 'Read this field', allowed: true },
      { label: 'Edit this field', allowed: false, reason: 'Granted, but unusable without Object: Edit' },
    ]);
  });

  it('only reports the object permissions for a field outside field-level security', () => {
    const { verdicts, outcomes } = explainUserAccess(
      snapshot,
      { type: 'field', sobject: 'Account', field: 'Account.Name' },
      { ...emptyRows, objectPermissions: [{ ParentId: profile.id, PermissionsRead: true, PermissionsEdit: false }] },
      { hasFieldLevelSecurity: false },
    );
    expect(verdicts.map(({ permission }) => permission)).toEqual(['Object: Read', 'Object: Edit']);
    expect(outcomes.map(({ label, allowed }) => [label, allowed])).toEqual([
      ['Read this field', true],
      ['Edit this field', false],
    ]);
  });
});

describe('session-based permission sets', () => {
  const sessionSet: AccessSource = { id: '0PS-session', label: 'Elevated', kind: 'permission-set', requiresSessionActivation: true };

  it('lists a session-based grant but does not count it as access', () => {
    const sessionSnapshot: UserAccessSnapshot = { directSources: [profile, sessionSet], groups: [] };
    const { verdicts, outcomes } = explainUserAccess(
      sessionSnapshot,
      { type: 'system-permission', permissionField: 'PermissionsManageUsers', label: 'Manage Users' },
      { ...emptyRows, permissionSets: [{ Id: sessionSet.id, PermissionsManageUsers: true }] },
    );
    expect(verdicts[0]).toMatchObject({
      allowed: false,
      grants: [{ source: sessionSet, effective: true, requiresSessionActivation: true }],
    });
    expect(outcomes[0].reason).toContain('session-based');
  });

  it('treats every member of a session-based group as needing activation', () => {
    const sessionGroupSnapshot: UserAccessSnapshot = {
      directSources: [],
      groups: [{ id: '0PG-s', label: 'Session Group', members: [memberA], mutingSets: [], requiresSessionActivation: true }],
    };
    const verdict = resolveUserPermission(sessionGroupSnapshot, 'Read', (id) => id === memberA.id);
    expect(verdict.allowed).toBe(false);
    expect(verdict.grants[0].requiresSessionActivation).toBe(true);
  });

  it('still allows access when a regular source also grants it', () => {
    const verdict = resolveUserPermission({ directSources: [profile, sessionSet], groups: [] }, 'Read', () => true);
    expect(verdict.allowed).toBe(true);
  });
});
