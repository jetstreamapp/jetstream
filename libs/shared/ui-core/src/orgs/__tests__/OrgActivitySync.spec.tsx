import { getOrgGroups, getOrgs, notifyOrgActivity } from '@jetstream/shared/data';
import { ORG_INACTIVITY_EXPIRATION_DAYS } from '@jetstream/shared/utils';
import { OrgGroup, SalesforceOrgUi } from '@jetstream/types';
import { fromAppState } from '@jetstream/ui/app-state';
import { act, render } from '@testing-library/react';
import { addDays } from 'date-fns';
import { createStore, Provider } from 'jotai';
import { OrgActivitySync } from '../OrgActivitySync';
import { calculateOrgExpiration } from '../useOrgExpiration';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  getOrgs: vi.fn(),
  getOrgGroups: vi.fn(),
}));

function buildOrg(uniqueId: string, overrides: Partial<SalesforceOrgUi> = {}): SalesforceOrgUi {
  return {
    uniqueId,
    label: uniqueId,
    username: `${uniqueId}@acme.com`,
    organizationId: '00D000000000001',
    instanceUrl: 'https://acme.my.salesforce.com',
    filterText: '',
    accessToken: '',
    loginUrl: '',
    userId: '005000000000001',
    email: `${uniqueId}@acme.com`,
    displayName: uniqueId,
    ...overrides,
  } as SalesforceOrgUi;
}

function lastUsedDaysAgo(daysAgo: number) {
  return addDays(new Date(), -daysAgo).toISOString();
}

function renderWithOrgs(orgs: SalesforceOrgUi[]) {
  const store = createStore();
  store.set(fromAppState.salesforceOrgsState, orgs);
  render(
    <Provider store={store}>
      <OrgActivitySync />
    </Provider>,
  );
  return {
    store,
    orgs: () => store.get(fromAppState.salesforceOrgsState),
    orgById: (uniqueId: string) => store.get(fromAppState.salesforceOrgsState).find((org) => org.uniqueId === uniqueId),
  };
}

