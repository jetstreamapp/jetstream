import { Maybe, OrgGroup, SalesforceOrgUi } from '@jetstream/types';
import { render } from '@testing-library/react';
import { atom, createStore, Provider } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const groupedOrg = { uniqueId: 'org-in-group', jetstreamOrganizationId: 'group-1' } as SalesforceOrgUi;
const ungroupedOrg = { uniqueId: 'org-no-group', jetstreamOrganizationId: null } as SalesforceOrgUi;
const orgInMissingGroup = { uniqueId: 'org-missing-group', jetstreamOrganizationId: 'unloaded-group' } as SalesforceOrgUi;

const salesforceOrgsState = atom<SalesforceOrgUi[]>([groupedOrg, ungroupedOrg, orgInMissingGroup]);
const selectedOrgIdState = atom<Maybe<string>>(null);
const selectedOrgStateWithoutPlaceholder = atom((get) =>
  get(salesforceOrgsState).find(({ uniqueId }) => uniqueId === get(selectedOrgIdState)),
);
const orgGroupsResolvedState = atom<OrgGroup[] | undefined>(undefined);
const baseActiveOrgGroupState = atom<Maybe<string>>(null);
// In the app every write persists to session + local storage, so the spy lets tests assert no needless writes
const setActiveOrgGroupSpy = vi.fn();
const ActiveOrgGroupState = atom(
  (get) => get(baseActiveOrgGroupState),
  (_get, set, newValue: Maybe<string>) => {
    setActiveOrgGroupSpy(newValue);
    set(baseActiveOrgGroupState, newValue);
  },
);

const setItemInLocalStorage = vi.fn();
const setItemInSessionStorage = vi.fn();
vi.doMock('@jetstream/shared/ui-utils', () => ({
  setItemInLocalStorage,
  setItemInSessionStorage,
}));

vi.doMock('@jetstream/ui/app-state', () => ({
  ActiveOrgGroupState,
  orgGroupsResolvedState,
  selectedOrgIdState,
  selectedOrgStateWithoutPlaceholder,
  STORAGE_KEYS: { SELECTED_ORG_STORAGE_KEY: 'SELECTED_ORG' },
}));

const { OrgPersistence } = await import('../OrgPersistence');

const groups = [
  { id: 'group-1', orgs: [{ uniqueId: groupedOrg.uniqueId }] },
  { id: 'group-2', orgs: [] },
] as unknown as OrgGroup[];

function renderWithState({
  selectedOrgId,
  activeGroupId,
  orgGroups,
}: {
  selectedOrgId: Maybe<string>;
  activeGroupId: Maybe<string>;
  orgGroups: OrgGroup[] | undefined;
}) {
  const store = createStore();
  store.set(selectedOrgIdState, selectedOrgId);
  store.set(baseActiveOrgGroupState, activeGroupId);
  store.set(orgGroupsResolvedState, orgGroups);
  render(
    <Provider store={store}>
      <OrgPersistence />
    </Provider>,
  );
  return store;
}

describe('OrgPersistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('selects the group of the selected org when no group is active', () => {
    const store = renderWithState({ selectedOrgId: groupedOrg.uniqueId, activeGroupId: null, orgGroups: groups });
    expect(store.get(ActiveOrgGroupState)).toBe('group-1');
  });

  it('clears the active group when the selected org has no group', () => {
    const store = renderWithState({ selectedOrgId: ungroupedOrg.uniqueId, activeGroupId: 'group-1', orgGroups: groups });
    expect(store.get(ActiveOrgGroupState)).toBeNull();
  });

  it('leaves a matching group alone', () => {
    const store = renderWithState({ selectedOrgId: groupedOrg.uniqueId, activeGroupId: 'group-1', orgGroups: groups });
    expect(store.get(ActiveOrgGroupState)).toBe('group-1');
    expect(setActiveOrgGroupSpy).not.toHaveBeenCalled();
  });

  it('switches to the group of the selected org when a different group is active', () => {
    const store = renderWithState({ selectedOrgId: groupedOrg.uniqueId, activeGroupId: 'group-2', orgGroups: groups });
    expect(store.get(ActiveOrgGroupState)).toBe('group-1');
  });

  /** The group list can be stale or empty after a failed fetch - "no group" would filter the selected org out of the list */
  it('uses the group of the selected org even when that group has not loaded', () => {
    const store = renderWithState({ selectedOrgId: orgInMissingGroup.uniqueId, activeGroupId: 'group-1', orgGroups: groups });
    expect(store.get(ActiveOrgGroupState)).toBe('unloaded-group');
  });

  it('does nothing until org groups have loaded', () => {
    const store = renderWithState({ selectedOrgId: groupedOrg.uniqueId, activeGroupId: null, orgGroups: undefined });
    expect(store.get(ActiveOrgGroupState)).toBeNull();
  });

  it('resets a group that no longer exists when no org is selected', () => {
    const store = renderWithState({ selectedOrgId: null, activeGroupId: 'deleted-group', orgGroups: groups });
    expect(store.get(ActiveOrgGroupState)).toBeNull();
  });

  it('keeps an existing group when no org is selected', () => {
    const store = renderWithState({ selectedOrgId: null, activeGroupId: 'group-1', orgGroups: groups });
    expect(store.get(ActiveOrgGroupState)).toBe('group-1');
  });

  it('persists the selected org to session and local storage', () => {
    renderWithState({ selectedOrgId: groupedOrg.uniqueId, activeGroupId: 'group-1', orgGroups: groups });
    expect(setItemInSessionStorage).toHaveBeenCalledWith('SELECTED_ORG', btoa(groupedOrg.uniqueId));
    expect(setItemInLocalStorage).toHaveBeenCalledWith('SELECTED_ORG', btoa(groupedOrg.uniqueId));
  });

  /** Otherwise a reload restores the previous org and the group sync switches the group back to it */
  it('records a deselected org for this tab only', () => {
    renderWithState({ selectedOrgId: null, activeGroupId: 'group-2', orgGroups: groups });
    expect(setItemInSessionStorage).toHaveBeenCalledWith('SELECTED_ORG', '');
    expect(setItemInLocalStorage).not.toHaveBeenCalled();
  });
});
