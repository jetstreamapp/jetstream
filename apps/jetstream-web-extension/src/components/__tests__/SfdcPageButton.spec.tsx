import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chromeStorageOptions, chromeSyncStorage, UserProfileState } from '../../utils/extension.store';
import type { MessageRequest } from '../../utils/extension.types';
import { getMyDomainHostForPage, initializeOrgForHost, sendMessage } from '../../utils/web-extension.utils';
import { SfdcPageButton } from '../SfdcPageButton';

vi.mock('../../utils/extension.store', async () => {
  const { atom } = await import('jotai');
  return { chromeStorageOptions: atom({}), chromeSyncStorage: atom({}), UserProfileState: atom(null) };
});
vi.mock('../../utils/web-extension.utils', () => ({
  getMyDomainHostForPage: vi.fn(),
  initializeOrgForHost: vi.fn(),
  sendMessage: vi.fn(),
  setPageSessionBinding: vi.fn(),
}));
vi.mock('../SalesforcePageTools', async (importOriginal) => ({
  ConfirmAccount: (await importOriginal<typeof import('../SalesforcePageTools')>()).ConfirmAccount,
  PageToolsMenu: () => <div>Tools menu</div>,
}));

const host = 'acme.my.salesforce.com';

/** jsdom cannot dispatch a trusted event, so hand one straight to the button's React click handler */
function clickAsUser(element: HTMLElement) {
  const propsKey = Object.keys(element).find((key) => key.startsWith('__reactProps$')) as keyof HTMLElement;
  const { onClick } = element[propsKey] as unknown as { onClick: (event: { isTrusted: boolean }) => void };
  act(() => onClick({ isTrusted: true }));
}

describe('SfdcPageButton', () => {
  let needsConfirmation: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    document.body.classList.add('sfdcBody');
    needsConfirmation = true;
    vi.mocked(getMyDomainHostForPage).mockReturnValue(host);
    vi.mocked(initializeOrgForHost).mockResolvedValue({ uniqueId: 'org-user', username: 'admin@acme.test' } as never);
    vi.mocked(sendMessage).mockImplementation((async ({ message }: MessageRequest) => {
      switch (message) {
        case 'GET_PAGE_SESSION':
          return { host, sessionBinding: 'binding', needsConfirmation };
        case 'GET_SESSION_USERNAME':
          return { username: 'admin@acme.test' };
        case 'CONFIRM_PAGE_SESSION':
          needsConfirmation = false;
          return undefined;
        default:
          return undefined;
      }
    }) as never);
  });

  afterEach(() => {
    document.body.classList.remove('sfdcBody');
  });

  function renderButton() {
    const store = createStore();
    store.set(chromeStorageOptions as never, { enabled: true } as never);
    store.set(
      chromeSyncStorage as never,
      {
        authTokens: { loggedIn: true },
        buttonPosition: { location: 'right', position: 210, opacity: 0.25, inactiveSize: 25, activeScale: 1.5 },
      } as never,
    );
    store.set(UserProfileState as never, null as never);
    render(
      <Provider store={store}>
        <SfdcPageButton />
      </Provider>,
    );
    fireEvent.click(screen.getByLabelText('Open Jetstream tools'));
  }

  it('connects to Salesforce only after the user confirms the account', async () => {
    renderButton();
    const confirmButton = await screen.findByText('Use this account');
    expect(screen.getByText(/admin@acme\.test/)).toBeTruthy();

    // A scripted click is not the user's answer
    fireEvent.click(confirmButton);
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'CONFIRM_PAGE_SESSION' }));
    expect(initializeOrgForHost).not.toHaveBeenCalled();

    clickAsUser(confirmButton);
    expect(await screen.findByText('Tools menu')).toBeTruthy();
    expect(sendMessage).toHaveBeenCalledWith({ message: 'CONFIRM_PAGE_SESSION', data: { sessionBinding: 'binding' } });
    expect(initializeOrgForHost).toHaveBeenCalledWith(host);
  });

  it('connects right away when there is nothing to confirm', async () => {
    needsConfirmation = false;
    renderButton();
    expect(await screen.findByText('Tools menu')).toBeTruthy();
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'GET_SESSION_USERNAME' }));
  });

  it('picks up a confirmation made in another tab when the menu is opened again', async () => {
    renderButton();
    await screen.findByText('Use this account');
    needsConfirmation = false;
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByText('Use this account')).toBeNull());
    fireEvent.click(screen.getByLabelText('Open Jetstream tools'));
    expect(await screen.findByText('Tools menu')).toBeTruthy();
  });
});