describe('OrgActivitySync', () => {
  /**
   * The bug: the server clears a scheduled expiration whenever the org is used, but says nothing about
   * it in the response, so the warning stayed on screen until the org list was re-fetched.
   */
  it('clears the warning on an org that was just successfully used', () => {
    const expiring = buildOrg('expiring', {
      lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS - 2),
      expirationScheduledFor: addDays(new Date(), 2).toISOString(),
    });
    const { orgById } = renderWithOrgs([expiring]);
    expect(calculateOrgExpiration(orgById('expiring')).status).toBe('expiring');

    act(() => notifyOrgActivity(expiring));

    expect(calculateOrgExpiration(orgById('expiring')).status).toBe('connected');
    expect(orgById('expiring')?.expirationScheduledFor).toBeNull();
  });

  it('leaves every other org alone', () => {
    const used = buildOrg('used', { lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS - 1) });
    const untouched = buildOrg('untouched', { lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS - 1) });
    const { orgById } = renderWithOrgs([used, untouched]);

    act(() => notifyOrgActivity(used));

    expect(calculateOrgExpiration(orgById('untouched')).status).toBe('expiring');
  });

  /**
   * Activity is confirmed on every single request, so replacing the org array when nothing visible
   * changes would re-render every consumer of it constantly.
   */
  it('does not touch org state for an org that was already healthy', () => {
    const healthy = buildOrg('healthy', { lastActivityAt: lastUsedDaysAgo(1) });
    const { orgs } = renderWithOrgs([healthy]);
    const before = orgs();

    act(() => notifyOrgActivity(healthy));

    expect(orgs()).toBe(before);
  });

  /**
   * Orgs connected before `lastActivityAt` existed have no date to count from, so nothing about them
   * is day-dependent and the daily refresh skipped them. The server records the column as part of
   * confirming the activity, so the first confirmed use has to put one on the client too.
   */
  it('records the first confirmed activity for an org that has never had any', () => {
    const legacy = buildOrg('legacy');
    const { orgById } = renderWithOrgs([legacy]);

    act(() => notifyOrgActivity(legacy));

    expect(orgById('legacy')?.lastActivityAt).toBeTruthy();
  });

  /** Recording activity does not resolve a connection error, so it must not loop on one either */
  it('does not touch org state for an org held back by a connection error', () => {
    const errored = buildOrg('errored', { lastActivityAt: lastUsedDaysAgo(1), connectionError: 'Something went wrong' });
    const { orgs } = renderWithOrgs([errored]);
    const before = orgs();

    act(() => notifyOrgActivity(errored));

    expect(orgs()).toBe(before);
  });

  describe('calendar day rollover', () => {
    function becomeVisible() {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    }

    beforeEach(() => {
      vi.mocked(getOrgs).mockReset();
      vi.mocked(getOrgs).mockResolvedValue([]);
      vi.mocked(getOrgGroups).mockReset();
      vi.mocked(getOrgGroups).mockResolvedValue([]);
    });

    /**
     * Expiration is measured in whole days, so nothing recomputes a countdown rendered yesterday - a tab
     * left open overnight kept counting down from the day it was opened.
     */
    it('refreshes orgs when the tab becomes visible on a later day', () => {
      vi.useFakeTimers();
      renderWithOrgs([buildOrg('expiring', { lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS - 2) })]);

      vi.setSystemTime(addDays(new Date(), 1));
      becomeVisible();
      vi.useRealTimers();

      expect(getOrgs).toHaveBeenCalledTimes(1);
    });

    /** An org moved into a group created in another tab must not reference a group this tab has never loaded */
    it('refreshes org groups along with the orgs', async () => {
      const group = { id: 'new-group', orgs: [{ uniqueId: 'expiring' }] } as OrgGroup;
      vi.mocked(getOrgGroups).mockResolvedValue([group]);
      const org = buildOrg('expiring', { lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS - 2) });
      const store = createStore();
      store.set(fromAppState.salesforceOrgsState, [org]);
      render(
        <Provider store={store}>
          <OrgActivitySync />
        </Provider>,
      );

      vi.useFakeTimers();
      vi.setSystemTime(addDays(new Date(), 1));
      becomeVisible();
      vi.useRealTimers();

      await vi.waitFor(() => expect(store.get(fromAppState.orgGroupsState)).toEqual([group]));
    });

    /** One request per day per tab, not one per alt-tab */
    it('does not refresh when the tab becomes visible on the same day', () => {
      renderWithOrgs([buildOrg('expiring', { lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS - 2) })]);

      becomeVisible();

      expect(getOrgs).not.toHaveBeenCalled();
    });

    /** Two dropdowns can be on screen at once, but the org list only needs fetching once */
    it('makes one request when several instances see the same day change', async () => {
      const org = buildOrg('expiring', { lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS - 2) });
      const store = createStore();
      store.set(fromAppState.salesforceOrgsState, [org]);
      render(
        <Provider store={store}>
          <OrgActivitySync />
          <OrgActivitySync />
        </Provider>,
      );

      vi.useFakeTimers();
      vi.setSystemTime(addDays(new Date(), 1));
      becomeVisible();
      vi.useRealTimers();
      await vi.waitFor(() => expect(getOrgs).toHaveBeenCalled());

      expect(getOrgs).toHaveBeenCalledTimes(1);
    });

    /** A blip must not cost the whole day's refresh */
    it('retries on the next visibility change when the refresh fails', async () => {
      vi.mocked(getOrgs).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
      renderWithOrgs([buildOrg('expiring', { lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS - 2) })]);

      vi.useFakeTimers();
      vi.setSystemTime(addDays(new Date(), 1));
      becomeVisible();
      vi.useRealTimers();
      // Let the failure settle so the retry is not merged into the in-flight request
      await act(async () => undefined);
      expect(getOrgs).toHaveBeenCalledTimes(1);

      vi.useFakeTimers();
      vi.setSystemTime(addDays(new Date(), 1));
      becomeVisible();
      vi.useRealTimers();
      await vi.waitFor(() => expect(getOrgs).toHaveBeenCalledTimes(2));
    });

    /**
     * The user can use an org while the refresh is in flight - the response predates that activity and
     * must not resurrect the warning it just cleared.
     */
    it('keeps activity recorded while the refresh was in flight', async () => {
      const org = buildOrg('expiring', { lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS - 2) });
      let respond: (orgs: SalesforceOrgUi[]) => void = () => undefined;
      vi.mocked(getOrgs).mockReturnValueOnce(new Promise((resolve) => (respond = resolve)));
      const { orgById } = renderWithOrgs([org]);

      vi.useFakeTimers();
      vi.setSystemTime(addDays(new Date(), 1));
      becomeVisible();
      vi.useRealTimers();
      await vi.waitFor(() => expect(getOrgs).toHaveBeenCalled());

      act(() => notifyOrgActivity(org));
      expect(calculateOrgExpiration(orgById('expiring')).status).toBe('connected');

      await act(async () => {
        respond([org]);
      });

      expect(calculateOrgExpiration(orgById('expiring')).status).toBe('connected');
    });

    /**
     * The browser extension and canvas resolve their single org from the host page and answer
     * `/api/orgs` with an empty array - refetching there would replace the active org with nothing.
     */
    it('does not refresh when no org has a server-tracked deadline', () => {
      vi.useFakeTimers();
      const { orgs } = renderWithOrgs([buildOrg('host-supplied')]);

      vi.setSystemTime(addDays(new Date(), 1));
      becomeVisible();
      vi.useRealTimers();

      expect(getOrgs).not.toHaveBeenCalled();
      expect(orgs()).toHaveLength(1);
    });
  });

  it('stops listening once unmounted', () => {
    const expiring = buildOrg('expiring', { lastActivityAt: lastUsedDaysAgo(ORG_INACTIVITY_EXPIRATION_DAYS - 2) });
    const store = createStore();
    store.set(fromAppState.salesforceOrgsState, [expiring]);
    const { unmount } = render(
      <Provider store={store}>
        <OrgActivitySync />
      </Provider>,
    );
    unmount();

    act(() => notifyOrgActivity(expiring));

    expect(calculateOrgExpiration(store.get(fromAppState.salesforceOrgsState)[0]).status).toBe('expiring');
  });
});
