import { act, fireEvent, render, screen } from '@testing-library/react';
import { atom } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeOrgForHost, sendMessage } from '../../utils/web-extension.utils';
import { SfdcPageButton } from '../SfdcPageButton';

vi.mock('../../utils/extension.store', () => ({
  chromeStorageOptions: atom({ enabled: true }),
  chromeSyncStorage: atom({
    authTokens: { loggedIn: true },
    buttonPosition: { location: 'right', position: 100, opacity: 0.5, inactiveSize: 25, activeScale: 1.5 },
  }),
  UserProfileState: atom(null),
}));
vi.mock('../../utils/web-extension.utils', () => ({
  getMyDomainHostForPage: () => 'example.my.salesforce.com',
  initializeOrgForHost: vi.fn(),
  sendMessage: vi.fn(),
  setPageSessionBinding: vi.fn(),
}));
vi.mock('../SalesforcePageTools', () => ({
  ConfirmAccount: () => <button>Use this account</button>,
  PageToolsMenu: () => <button>Actions</button>,
}));

const SESSION = { host: 'example.my.salesforce.com', sessionBinding: 'binding-1', needsConfirmation: false };

describe('SfdcPageButton focus', () => {
  let salesforceInput: HTMLInputElement;
  let finishLoadingOrg: () => void;

  beforeEach(() => {
    document.body.classList.add('sfdcBody');
    // Stands in for a field on the host Salesforce page, outside the panel
    salesforceInput = document.createElement('input');
    document.body.appendChild(salesforceInput);
    vi.mocked(sendMessage).mockImplementation((async ({ message }: { message: string }) =>
      message === 'GET_PAGE_SESSION' ? SESSION : undefined) as unknown as typeof sendMessage);
    vi.mocked(initializeOrgForHost).mockReturnValue(
      new Promise((resolve) => {
        finishLoadingOrg = () => resolve({ uniqueId: 'org-1' } as Awaited<ReturnType<typeof initializeOrgForHost>>);
      }),
    );
  });

  afterEach(() => {
    document.body.classList.remove('sfdcBody');
    salesforceInput.remove();
  });

  async function openPanel() {
    await act(async () => {
      render(<SfdcPageButton />);
    });
    const launcher = screen.getByTestId('jetstream-ext-page-button');
    await act(async () => fireEvent.click(launcher));
    return launcher;
  }

  it('holds focus in the panel while loading, then moves it to the first control', async () => {
    await openPanel();
    expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'Jetstream' }));

    await act(async () => finishLoadingOrg());

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Actions' }));
  });

  it('does not take focus from a Salesforce field when the panel finishes loading', async () => {
    await openPanel();
    salesforceInput.focus();

    await act(async () => finishLoadingOrg());

    expect(screen.getByRole('button', { name: 'Actions' })).toBeTruthy();
    expect(document.activeElement).toBe(salesforceInput);
  });

  it('returns focus to the launcher when Escape is pressed in the panel', async () => {
    const launcher = await openPanel();
    await act(async () => finishLoadingOrg());

    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions' }), { key: 'Escape' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(launcher);
  });

  it('leaves focus in the Salesforce field when Escape is pressed there', async () => {
    await openPanel();
    salesforceInput.focus();

    fireEvent.keyDown(salesforceInput, { key: 'Escape' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(salesforceInput);
  });
});
