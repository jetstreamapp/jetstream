import { SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { atom, getDefaultStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';

// `@jetstream/ui/app-state` fetches app info and the user profile at module load, which is not
// needed to exercise the login url derivation this component owns.
// `doMock` rather than `mock` so the stub atoms can be built from a normal top-level import.
let canConnectOrgs = true;
let ecaFeatureEnabled = false;
const applicationCookieState = atom({ serverUrl: 'https://test.getjetstream.app', sfdcEcaEnabled: false });
vi.doMock('@jetstream/ui/app-state', () => ({
  applicationCookieState,
  fromAppState: {
    applicationCookieState,
    jetstreamActiveGroupSelector: atom(undefined),
  },
  useCanPerformOperation: () => canConnectOrgs,
  useFeatureFlag: (key: string) => key === 'salesforce-eca-connection' && ecaFeatureEnabled,
}));

function setSfdcEcaEnabled(sfdcEcaEnabled: boolean) {
  getDefaultStore().set(applicationCookieState, { serverUrl: 'https://test.getjetstream.app', sfdcEcaEnabled });
}

// Per-user local store holding the remembered connection type
const localStoreItems = new Map<string, unknown>();
const localStore = {
  getItem: vi.fn(async (key: string) => localStoreItems.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: unknown) => {
    localStoreItems.set(key, value);
    return value;
  }),
};
vi.doMock('@jetstream/shared/data', () => ({ getLocalStore: () => localStore }));

const { AddOrg } = await import('../AddOrg');

function buildOrg(instanceUrl: string, overrides: Partial<SalesforceOrgUi> = {}): SalesforceOrgUi {
  return {
    uniqueId: '00D000000000001-005000000000001',
    label: 'john.smith@acme.com',
    username: 'john.smith@acme.com',
    instanceUrl,
    ...overrides,
  } as SalesforceOrgUi;
}

function enableEcaChoice() {
  ecaFeatureEnabled = true;
  setSfdcEcaEnabled(true);
}

function renderOpen(existingOrg?: SalesforceOrgUi) {
  const onAddOrg = vi.fn();
  const onAddOrgHandlerFn = vi.fn();
  const result = render(<AddOrg existingOrg={existingOrg} onAddOrg={onAddOrg} onAddOrgHandlerFn={onAddOrgHandlerFn} />);
  fireEvent.click(screen.getByRole('button', { name: /add org/i }));
  return { ...result, onAddOrgHandlerFn };
}

function getCustomUrlInput() {
  return document.querySelector('input#org-custom-url') as HTMLInputElement;
}

function clickContinue() {
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
}

describe('AddOrg', () => {
  afterEach(() => {
    canConnectOrgs = true;
    ecaFeatureEnabled = false;
    setSfdcEcaEnabled(false);
    localStoreItems.clear();
    localStore.getItem.mockClear();
    localStore.setItem.mockClear();
  });

  describe('access profile without orgs.connect', () => {
    it('renders nothing for a new org', () => {
      canConnectOrgs = false;
      const { container } = render(<AddOrg onAddOrg={vi.fn()} />);
      expect(container.innerHTML).toBe('');
    });

    it('still allows reconnecting an existing org', () => {
      canConnectOrgs = false;
      const { onAddOrgHandlerFn } = renderOpen(buildOrg('https://acme.my.salesforce.com'));
      clickContinue();
      expect(onAddOrgHandlerFn).toHaveBeenCalled();
    });

    it('locks reconnecting to the existing org so a different org cannot be added', () => {
      canConnectOrgs = false;
      const { onAddOrgHandlerFn } = renderOpen(buildOrg('https://acme--uat.sandbox.my.salesforce.com'));

      expect(screen.queryByLabelText('Production / Developer')).toBeNull();
      expect(screen.queryByLabelText('Custom Login URL')).toBeNull();
      expect(getCustomUrlInput()).toBeNull();
      expect(screen.getByText('https://acme--uat.sandbox.my.salesforce.com')).toBeTruthy();

      clickContinue();
      expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
        expect.objectContaining({ loginUrl: 'https://acme--uat.sandbox.my.salesforce.com' }),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('describes Continue with the fixed login url and why it cannot be changed', () => {
      canConnectOrgs = false;
      renderOpen(buildOrg('https://acme.my.salesforce.com'));

      const describedBy = screen.getByRole('button', { name: 'Continue' }).getAttribute('aria-describedby') ?? '';
      const description = describedBy
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent)
        .join(' ');
      expect(description).toContain('Salesforce Login URL');
      expect(description).toContain('https://acme.my.salesforce.com');
      expect(description).toContain('allows reconnecting orgs you have already added');
    });

    it.each([
      [false, 'https://login.salesforce.com'],
      [true, 'https://test.salesforce.com'],
    ])('locks an org without a My Domain (sandbox: %s) to %s', (orgIsSandbox, expected) => {
      canConnectOrgs = false;
      const { onAddOrgHandlerFn } = renderOpen(buildOrg('https://cs42.salesforce.com', { orgIsSandbox }));

      expect(screen.queryByLabelText('Sandbox (test.salesforce.com)')).toBeNull();
      clickContinue();
      expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
        expect.objectContaining({ loginUrl: expected }),
        expect.any(Function),
        expect.any(Function),
      );
    });
  });

  describe('reconnecting an existing org', () => {
    // The prefill is re-parsed to build the login url, so anything it drops sends the user to a host
    // their org does not serve
    it.each([
      ['https://acme.develop.my.salesforce.com'],
      ['https://acme.sandbox.my.salesforce.com'],
      ['https://acme--uat.sandbox.my.salesforce.com'],
      ['https://acme.my.salesforce.com'],
    ])('reconnects %s to the same host', (instanceUrl) => {
      const { onAddOrgHandlerFn } = renderOpen(buildOrg(instanceUrl));

      expect((screen.getByLabelText('Custom Login URL') as HTMLInputElement).checked).toBe(true);
      clickContinue();

      expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
        expect.objectContaining({ loginUrl: instanceUrl }),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('does not describe Continue with a fixed login url when the user can pick one', () => {
      renderOpen(buildOrg('https://acme.my.salesforce.com'));
      expect(screen.getByRole('button', { name: 'Continue' }).hasAttribute('aria-describedby')).toBe(false);
    });

    it('passes the existing username as the login hint', () => {
      const { onAddOrgHandlerFn } = renderOpen(buildOrg('https://acme.my.salesforce.com'));
      clickContinue();
      expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
        expect.objectContaining({ loginHint: 'john.smith@acme.com' }),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it.each([['https://login.salesforce.com'], ['https://na139.salesforce.com']])(
      'falls back to production for %s, which is not a My Domain',
      (instanceUrl) => {
        const { onAddOrgHandlerFn } = renderOpen(buildOrg(instanceUrl));

        expect((screen.getByLabelText('Production / Developer') as HTMLInputElement).checked).toBe(true);
        clickContinue();

        expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
          expect.objectContaining({ loginUrl: 'https://login.salesforce.com' }),
          expect.any(Function),
          expect.any(Function),
        );
      },
    );
  });

  describe('org type selection', () => {
    it.each([
      ['Production / Developer', 'https://login.salesforce.com'],
      ['Sandbox (test.salesforce.com)', 'https://test.salesforce.com'],
      ['Pre-release', 'https://prerellogin.pre.salesforce.com'],
    ])('sends %s to %s', (radioLabel, expected) => {
      const { onAddOrgHandlerFn } = renderOpen();

      fireEvent.click(screen.getByLabelText(radioLabel));
      clickContinue();

      expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
        expect.objectContaining({ loginUrl: expected }),
        expect.any(Function),
        expect.any(Function),
      );
    });
  });

  describe('custom login url', () => {
    function selectCustom() {
      fireEvent.click(screen.getByLabelText('Custom Login URL'));
    }

    it('disables Continue until a valid domain is entered', () => {
      renderOpen();
      selectCustom();

      const continueButton = screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement;
      expect(continueButton.disabled).toBe(true);

      fireEvent.change(getCustomUrlInput(), { target: { value: 'not a domain' } });
      expect(continueButton.disabled).toBe(true);

      fireEvent.change(getCustomUrlInput(), { target: { value: 'acme' } });
      expect(continueButton.disabled).toBe(false);
    });

    it('describes the error to screen readers while the input is invalid', () => {
      renderOpen();
      selectCustom();
      fireEvent.change(getCustomUrlInput(), { target: { value: 'https://evil.com' } });

      // The label-help association is always present; the error id joins it only while invalid
      expect(getCustomUrlInput().getAttribute('aria-describedby')).toContain('org-custom-url-error');
      expect(getCustomUrlInput().getAttribute('aria-invalid')).toBe('true');

      fireEvent.change(getCustomUrlInput(), { target: { value: 'acme' } });
      expect(getCustomUrlInput().getAttribute('aria-describedby')).not.toContain('org-custom-url-error');
      expect(getCustomUrlInput().getAttribute('aria-describedby')).toContain('label-help-text');
    });

    it('builds the login url from shorthand', () => {
      const { onAddOrgHandlerFn } = renderOpen();
      selectCustom();
      fireEvent.change(getCustomUrlInput(), { target: { value: 'acme--uat' } });
      clickContinue();

      expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
        expect.objectContaining({ loginUrl: 'https://acme--uat.sandbox.my.salesforce.com' }),
        expect.any(Function),
        expect.any(Function),
      );
    });
  });

  describe('advanced options', () => {
    // The toggle is a disclosure: a screen reader user hears expanded/collapsed on it and can jump
    // to the region it controls, which stays in the DOM (empty) while collapsed so the id resolves
    it('reports its expanded state and controls the region it reveals', () => {
      renderOpen();
      const toggle = screen.getByRole('checkbox', { name: /advanced options/i });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      const region = document.getElementById(toggle.getAttribute('aria-controls') as string) as HTMLElement;
      expect(region.textContent).toBe('');

      fireEvent.click(toggle);

      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(within(region).getByLabelText(/login=true/)).toBeTruthy();
    });
  });

  describe('connection type', () => {
    function getOauthClientRadio(name: RegExp) {
      return screen.getByRole('radio', { name }) as HTMLInputElement;
    }

    it.each([
      ['the flag is off', () => setSfdcEcaEnabled(true)],
      ['the app has no external client app', () => (ecaFeatureEnabled = true)],
    ])('is not offered when %s, and the connected app is used', (_, setup) => {
      setup();
      const { onAddOrgHandlerFn } = renderOpen();

      expect(screen.queryByText('Connection type')).toBeNull();
      clickContinue();
      expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
        expect.objectContaining({ oauthClient: 'CONNECTED_APP' }),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('offers the choice for an org already on the external client app even with the flag off', () => {
      setSfdcEcaEnabled(true);
      const { onAddOrgHandlerFn } = renderOpen(buildOrg('https://acme.my.salesforce.com', { oauthClient: 'ECA' }));

      expect(getOauthClientRadio(/external client app/i).checked).toBe(true);
      fireEvent.click(getOauthClientRadio(/^connected app/i));
      clickContinue();
      expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
        expect.objectContaining({ oauthClient: 'CONNECTED_APP' }),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it.each([[true], [false]])(
      'reconnects an external client app org with the connected app when this app has none (flag on: %s)',
      (flagOn) => {
        ecaFeatureEnabled = flagOn;
        const { onAddOrgHandlerFn } = renderOpen(buildOrg('https://acme.my.salesforce.com', { oauthClient: 'ECA' }));

        expect(screen.queryByText('Connection type')).toBeNull();
        expect(screen.getByText(/it will be reconnected with the connected app/)).toBeTruthy();
        clickContinue();
        expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
          expect.objectContaining({ oauthClient: 'CONNECTED_APP' }),
          expect.any(Function),
          expect.any(Function),
        );
      },
    );

    it('does not show the reconnect note for an org on the connected app', () => {
      renderOpen(buildOrg('https://acme.my.salesforce.com'));
      expect(screen.queryByText(/it will be reconnected with the connected app/)).toBeNull();
    });

    it('is offered with the connected app selected by default when both are enabled', async () => {
      enableEcaChoice();
      const { onAddOrgHandlerFn } = renderOpen();

      expect(screen.getByText('Connection type')).toBeTruthy();
      // Neither option is pushed: the default is the one that works everywhere, with a way to compare them
      expect(screen.queryByText('Recommended')).toBeNull();
      expect(screen.getByRole('link', { name: 'Compare connection types' })).toBeTruthy();
      await waitFor(() => expect(localStore.getItem).toHaveBeenCalled());
      expect(getOauthClientRadio(/^connected app/i).checked).toBe(true);
      expect(getOauthClientRadio(/external client app/i).checked).toBe(false);

      clickContinue();
      expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
        expect.objectContaining({ oauthClient: 'CONNECTED_APP' }),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('remembers the choice and starts the next new org on it', async () => {
      enableEcaChoice();
      const { unmount, onAddOrgHandlerFn } = renderOpen();
      fireEvent.click(getOauthClientRadio(/external client app/i));
      clickContinue();
      expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
        expect.objectContaining({ oauthClient: 'ECA' }),
        expect.any(Function),
        expect.any(Function),
      );
      await waitFor(() => expect(localStoreItems.get('USER:ADD_ORG_OAUTH_CLIENT')).toBe('ECA'));
      unmount();

      renderOpen();
      await waitFor(() => expect(getOauthClientRadio(/external client app/i).checked).toBe(true));
    });

    it('keeps a choice made before the remembered one was read, also after the dialog is closed', async () => {
      enableEcaChoice();
      let resolveRemembered: (value: string) => void = () => undefined;
      localStore.getItem.mockReturnValueOnce(new Promise((resolve) => (resolveRemembered = resolve)));
      renderOpen();
      fireEvent.click(getOauthClientRadio(/external client app/i));

      await act(async () => resolveRemembered('CONNECTED_APP'));
      expect(getOauthClientRadio(/external client app/i).checked).toBe(true);

      fireEvent.click(screen.getByRole('button', { name: /add org/i }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: /add org/i }));
      expect(getOauthClientRadio(/external client app/i).checked).toBe(true);
    });

    it('preselects the client of the org being reconnected without remembering it', async () => {
      enableEcaChoice();
      localStoreItems.set('USER:ADD_ORG_OAUTH_CLIENT', 'CONNECTED_APP');
      const { onAddOrgHandlerFn } = renderOpen(buildOrg('https://acme.my.salesforce.com', { oauthClient: 'ECA' }));

      expect(getOauthClientRadio(/external client app/i).checked).toBe(true);
      clickContinue();
      expect(onAddOrgHandlerFn).toHaveBeenCalledWith(
        expect.objectContaining({ oauthClient: 'ECA' }),
        expect.any(Function),
        expect.any(Function),
      );
      expect(localStore.setItem).not.toHaveBeenCalled();
      expect(localStoreItems.get('USER:ADD_ORG_OAUTH_CLIENT')).toBe('CONNECTED_APP');
    });

    it('does not remember a choice made while reconnecting, nor keep it once the dialog is closed', async () => {
      enableEcaChoice();
      localStoreItems.set('USER:ADD_ORG_OAUTH_CLIENT', 'CONNECTED_APP');
      renderOpen(buildOrg('https://acme.my.salesforce.com', { oauthClient: 'ECA' }));

      fireEvent.click(getOauthClientRadio(/^connected app/i));
      expect(localStore.setItem).not.toHaveBeenCalled();

      // Closed without continuing, so the org is still on the external client app the next time
      fireEvent.click(screen.getByRole('button', { name: /add org/i }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: /add org/i }));
      expect(getOauthClientRadio(/external client app/i).checked).toBe(true);
    });

    it('treats an org with no stored client as the connected app when reconnecting', () => {
      enableEcaChoice();
      renderOpen(buildOrg('https://acme.my.salesforce.com'));
      expect(getOauthClientRadio(/^connected app/i).checked).toBe(true);
    });

    it('is offered to members who can only reconnect', () => {
      enableEcaChoice();
      canConnectOrgs = false;
      renderOpen(buildOrg('https://acme.my.salesforce.com'));
      expect(screen.getByText('Connection type')).toBeTruthy();
    });

    it('explains a missing package and retries with the connected app', async () => {
      enableEcaChoice();
      const { onAddOrgHandlerFn } = renderOpen();
      fireEvent.click(getOauthClientRadio(/external client app/i));
      clickContinue();

      const onError = onAddOrgHandlerFn.mock.calls[0][2];
      act(() => onError({ error: 'app_not_installed', oauthClient: 'ECA' }));

      expect(screen.getByText(/package is not installed in this org/)).toBeTruthy();
      expect(screen.getByRole('link', { name: /request for your admin/i }).getAttribute('href')).toBe(
        'https://docs.getjetstream.app/external-client-apps#ask-your-administrator-to-install-it',
      );

      fireEvent.click(screen.getByRole('button', { name: 'Connect with the connected app instead' }));
      expect(onAddOrgHandlerFn).toHaveBeenLastCalledWith(
        expect.objectContaining({ oauthClient: 'CONNECTED_APP' }),
        expect.any(Function),
        expect.any(Function),
      );
      expect(screen.queryByText(/package is not installed in this org/)).toBeNull();
      expect(getOauthClientRadio(/^connected app/i).checked).toBe(true);
      // Falling back for one org does not change what the user prefers for the next one
      expect(localStoreItems.get('USER:ADD_ORG_OAUTH_CLIENT')).toBe('ECA');
    });

    it('links to the package install before anything is attempted, for the org that was entered', () => {
      enableEcaChoice();
      const { onAddOrgHandlerFn } = renderOpen();
      const getInstallLink = () => screen.queryByRole('link', { name: 'Install the package' });
      expect(getInstallLink()?.getAttribute('href')).toBe('https://docs.getjetstream.app/external-client-apps#install-the-package');

      fireEvent.click(screen.getByLabelText('Custom Login URL'));
      fireEvent.change(getCustomUrlInput(), { target: { value: 'acme' } });
      expect(getInstallLink()?.getAttribute('href')).toBe(
        'https://docs.getjetstream.app/external-client-apps?domain=acme.my.salesforce.com#install-the-package',
      );

      // The error has its own install link
      fireEvent.click(getOauthClientRadio(/external client app/i));
      clickContinue();
      act(() => onAddOrgHandlerFn.mock.calls[0][2]({ error: 'app_not_installed', oauthClient: 'ECA' }));
      expect(getInstallLink()).toBeNull();
      expect(screen.getByRole('link', { name: 'Get the install link' })).toBeTruthy();
    });

    it('makes the connected app the main action while the error is shown, until another choice is made', () => {
      enableEcaChoice();
      const { onAddOrgHandlerFn } = renderOpen();
      fireEvent.click(getOauthClientRadio(/external client app/i));
      clickContinue();
      act(() => onAddOrgHandlerFn.mock.calls[0][2]({ error: 'app_not_installed', oauthClient: 'ECA' }));

      expect(screen.getByRole('button', { name: 'Connect with the connected app instead' }).className).toContain('slds-button_brand');
      expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Try again' }).className).toContain('slds-button_neutral');

      fireEvent.click(getOauthClientRadio(/^connected app/i));
      expect(screen.queryByText(/package is not installed in this org/)).toBeNull();
      expect(screen.getByRole('button', { name: 'Continue' }).className).toContain('slds-button_brand');
    });

    it('says reconnect when the org already exists', () => {
      enableEcaChoice();
      const { onAddOrgHandlerFn } = renderOpen(buildOrg('https://acme.my.salesforce.com', { oauthClient: 'ECA' }));
      clickContinue();
      act(() => onAddOrgHandlerFn.mock.calls[0][2]({ error: 'app_not_installed', oauthClient: 'ECA' }));
      expect(screen.getByRole('button', { name: 'Reconnect with the connected app instead' })).toBeTruthy();
    });

    it('ignores other errors', () => {
      enableEcaChoice();
      const { onAddOrgHandlerFn } = renderOpen();
      clickContinue();
      act(() => onAddOrgHandlerFn.mock.calls[0][2]({ error: 'something_else' }));
      expect(screen.queryByText(/package is not installed in this org/)).toBeNull();
    });

    it('does not offer the connected app after the connected app itself was refused', () => {
      enableEcaChoice();
      const { onAddOrgHandlerFn } = renderOpen();
      clickContinue();
      act(() => onAddOrgHandlerFn.mock.calls[0][2]({ error: 'app_not_installed', oauthClient: 'CONNECTED_APP' }));
      expect(screen.queryByRole('button', { name: 'Connect with the connected app instead' })).toBeNull();
    });

    it('shows the reason the server reported, which may be missing access instead of a missing package', () => {
      enableEcaChoice();
      const { onAddOrgHandlerFn } = renderOpen();
      fireEvent.click(getOauthClientRadio(/external client app/i));
      clickContinue();
      act(() =>
        onAddOrgHandlerFn.mock.calls[0][2]({
          error: 'app_not_installed',
          oauthClient: 'ECA',
          message: 'You may not have been given access to the app.',
        }),
      );
      expect(screen.getByText(/You may not have been given access to the app/)).toBeTruthy();
      expect(screen.queryByText(/package is not installed in this org/)).toBeNull();
    });

    it('offers the connected app when the server says the external client app is unavailable', () => {
      enableEcaChoice();
      const { onAddOrgHandlerFn } = renderOpen();
      fireEvent.click(getOauthClientRadio(/external client app/i));
      clickContinue();

      act(() => onAddOrgHandlerFn.mock.calls[0][2]({ error: 'eca_unavailable', oauthClient: 'ECA' }));
      expect(screen.getByText(/external client app is not available for this connection/)).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Connect with the connected app instead' }));
      expect(onAddOrgHandlerFn).toHaveBeenLastCalledWith(
        expect.objectContaining({ oauthClient: 'CONNECTED_APP' }),
        expect.any(Function),
        expect.any(Function),
      );
    });

    it('retries the exact login url that was attempted after the dialog was closed during the Salesforce login', async () => {
      enableEcaChoice();
      const { onAddOrgHandlerFn } = renderOpen();
      fireEvent.click(screen.getByLabelText('Custom Login URL'));
      fireEvent.change(getCustomUrlInput(), { target: { value: 'acme--uat' } });
      fireEvent.click(screen.getByRole('checkbox', { name: /advanced options/i }));
      fireEvent.click(screen.getByLabelText(/login=true/));
      fireEvent.click(getOauthClientRadio(/external client app/i));
      clickContinue();
      const attemptedOptions = onAddOrgHandlerFn.mock.calls[0][0];
      expect(attemptedOptions).toMatchObject({
        loginUrl: 'https://acme--uat.sandbox.my.salesforce.com',
        addLoginTrue: true,
        oauthClient: 'ECA',
      });

      // Closing the dialog resets the form
      fireEvent.click(screen.getByRole('button', { name: /add org/i }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull());

      act(() => onAddOrgHandlerFn.mock.calls[0][2]({ error: 'app_not_installed', oauthClient: 'ECA' }));

      // The dialog reopens showing what was attempted
      await waitFor(() => expect(screen.getByText(/package is not installed in this org/)).toBeTruthy());
      expect((screen.getByLabelText('Custom Login URL') as HTMLInputElement).checked).toBe(true);
      expect(getCustomUrlInput().value).toBe('acme--uat');
      // The docs build install links for the org that was attempted, and a sandbox needs its own install
      expect(screen.getByRole('link', { name: 'Get the install link' }).getAttribute('href')).toBe(
        'https://docs.getjetstream.app/external-client-apps?domain=acme--uat.sandbox.my.salesforce.com#install-the-package',
      );
      expect(screen.getByText(/install it in this sandbox/)).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Connect with the connected app instead' }));
      expect(onAddOrgHandlerFn).toHaveBeenLastCalledWith(
        { ...attemptedOptions, oauthClient: 'CONNECTED_APP' },
        expect.any(Function),
        expect.any(Function),
      );
    });
  });
});
