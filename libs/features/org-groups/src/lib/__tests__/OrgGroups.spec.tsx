import { OrgGroup, OrgGroupWithOrgs, SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { atom, createStore, Provider } from 'jotai';
import { unwrap } from 'jotai/utils';
import ModalContainer from 'react-modal-promise';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const createOrgGroup = vi.fn();
const updateOrgGroup = vi.fn();
const deleteOrgGroup = vi.fn();
const deleteOrg = vi.fn();
const getOrgGroups = vi.fn();
const getOrgs = vi.fn();

// The real app-state module fetches app info, the profile and org groups at module load. These stubs mirror
// just the atoms the page touches, keeping the same unwrap() shape so the page's async updater writes resolve.
const orgGroupsAsyncState = atom<Promise<OrgGroup[]> | OrgGroup[]>([]);
const salesforceOrgsAsyncState = atom<Promise<SalesforceOrgUi[]> | SalesforceOrgUi[]>([]);

const activeOrgGroupState = atom<string | null>(null);

vi.doMock('@jetstream/ui/app-state', () => {
  const orgGroupsState = unwrap(orgGroupsAsyncState, (prev) => prev ?? []);
  const salesforceOrgsState = unwrap(salesforceOrgsAsyncState, (prev) => prev ?? []);
  const selectedOrgIdState = atom<string | null>(null);
  const orgGroupsWithOrgsSelector = atom(
    (get) => {
      const orgs = get(salesforceOrgsState);
      return get(orgGroupsState).map((group) => ({
        ...group,
        orgs: group.orgs.map(({ uniqueId }) => orgs.find((org) => org.uniqueId === uniqueId)).filter(Boolean),
      }));
    },
    (_get, set, newValue: OrgGroupWithOrgs[]) =>
      set(
        orgGroupsState,
        newValue.map((group) => ({ ...group, orgs: group.orgs.map(({ uniqueId }) => ({ uniqueId })) })),
      ),
  );
  return {
    fromAppState: {
      orgGroupsState,
      orgGroupsWithOrgsSelector,
      ActiveOrgGroupState: activeOrgGroupState,
      salesforceOrgsState,
      salesforceOrgsAsyncState,
      selectedOrgIdState,
      salesforceOrgsWithoutGroupSelector: atom((get) => get(salesforceOrgsState).filter((org) => !org.jetstreamOrganizationId)),
      selectedOrgStateWithoutPlaceholder: atom((get) => {
        const selectedOrgId = get(selectedOrgIdState);
        return get(salesforceOrgsState).find((org) => org.uniqueId === selectedOrgId);
      }),
    },
    getRecentlySelectedOrgForGroup: () => null,
    useCanPerformOperation: () => true,
  };
});

vi.doMock('@jetstream/ui-core', () => ({
  AddOrg: ({ label }: { label: string }) => <button type="button">{label}</button>,
  ConfirmPageChange: () => null,
  OrgInfoPopover: () => null,
  useOrgExpiration: () => ({ status: 'connected', expiryDate: null, daysUntilExpiration: null }),
  RefreshOrgsButton: ({ idleLabel }: { idleLabel: string }) => <button type="button">{idleLabel}</button>,
  RemoveOrgButton: () => null,
  useUpdateOrgs: () => ({
    actionInProgress: false,
    orgLoading: false,
    handleAddOrg: vi.fn(),
    handleRemoveOrg: vi.fn(),
    handleUpdateOrg: vi.fn(),
  }),
}));

vi.doMock('@jetstream/shared/data', () => ({
  addOrgToGroup: vi.fn(),
  checkOrgHealth: vi.fn(),
  createOrgGroup: (...args: unknown[]) => createOrgGroup(...args),
  deleteOrg: (...args: unknown[]) => deleteOrg(...args),
  deleteOrgGroup: (...args: unknown[]) => deleteOrgGroup(...args),
  deleteOrgGroupAndAllOrgs: vi.fn(),
  getOrgGroups: () => getOrgGroups(),
  getOrgs: () => getOrgs(),
  updateOrgGroup: (...args: unknown[]) => updateOrgGroup(...args),
}));

const { OrgGroups } = await import('../OrgGroups');

function buildGroup(overrides: Partial<OrgGroup> = {}): OrgGroup {
  return { id: 'group-1', name: 'Production', description: '', orgs: [], ...overrides } as OrgGroup;
}

function buildOrg(overrides: Partial<SalesforceOrgUi> = {}): SalesforceOrgUi {
  return {
    uniqueId: 'org-1',
    label: 'Acme Sandbox',
    username: 'admin@acme.com',
    organizationId: '00D000000000001',
    instanceUrl: 'https://acme.my.salesforce.com',
    jetstreamOrganizationId: null,
    ...overrides,
  } as SalesforceOrgUi;
}

function setup({ groups = [], orgs = [] }: { groups?: OrgGroup[]; orgs?: SalesforceOrgUi[] } = {}) {
  const store = createStore();
  store.set(orgGroupsAsyncState, groups);
  store.set(salesforceOrgsAsyncState, orgs);
  render(
    <Provider store={store}>
      <ModalContainer />
      <OrgGroups />
    </Provider>,
  );
  return { store };
}

function getCreateButton() {
  return screen.getByRole('button', { name: 'Create New Group' });
}

async function submitGroupName(name: string) {
  const nameInput = await screen.findByLabelText(/Group Name/);
  await waitFor(() => expect(document.activeElement).toBe(nameInput));
  await userEvent.clear(nameInput);
  await userEvent.type(nameInput, name);
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

describe('OrgGroups', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getOrgGroups.mockResolvedValue([]);
    getOrgs.mockResolvedValue([]);
  });

  describe('active group', () => {
    it('stays active when the group modal is closed', async () => {
      const { store } = setup({ groups: [buildGroup()] });
      act(() => store.set(activeOrgGroupState, 'group-1'));

      await userEvent.click(getCreateButton());
      const dialog = await screen.findByRole('dialog');
      await userEvent.click(within(dialog).getByText('Close', { selector: 'footer button' }));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(store.get(activeOrgGroupState)).toBe('group-1');
    });

    it.each([
      { deleted: 'the active group', activeGroupId: 'group-1', expected: null },
      { deleted: 'another group', activeGroupId: 'group-2', expected: 'group-2' },
    ])('is $expected after deleting $deleted', async ({ activeGroupId, expected }) => {
      deleteOrgGroup.mockResolvedValue(undefined);
      const { store } = setup({ groups: [buildGroup(), buildGroup({ id: 'group-2', name: 'Sandboxes' })] });
      act(() => store.set(activeOrgGroupState, activeGroupId));

      await userEvent.click(screen.getByRole('button', { name: 'More Actions - Production' }));
      await userEvent.click(screen.getByRole('menuitem', { name: 'Delete Group' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(screen.queryByTestId('org-group-card-Production')).toBeNull());
      expect(store.get(activeOrgGroupState)).toBe(expected);
    });
  });

  it('creates one group when the form is submitted twice', async () => {
    let finishCreate: (group: OrgGroup) => void = () => undefined;
    createOrgGroup.mockImplementation(() => new Promise((resolve) => (finishCreate = resolve)));
    setup();
    await userEvent.click(getCreateButton());
    const nameInput = await screen.findByLabelText(/Group Name/);
    await userEvent.type(nameInput, 'Sandboxes');

    const form = nameInput.closest('form') as HTMLFormElement;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });

    expect(createOrgGroup).toHaveBeenCalledTimes(1);
    await act(async () => finishCreate(buildGroup({ id: 'group-2', name: 'Sandboxes' })));
  });

  describe('focus management', () => {
    it('returns focus to "Create New Group" after a group is created through the modal', async () => {
      createOrgGroup.mockResolvedValue(buildGroup({ id: 'group-2', name: 'Sandboxes' }));
      setup();
      const createButton = getCreateButton();

      await userEvent.click(createButton);
      await submitGroupName('Sandboxes');

      expect(createOrgGroup).toHaveBeenCalledWith({ name: 'Sandboxes', description: '' });
      await screen.findByTestId('org-group-card-Sandboxes');
      await waitFor(() => expect(document.activeElement).toBe(createButton));
    });

    it("returns focus to the group's Edit button after the group is updated", async () => {
      const group = buildGroup();
      updateOrgGroup.mockResolvedValue({ ...group, name: 'Prod' });
      setup({ groups: [group] });
      const editButton = screen.getByRole('button', { name: 'Edit - Production' });

      await userEvent.click(editButton);
      await submitGroupName('Prod');

      expect(updateOrgGroup).toHaveBeenCalledWith('group-1', { name: 'Prod', description: '' });
      await screen.findByTestId('org-group-card-Prod');
      await waitFor(() => expect(document.activeElement).toBe(editButton));
    });

    it('moves focus to "Create New Group" after a group is deleted, since the group\'s own menu is gone', async () => {
      deleteOrgGroup.mockResolvedValue(undefined);
      setup({ groups: [buildGroup()] });

      await userEvent.click(screen.getByRole('button', { name: 'More Actions - Production' }));
      await userEvent.click(screen.getByRole('menuitem', { name: 'Delete Group' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(deleteOrgGroup).toHaveBeenCalledWith('group-1'));
      await waitFor(() => expect(screen.queryByTestId('org-group-card-Production')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(getCreateButton()));
    });

    it('moves focus to "Create New Group" after the last org is deleted, since the org actions menu unmounts with it', async () => {
      deleteOrg.mockResolvedValue(undefined);
      setup({ orgs: [buildOrg()] });

      await userEvent.click(screen.getByRole('button', { name: 'Salesforce org actions' }));
      await userEvent.click(screen.getByRole('menuitem', { name: 'Delete Salesforce Orgs' }));
      await userEvent.click(await screen.findByLabelText('Select All'));
      // Two presses: the first swaps the label to "Are you sure?", the second deletes
      await userEvent.click(screen.getByRole('button', { name: 'Delete 1 Org' }));
      await userEvent.click(screen.getByRole('button', { name: 'Are you sure?' }));

      await waitFor(() => expect(deleteOrg).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Salesforce org actions' })).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(getCreateButton()));
    });
  });
});
