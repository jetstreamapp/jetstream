import { ORG_INACTIVITY_EXPIRATION_DAYS } from '@jetstream/shared/utils';
import { SalesforceOrgUi } from '@jetstream/types';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { addDays } from 'date-fns';
import { OrgsCombobox } from '../OrgsCombobox';

function buildOrg(overrides: Partial<SalesforceOrgUi>): SalesforceOrgUi {
  return {
    uniqueId: '00D000000000001-005000000000001',
    label: 'john.smith@acme.com',
    username: 'john.smith@acme.com',
    orgName: 'ACME Corporation',
    organizationId: '00D000000000001',
    instanceUrl: 'https://acme.my.salesforce.com',
    filterText: '',
    accessToken: '',
    loginUrl: '',
    userId: '005000000000001',
    email: 'john.smith@acme.com',
    displayName: 'John Smith',
    ...overrides,
  } as SalesforceOrgUi;
}

const production = buildOrg({ uniqueId: 'prod', orgOrganizationType: 'Enterprise Edition' });
const uatSandbox = buildOrg({
  uniqueId: 'uat',
  label: 'UAT Sandbox',
  username: 'john.smith@acme.com.uat',
  organizationId: '00D000000000002',
  instanceUrl: 'https://acme--uat.sandbox.my.salesforce.com',
  orgIsSandbox: true,
});
const fullCopySandbox = buildOrg({
  uniqueId: 'fullcopy',
  label: 'Full Copy',
  username: 'john.smith@acme.com.fullcopy',
  orgIsSandbox: true,
});

const orgs = [production, uatSandbox, fullCopySandbox];

function renderOpen(selectedOrg: SalesforceOrgUi | null = null) {
  const onSelected = vi.fn();
  const result = render(<OrgsCombobox orgs={orgs} selectedOrg={selectedOrg} onSelected={onSelected} />);
  const input = result.container.querySelector('input') as HTMLInputElement;
  fireEvent.click(input);
  return { ...result, input, onSelected, listbox: result.container.querySelector('[role="listbox"]') as HTMLElement };
}

