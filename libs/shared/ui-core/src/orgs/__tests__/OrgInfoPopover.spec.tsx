import { axeScan } from '@jetstream/test-utils';
import { SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { atom, getDefaultStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';

// `@jetstream/ui/app-state` fetches app info at module load and `..` is the full ui-core barrel;
// neither is needed for the focus behaviour under test. `doMock` + dynamic import as in AddOrg.spec.
let ecaConnectionAvailable = false;
const applicationCookieState = atom({ serverUrl: 'https://test.getjetstream.app', sfdcEcaEnabled: true });
vi.doMock('@jetstream/ui/app-state', () => ({
  applicationCookieState,
  selectSkipFrontdoorAuth: atom(false),
  useFeatureFlag: () => ecaConnectionAvailable,
}));

vi.doMock('../..', () => ({}));

// Held outside the factory so the spec can assert on it: a dynamic import of the library from
// the spec would make the nx boundary rule treat every static import of it in ui-core as an error
const clearCacheForOrg = vi.fn();
vi.doMock('@jetstream/shared/data', () => ({
  clearCacheForOrg,
}));

const { OrgInfoPopover } = await import('../OrgInfoPopover');

const org = {
  uniqueId: '00D000000000001-005000000000001',
  label: 'Acme',
  username: 'john.smith@acme.com',
  orgName: 'ACME Corporation',
  organizationId: '00D000000000001',
  instanceUrl: 'https://acme.my.salesforce.com',
  userId: '005000000000001',
  email: 'john.smith@acme.com',
} as SalesforceOrgUi;

function renderOpen(orgToRender: SalesforceOrgUi = org, props: Partial<Parameters<typeof OrgInfoPopover>[0]> = {}) {
  const onRemoveOrg = vi.fn();
  const result = render(<OrgInfoPopover org={orgToRender} onRemoveOrg={onRemoveOrg} {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Salesforce org details' }));
  return { ...result, onRemoveOrg };
}

describe('OrgInfoPopover', () => {
  describe('remove org confirmation', () => {
    // The button that was activated unmounts as the confirmation mounts, so without explicit
    // handling focus falls to <body> both on the way in and on the way back out
    it('moves focus to "Keep Org" when the confirmation opens and back to "Remove Org" when it is dismissed', async () => {
      renderOpen();
      const removeOrgButton = screen.getByRole('button', { name: 'Remove Org' });
      removeOrgButton.focus();
      fireEvent.click(removeOrgButton);

      const keepOrgButton = screen.getByRole('button', { name: 'Keep Org' });
      await waitFor(() => expect(document.activeElement).toBe(keepOrgButton));

      fireEvent.click(keepOrgButton);
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove Org' })));
    });

    it('describes both confirmation buttons with the warning text, since focus lands on them directly', () => {
      renderOpen();
      fireEvent.click(screen.getByRole('button', { name: 'Remove Org' }));

      for (const buttonName of ['Keep Org', 'Remove Org']) {
        const describedById = screen.getByRole('button', { name: buttonName }).getAttribute('aria-describedby') as string;
        expect(document.getElementById(describedById)?.textContent).toMatch(/remove this org from jetstream/i);
      }
    });

    it('removes the org from the confirmation and passes the axe scan while it is open', async () => {
      const { baseElement, onRemoveOrg } = renderOpen();
      fireEvent.click(screen.getByRole('button', { name: 'Remove Org' }));
      fireEvent.click(screen.getByRole('button', { name: 'Remove Org' }));

      expect(onRemoveOrg).toHaveBeenCalledWith(org);
      await axeScan(baseElement);
    });
  });

  describe('reconnect org', () => {
    it.each([
      ['its My Domain', 'https://acme.my.salesforce.com', false, 'https://acme.my.salesforce.com'],
      ['the sandbox login when it has no My Domain', 'https://cs123.salesforce.com', true, 'https://test.salesforce.com'],
    ])('uses the provided handler with %s', (_description, instanceUrl, orgIsSandbox, loginUrl) => {
      const onAddOrg = vi.fn();
      const onAddOrgHandlerFn = vi.fn();
      const expiredOrg = { ...org, instanceUrl, orgIsSandbox, connectionError: 'expired' };
      render(<OrgInfoPopover org={expiredOrg} onAddOrg={onAddOrg} onAddOrgHandlerFn={onAddOrgHandlerFn} />);
      fireEvent.click(screen.getByRole('button', { name: 'Salesforce org details' }));

      fireEvent.click(screen.getByRole('button', { name: 'Reconnect Org' }));

      expect(onAddOrgHandlerFn).toHaveBeenCalledExactlyOnceWith(
        { serverUrl: 'https://test.getjetstream.app', loginUrl, loginHint: 'john.smith@acme.com', oauthClient: 'CONNECTED_APP' },
        expect.any(Function),
        expect.any(Function),
      );
      const reconnectedOrg = { ...expiredOrg, connectionError: null };
      onAddOrgHandlerFn.mock.lastCall?.[1](reconnectedOrg);
      expect(onAddOrg).toHaveBeenCalledWith(reconnectedOrg, true);
    });
  });

  describe('when another org is selected', () => {
    const otherOrg = { ...org, uniqueId: '00D000000000002-005000000000002', username: 'jane@other.com' } as SalesforceOrgUi;

    it('asks for confirmation again before removing it', async () => {
      const { rerender, onRemoveOrg } = renderOpen();
      fireEvent.click(screen.getByRole('button', { name: 'Remove Org' }));
      expect(screen.getByRole('button', { name: 'Keep Org' })).toBeTruthy();

      rerender(<OrgInfoPopover org={otherOrg} onRemoveOrg={onRemoveOrg} />);

      await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep Org' })).toBeNull());
      expect(onRemoveOrg).not.toHaveBeenCalled();
    });

    it('allows its cache to be cleared', async () => {
      clearCacheForOrg.mockClear();
      const { rerender, onRemoveOrg } = renderOpen();
      fireEvent.click(screen.getByRole('button', { name: 'Clear Cached Data' }));

      rerender(<OrgInfoPopover org={otherOrg} onRemoveOrg={onRemoveOrg} />);
      fireEvent.click(screen.getByRole('button', { name: 'Clear Cached Data' }));

      expect(clearCacheForOrg).toHaveBeenLastCalledWith(otherOrg);
    });
  });

  describe('clear cached data', () => {
    // The button disables itself on click; the native attribute would drop focus to <body>
    it('keeps focus on the button once it disables itself and announces the result', async () => {
      clearCacheForOrg.mockClear();
      const { baseElement } = renderOpen();
      const button = screen.getByRole('button', { name: 'Clear Cached Data' });
      button.focus();
      fireEvent.click(button);

      expect(clearCacheForOrg).toHaveBeenCalledWith(org);
      expect(button.getAttribute('aria-disabled')).toBe('true');
      expect(document.activeElement).toBe(button);
      // useAnnouncer clear-then-sets on a 100ms timer, which can overrun waitFor's 1s default under a
      // fully parallel test run
      await waitFor(() => expect(screen.getByText('Cached data cleared')).toBeTruthy(), { timeout: 5000 });

      // aria-disabled is not enforced by the browser, so the guarded click must not clear twice
      fireEvent.click(button);
      expect(clearCacheForOrg).toHaveBeenCalledTimes(1);

      const results = await axeScan(baseElement);
      expect(results.violations).toEqual([]);
    });
  });

  describe('connection type', () => {
    afterEach(() => {
      ecaConnectionAvailable = false;
    });

    it('is not shown when the external client app is not offered', () => {
      renderOpen();
      expect(screen.queryByText('Connection')).toBeNull();
    });

    it('shows an org on the external client app even when that app is no longer offered for new orgs', () => {
      renderOpen({ ...org, oauthClient: 'ECA' });
      expect(screen.getByText('External client app')).toBeTruthy();
    });

    it('shows the connection without a way to switch when the org cannot be changed from here', () => {
      ecaConnectionAvailable = true;
      renderOpen(org, { isReadOnly: true, onAddOrg: vi.fn() });
      expect(screen.getByText('Connected app')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^Switch to/ })).toBeNull();
    });

    it('does not offer to switch an org that has to be reconnected first', () => {
      ecaConnectionAvailable = true;
      renderOpen({ ...org, connectionError: 'expired' }, { onAddOrg: vi.fn() });
      expect(screen.queryByRole('button', { name: /^Switch to/ })).toBeNull();
    });

    it.each([
      ['a connected app org to the external client app', undefined, 'Switch to external client app', 'ECA'],
      ['an external client app org to the connected app', 'ECA', 'Switch to connected app', 'CONNECTED_APP'],
    ] as const)('switches %s for the same org and user', (_, oauthClient, buttonName, expectedOauthClient) => {
      ecaConnectionAvailable = true;
      const openSpy = vi.spyOn(window, 'open').mockReturnValue({ close: vi.fn() } as unknown as Window);
      renderOpen({ ...org, oauthClient }, { onAddOrg: vi.fn() });

      fireEvent.click(screen.getByRole('button', { name: buttonName }));

      const openedUrl = openSpy.mock.calls[0][0] as URL;
      expect(openedUrl.searchParams.get('oauthClient')).toBe(expectedOauthClient);
      expect(openedUrl.searchParams.get('loginUrl')).toBe(org.instanceUrl);
      expect(openedUrl.searchParams.get('loginHint')).toBe(org.username);
    });

    it('explains a failed switch without offering the connected app the org is still on', () => {
      ecaConnectionAvailable = true;
      const popupWindow = { close: vi.fn() };
      vi.spyOn(window, 'open').mockReturnValue(popupWindow as unknown as Window);
      const addEventListenerSpy = vi.spyOn(window, 'addEventListener');
      renderOpen(org, { onAddOrg: vi.fn() });
      fireEvent.click(screen.getByRole('button', { name: 'Switch to external client app' }));

      const listener = addEventListenerSpy.mock.calls.filter(([type]) => type === 'message').at(-1)?.[1] as (event: unknown) => void;
      act(() =>
        listener({
          origin: 'https://test.getjetstream.app',
          source: popupWindow,
          data: JSON.stringify({ error: 'app_not_installed', oauthClient: 'ECA' }),
        }),
      );

      expect(screen.getByText(/package is not installed/)).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Get the install link' }).getAttribute('href')).toBe(
        'https://docs.getjetstream.app/external-client-apps?domain=acme.my.salesforce.com#install-the-package',
      );
      expect(screen.queryByRole('button', { name: /with the connected app instead/ })).toBeNull();
    });

    /** Click Reconnect with the web popup stubbed out, returning the urls it opened and a way to post the popup's result */
    function reconnectWithPopup(orgToRender: SalesforceOrgUi) {
      const popupWindow = { close: vi.fn() };
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(popupWindow as unknown as Window);
      const addEventListenerSpy = vi.spyOn(window, 'addEventListener');
      renderOpen(orgToRender);
      fireEvent.click(screen.getByRole('button', { name: /Reconnect Org/ }));
      function postFromPopup(payload: unknown) {
        const listener = addEventListenerSpy.mock.calls.filter(([type]) => type === 'message').at(-1)?.[1] as (event: unknown) => void;
        act(() => listener({ origin: 'https://test.getjetstream.app', source: popupWindow, data: JSON.stringify(payload) }));
      }
      function getOpenedUrls() {
        return openSpy.mock.calls.map(([url]) => url as URL);
      }
      return { popupWindow, postFromPopup, getOpenedUrls };
    }

    afterEach(() => {
      vi.restoreAllMocks();
      getDefaultStore().set(applicationCookieState, { serverUrl: 'https://test.getjetstream.app', sfdcEcaEnabled: true });
    });

    it('reconnects an org with the app it is connected with', () => {
      const { getOpenedUrls } = reconnectWithPopup({ ...org, oauthClient: 'ECA', connectionError: 'expired' });
      expect(getOpenedUrls()[0].searchParams.get('oauthClient')).toBe('ECA');
    });

    it('reconnects an external client app org with the connected app when this app has none', () => {
      getDefaultStore().set(applicationCookieState, { serverUrl: 'https://test.getjetstream.app', sfdcEcaEnabled: false });
      const { getOpenedUrls } = reconnectWithPopup({ ...org, oauthClient: 'ECA', connectionError: 'expired' });
      expect(getOpenedUrls()[0].searchParams.get('oauthClient')).toBe('CONNECTED_APP');
    });

    it.each([
      ['app_not_installed', /package is not installed/],
      ['eca_unavailable', /not available for this connection/],
    ])('explains %s and reconnects with the connected app instead', (error, message) => {
      const { popupWindow, postFromPopup, getOpenedUrls } = reconnectWithPopup({ ...org, oauthClient: 'ECA', connectionError: 'expired' });
      postFromPopup({ error, oauthClient: 'ECA' });

      expect(popupWindow.close).toHaveBeenCalled();
      expect(screen.getByText(message)).toBeTruthy();
      // The package only matters when it is what is missing
      expect(screen.queryAllByRole('link', { name: 'Get the install link' })).toHaveLength(error === 'app_not_installed' ? 1 : 0);

      fireEvent.click(screen.getByRole('button', { name: 'Reconnect with the connected app instead' }));
      expect(getOpenedUrls()[1].searchParams.get('oauthClient')).toBe('CONNECTED_APP');
      expect(getOpenedUrls()[1].searchParams.get('loginUrl')).toBe(org.instanceUrl);
      expect(screen.queryByText(message)).toBeNull();
    });

    it('shows the reason the server reported, which may be missing access instead of a missing package', () => {
      const { postFromPopup } = reconnectWithPopup({ ...org, oauthClient: 'ECA', connectionError: 'expired' });
      postFromPopup({ error: 'app_not_installed', oauthClient: 'ECA', message: 'You may not have been given access to the app.' });

      expect(screen.getByText(/You may not have been given access to the app/)).toBeTruthy();
      expect(screen.queryByText(/package is not installed/)).toBeNull();
    });

    it('reopens to explain the error when it was closed during the Salesforce login', async () => {
      const { postFromPopup } = reconnectWithPopup({ ...org, oauthClient: 'ECA', connectionError: 'expired' });
      fireEvent.click(screen.getByRole('button', { name: 'Salesforce org details' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: /Reconnect Org/ })).toBeNull());

      postFromPopup({ error: 'app_not_installed', oauthClient: 'ECA' });

      await waitFor(() => expect(screen.getByText(/package is not installed/)).toBeTruthy());
      expect(screen.getByRole('button', { name: 'Reconnect with the connected app instead' })).toBeTruthy();
    });

    it('says up front when the org will move to the connected app', () => {
      getDefaultStore().set(applicationCookieState, { serverUrl: 'https://test.getjetstream.app', sfdcEcaEnabled: false });
      renderOpen({ ...org, oauthClient: 'ECA', connectionError: 'expired' });
      expect(screen.getByText(/it will be reconnected with the connected app/)).toBeTruthy();
    });

    it('leaves a refused connected app to the popup, since retrying with the connected app would fail the same way', () => {
      const { popupWindow, postFromPopup } = reconnectWithPopup({ ...org, connectionError: 'expired' });
      postFromPopup({ error: 'app_not_installed', oauthClient: 'CONNECTED_APP' });

      expect(popupWindow.close).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Reconnect with the connected app instead' })).toBeNull();
    });
  });
});
