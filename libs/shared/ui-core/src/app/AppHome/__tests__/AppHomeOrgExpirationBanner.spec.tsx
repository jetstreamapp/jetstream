import { AddOrgHandlerFn, SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { subDays } from 'date-fns';
import { atom, getDefaultStore } from 'jotai';
import ModalContainer from 'react-modal-promise';
import { MemoryRouter } from 'react-router';
import { createRef, RefObject } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

function buildOrg(id: number, daysSinceActivity: number, overrides: Partial<SalesforceOrgUi> = {}): SalesforceOrgUi {
  return {
    uniqueId: `00D00000000000${id}-005000000000001`,
    label: `Org ${id}`,
    username: `user${id}@acme.com`,
    orgName: 'ACME Corporation',
    organizationId: `00D00000000000${id}`,
    instanceUrl: `https://acme${id}.my.salesforce.com`,
    userId: '005000000000001',
    email: `user${id}@acme.com`,
    lastActivityAt: subDays(new Date(), daysSinceActivity).toISOString(),
    ...overrides,
  } as SalesforceOrgUi;
}

const connectedOrg = buildOrg(1, 1);
const expiringOrg = buildOrg(2, 25);
const disconnectedOrg = buildOrg(3, 40, { jetstreamOrganizationId: 'group-1' });

const salesforceOrgsState = atom<SalesforceOrgUi[]>([]);
const refreshOrgs = vi.fn();
const handleAddOrg = vi.fn();
const handleRemoveOrg = vi.fn(async () => true);

vi.doMock('@jetstream/ui/app-state', () => ({
  applicationCookieState: atom({ serverUrl: 'https://test.getjetstream.app' }),
  fromAppState: {
    salesforceOrgsState,
    applicationCookieState: atom({ serverUrl: 'https://test.getjetstream.app' }),
  },
}));

vi.doMock('@jetstream/shared/ui-utils', () => ({
  addOrg: vi.fn(),
}));

vi.doMock('../../../orgs/OrgLabelBadge', () => ({ OrgLabelBadge: ({ org }: { org: SalesforceOrgUi }) => <span>{org.label}</span> }));

vi.doMock('../../../orgs/useRefreshOrgConnections', () => ({
  useRefreshOrgConnections: () => ({ refreshOrgs, isRefreshing: false, completedCount: 0, totalCount: 0 }),
}));

vi.doMock('../../../orgs/useUpdateOrgs', () => ({
  useUpdateOrgs: () => ({ handleAddOrg, handleRemoveOrg }),
}));

const { AppHomeOrgExpirationBanner } = await import('../AppHomeOrgExpirationBanner');

function renderBanner(
  orgs: SalesforceOrgUi[],
  {
    onAddOrgHandlerFn,
    canManageConnections = true,
    fallbackFocusRef,
  }: { onAddOrgHandlerFn?: AddOrgHandlerFn; canManageConnections?: boolean; fallbackFocusRef?: RefObject<HTMLDivElement | null> } = {},
) {
  getDefaultStore().set(salesforceOrgsState, orgs);
  return render(
    <MemoryRouter>
      <div ref={fallbackFocusRef} tabIndex={-1} data-testid="fallback-focus" />
      <AppHomeOrgExpirationBanner
        canManageConnections={canManageConnections}
        fallbackFocusRef={fallbackFocusRef}
        onAddOrgHandlerFn={onAddOrgHandlerFn}
      />
      <ModalContainer />
    </MemoryRouter>,
  );
}

describe('AppHomeOrgExpirationBanner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders nothing when every org is connected', () => {
    renderBanner([connectedOrg]);
    expect(screen.queryByTestId('org-expiration-banner')).toBeNull();
  });

  it('refreshes only the orgs inside the warning window', () => {
    renderBanner([connectedOrg, expiringOrg]);

    fireEvent.click(screen.getByRole('button', { name: /Refresh 1 org/ }));

    expect(refreshOrgs).toHaveBeenCalledWith([expiringOrg]);
  });

  it('reconnects a disconnected org without asking for a login url, keeping its org group', () => {
    const onAddOrgHandlerFn = vi.fn<AddOrgHandlerFn>();
    renderBanner([disconnectedOrg], { onAddOrgHandlerFn });

    fireEvent.click(screen.getByRole('button', { name: `Reconnect ${disconnectedOrg.label}` }));

    expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
      {
        serverUrl: 'https://test.getjetstream.app',
        loginUrl: 'https://acme3.my.salesforce.com',
        orgGroupId: 'group-1',
        loginHint: disconnectedOrg.username,
      },
      expect.any(Function),
    );

    const [, onReconnected] = onAddOrgHandlerFn.mock.calls[0];
    onReconnected(disconnectedOrg);
    // Reconnecting from the home page should not switch the user away from the org they are working in
    expect(handleAddOrg).toHaveBeenCalledWith(disconnectedOrg, false);
  });

  it('removes a disconnected org after confirmation', async () => {
    renderBanner([disconnectedOrg]);

    fireEvent.click(screen.getByRole('button', { name: `Remove ${disconnectedOrg.label}` }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Org' }));

    await waitFor(() => expect(handleRemoveOrg).toHaveBeenCalledWith(disconnectedOrg));
  });

  it('caps the disconnected list and links to the rest', () => {
    const disconnectedOrgs = Array.from({ length: 7 }, (_, i) => buildOrg(i + 1, 40));
    renderBanner(disconnectedOrgs);

    expect(screen.getAllByRole('button', { name: /^Reconnect / })).toHaveLength(5);
    expect(screen.getByRole('link', { name: 'View 2 more disconnected orgs' })).toBeTruthy();
  });

  it('shows the message without actions where Jetstream is tied to a single org', () => {
    renderBanner([expiringOrg, disconnectedOrg], { canManageConnections: false });

    expect(screen.getByTestId('org-expiration-banner').textContent).toContain('1 org has disconnected and 1 org will disconnect soon');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('moves focus to the manage orgs link when the control the user activated is resolved away', () => {
    renderBanner([expiringOrg, disconnectedOrg]);
    act(() => getDefaultStore().set(salesforceOrgsState, [disconnectedOrg]));

    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'View and manage your orgs' }));
  });

  it('moves focus to the fallback when the banner disappears after its last action', () => {
    const fallbackFocusRef = createRef<HTMLDivElement>();
    renderBanner([expiringOrg], { fallbackFocusRef });
    act(() => getDefaultStore().set(salesforceOrgsState, [connectedOrg]));

    expect(screen.queryByTestId('org-expiration-banner')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('fallback-focus'));
  });
});
