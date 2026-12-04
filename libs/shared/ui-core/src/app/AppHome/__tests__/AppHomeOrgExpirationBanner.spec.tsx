import { SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { subDays } from 'date-fns';
import { atom, getDefaultStore } from 'jotai';
import { createRef, RefObject } from 'react';
import { MemoryRouter } from 'react-router';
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
const disconnectedOrg = buildOrg(3, 40);

const salesforceOrgsState = atom<SalesforceOrgUi[]>([]);
const refreshOrgs = vi.fn();

vi.doMock('@jetstream/ui/app-state', () => ({
  applicationCookieState: atom({ serverUrl: 'https://test.getjetstream.app' }),
  fromAppState: {
    salesforceOrgsState,
    applicationCookieState: atom({ serverUrl: 'https://test.getjetstream.app' }),
  },
}));

vi.doMock('../../../orgs/useRefreshOrgConnections', () => ({
  useRefreshOrgConnections: () => ({ refreshOrgs, isRefreshing: false, completedCount: 0, totalCount: 0 }),
}));

const { AppHomeOrgExpirationBanner } = await import('../AppHomeOrgExpirationBanner');

function renderBanner(
  orgs: SalesforceOrgUi[],
  {
    canManageConnections = true,
    fallbackFocusRef,
  }: { canManageConnections?: boolean; fallbackFocusRef?: RefObject<HTMLDivElement | null> } = {},
) {
  getDefaultStore().set(salesforceOrgsState, orgs);
  return render(
    <MemoryRouter>
      <div ref={fallbackFocusRef} tabIndex={-1} data-testid="fallback-focus" />
      <AppHomeOrgExpirationBanner canManageConnections={canManageConnections} fallbackFocusRef={fallbackFocusRef} />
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

  it('refreshes every org from the inline link', () => {
    const orgs = [connectedOrg, expiringOrg, disconnectedOrg];
    renderBanner(orgs);

    expect(screen.getByTestId('org-expiration-banner').textContent).toContain('1 org has disconnected and 1 org will disconnect soon');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh all orgs' }));

    expect(refreshOrgs).toHaveBeenCalledWith(orgs);
  });

  it('shows the message without the refresh link where Jetstream is tied to a single org', () => {
    renderBanner([expiringOrg, disconnectedOrg], { canManageConnections: false });

    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('link', { name: 'View and manage your orgs' })).toBeTruthy();
  });

  it('moves focus to the fallback when a refresh clears the banner', () => {
    const fallbackFocusRef = createRef<HTMLDivElement>();
    renderBanner([expiringOrg], { fallbackFocusRef });
    act(() => getDefaultStore().set(salesforceOrgsState, [connectedOrg]));

    expect(screen.queryByTestId('org-expiration-banner')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('fallback-focus'));
  });
});