describe('OrgsCombobox', () => {
  it('shows the full username for every org rather than truncating it', () => {
    const { listbox } = renderOpen();
    // The suffix is the only thing distinguishing these orgs, so it must survive
    expect(within(listbox).getByText('john.smith@acme.com.uat')).toBeTruthy();
    expect(within(listbox).getByText('john.smith@acme.com.fullcopy')).toBeTruthy();
  });

  it('does not truncate usernames', () => {
    const { listbox } = renderOpen();
    expect(within(listbox).getByText('john.smith@acme.com.uat').className).not.toContain('slds-truncate');
  });

  it('tags each org with its type so sandboxes are distinguishable at a glance', () => {
    const { listbox } = renderOpen();
    expect(within(listbox).getAllByText('Sandbox')).toHaveLength(2);
    expect(within(listbox).getAllByText('Production')).toHaveLength(1);
  });

  it('lets the panel size itself independently of the input', () => {
    const { listbox } = renderOpen();
    const styles = getComputedStyle(listbox);
    expect(listbox.className).not.toContain('slds-dropdown_fluid');
    // 32rem, resolved by jsdom against the 16px default root font size.
    expect(styles.maxWidth).toBe('512px');
  });

  describe('search', () => {
    // The combobox debounces filter input, so assertions wait for the filtered list to settle
    async function search(term: string) {
      const { input, container } = renderOpen();
      // The combobox reads the filter off keyUp, not change
      fireEvent.change(input, { target: { value: term } });
      fireEvent.keyUp(input, { key: term.slice(-1) });
      const listbox = () => container.querySelector('[role="listbox"]') as HTMLElement;
      // The filter is debounced, so the default 1s waitFor runs out under a busy parallel test run
      await waitFor(() => expect(within(listbox()).queryAllByRole('option').length).toBeLessThan(orgs.length), { timeout: 5000 });
      return listbox();
    }

    it('matches on username even when the org has a custom label', async () => {
      const listbox = await search('fullcopy');
      expect(within(listbox).getByText('john.smith@acme.com.fullcopy')).toBeTruthy();
      expect(within(listbox).queryByText('john.smith@acme.com.uat')).toBeNull();
    });

    it('matches on label', async () => {
      const listbox = await search('UAT');
      expect(within(listbox).getByText('UAT Sandbox')).toBeTruthy();
      expect(within(listbox).queryByText('Full Copy')).toBeNull();
    });

    it('matches on instance url', async () => {
      const listbox = await search('--uat.sandbox');
      expect(within(listbox).getByText('UAT Sandbox')).toBeTruthy();
      expect(within(listbox).queryByText('Full Copy')).toBeNull();
    });

    it('matches on organization id', async () => {
      const listbox = await search('00D000000000002');
      expect(within(listbox).getByText('UAT Sandbox')).toBeTruthy();
      expect(within(listbox).queryByText('Full Copy')).toBeNull();
    });

    it('shows the empty state when nothing matches', async () => {
      const listbox = await search('nomatch.my.salesforce.com');
      expect(within(listbox).queryAllByRole('option')).toHaveLength(1);
      expect(within(listbox).getByText('There are no items for selection')).toBeTruthy();
    });
  });

  describe('connection status', () => {
    function lastUsedDaysAgo(daysAgo: number) {
      return addDays(new Date(), -daysAgo).toISOString();
    }

    function renderWithOrg(org: SalesforceOrgUi) {
      const result = render(<OrgsCombobox orgs={[org]} selectedOrg={org} onSelected={vi.fn()} />);
      const input = result.container.querySelector('input') as HTMLInputElement;
      fireEvent.click(input);
      return { ...result, input, listbox: result.container.querySelector('[role="listbox"]') as HTMLElement };
    }

    const expiringOrg = buildOrg({ uniqueId: 'expiring', lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS - 2) });
    const disconnectedOrg = buildOrg({ uniqueId: 'gone', lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS + 2) });

    it('says how long an expiring org has left', () => {
      const { listbox } = renderWithOrg(expiringOrg);
      expect(within(listbox).getByText('Ends in 2 days')).toBeTruthy();
    });

    it('says a disconnected org is disconnected', () => {
      const { listbox } = renderWithOrg(disconnectedOrg);
      expect(within(listbox).getByText('Disconnected')).toBeTruthy();
    });

    /**
     * An org inside the warning window still works, so painting the selector red both overstates the
     * problem and makes it indistinguishable from an org that has genuinely stopped working.
     */
    it('does not put the selector into an error state for an org that still works', () => {
      const { container } = renderWithOrg(expiringOrg);
      expect(container.querySelector('.slds-has-error')).toBeNull();
    });

    it('puts the selector into an error state once the org has actually disconnected', () => {
      const { container } = renderWithOrg(disconnectedOrg);
      expect(container.querySelector('.slds-has-error')).toBeTruthy();
    });

    it('keeps showing the org type alongside the status', () => {
      const { listbox } = renderWithOrg(buildOrg({ ...expiringOrg, orgIsSandbox: true }));
      expect(within(listbox).getByText('Sandbox')).toBeTruthy();
      expect(within(listbox).getByText('Ends in 2 days')).toBeTruthy();
    });

    it('says nothing about a healthy org', () => {
      const { listbox } = renderWithOrg(buildOrg({ uniqueId: 'healthy', lastActivityAt: lastUsedDaysAgo(1) }));
      expect(within(listbox).queryByText('Disconnected')).toBeNull();
      expect(within(listbox).queryByText(/^Ends/)).toBeNull();
    });
  });

  describe('all orgs option', () => {
    function renderWithAllOrgs(selectedOrg: SalesforceOrgUi | null = null) {
      const onSelected = vi.fn();
      const onSelectedAllOrgs = vi.fn();
      const result = render(
        <OrgsCombobox orgs={orgs} selectedOrg={selectedOrg} onSelected={onSelected} onSelectedAllOrgs={onSelectedAllOrgs} />,
      );
      const input = result.container.querySelector('input') as HTMLInputElement;
      return { ...result, input, onSelected, onSelectedAllOrgs };
    }

    it('is not shown unless opted in', () => {
      const { listbox } = renderOpen();
      expect(within(listbox).queryByText('All Orgs')).toBeNull();
    });

    it('is shown above the org list and reflects an empty selection', () => {
      const { input, container } = renderWithAllOrgs(null);
      expect(input.value).toBe('All Orgs');

      fireEvent.click(input);
      const listbox = container.querySelector('[role="listbox"]') as HTMLElement;
      const options = within(listbox).getAllByRole('option');
      expect(options[0].textContent).toContain('All Orgs');
      expect(options[0].getAttribute('aria-selected')).toBe('true');
    });

    it('calls onSelectedAllOrgs instead of onSelected when chosen', () => {
      const { input, container, onSelected, onSelectedAllOrgs } = renderWithAllOrgs(production);
      fireEvent.click(input);
      const listbox = container.querySelector('[role="listbox"]') as HTMLElement;
      fireEvent.click(within(listbox).getByText('All Orgs'));
      expect(onSelectedAllOrgs).toHaveBeenCalledTimes(1);
      expect(onSelected).not.toHaveBeenCalled();
    });
  });

  describe('manage orgs option', () => {
    it('is not shown unless opted in', () => {
      const { listbox } = renderOpen();
      expect(within(listbox).queryByText('Manage all orgs')).toBeNull();
    });

    it('is the last option and calls onManageOrgs instead of selecting an org', async () => {
      const onSelected = vi.fn();
      const onManageOrgs = vi.fn();
      const { container } = render(
        <OrgsCombobox orgs={orgs} selectedOrg={production} onSelected={onSelected} onManageOrgs={onManageOrgs} />,
      );
      const input = container.querySelector('input') as HTMLInputElement;
      fireEvent.click(input);
      const listbox = container.querySelector('[role="listbox"]') as HTMLElement;
      const options = within(listbox).getAllByRole('option');
      const manageOption = options[options.length - 1];
      expect(manageOption.textContent).toContain('Manage all orgs');

      fireEvent.click(manageOption);
      expect(onManageOrgs).toHaveBeenCalledTimes(1);
      expect(onSelected).not.toHaveBeenCalled();
      // The menu closes and the current org stays selected
      await waitFor(() => expect(input.value).toBe(production.label));
    });
  });
});
