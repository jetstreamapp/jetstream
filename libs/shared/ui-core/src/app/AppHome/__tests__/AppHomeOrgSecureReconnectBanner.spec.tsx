import { SalesforceOrgUi } from '@jetstream/types';
import { render, screen } from '@testing-library/react';
import { atom, getDefaultStore } from 'jotai';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

function buildOrg(id: number, tokenBinding?: SalesforceOrgUi['tokenBinding']): SalesforceOrgUi {
  return { uniqueId: `org-${id}`, label: `Org ${id}`, username: `user${id}@acme.com`, tokenBinding } as SalesforceOrgUi;
}

const salesforceOrgsState = atom<SalesforceOrgUi[]>([]);
const useFeatureFlag = vi.fn(() => true);

vi.doMock('@jetstream/ui/app-state', () => ({
  fromAppState: { salesforceOrgsState },
  useFeatureFlag,
}));

const { AppHomeOrgSecureReconnectBanner } = await import('../AppHomeOrgSecureReconnectBanner');

function renderBanner(orgs: SalesforceOrgUi[]) {
  getDefaultStore().set(salesforceOrgsState, orgs);
  return render(
    <MemoryRouter>
      <AppHomeOrgSecureReconnectBanner />
    </MemoryRouter>,
  );
}

describe('AppHomeOrgSecureReconnectBanner', () => {
  beforeEach(() => {
    useFeatureFlag.mockReturnValue(true);
  });

  it('counts the orgs that were connected before connections were bound to the device', () => {
    renderBanner([buildOrg(1, 'bearer'), buildOrg(2, 'dpop'), buildOrg(3, 'bearer')]);

    expect(screen.getByTestId('org-secure-reconnect-banner').textContent).toContain('2 orgs need to be reconnected');
    expect(screen.getByRole('link', { name: 'View and reconnect your orgs' })).toBeTruthy();
  });

  it('uses the singular for one org', () => {
    renderBanner([buildOrg(1, 'bearer')]);

    expect(screen.getByTestId('org-secure-reconnect-banner').textContent).toContain('1 org needs to be reconnected');
  });

  it('renders nothing once every org has been reconnected', () => {
    renderBanner([buildOrg(1, 'dpop'), buildOrg(2, 'dpop')]);

    expect(screen.queryByTestId('org-secure-reconnect-banner')).toBeNull();
  });

  it('renders nothing where orgs do not report how they are connected, such as the web app', () => {
    renderBanner([buildOrg(1), buildOrg(2)]);

    expect(screen.queryByTestId('org-secure-reconnect-banner')).toBeNull();
  });

  it('renders nothing while the feature is off, because reconnecting would not change anything yet', () => {
    useFeatureFlag.mockReturnValue(false);
    renderBanner([buildOrg(1, 'bearer')]);

    expect(screen.queryByTestId('org-secure-reconnect-banner')).toBeNull();
  });
});
