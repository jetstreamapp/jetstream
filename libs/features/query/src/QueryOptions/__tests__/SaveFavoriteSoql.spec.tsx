import { QueryHistoryItem, SalesforceOrgUi } from '@jetstream/types';
import { fireToast } from '@jetstream/ui';
import { queryHistoryDb } from '@jetstream/ui/db';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SaveFavoriteSoql from '../SaveFavoriteSoql';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
}));

vi.mock('@jetstream/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui')>()),
  fireToast: vi.fn(),
}));

vi.mock('@jetstream/ui-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui-core')>()),
  MonacoEditor: () => null,
  SavedQueryFolderField: () => null,
}));

vi.mock('@jetstream/ui/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui/db')>()),
  queryHistoryDb: { getOrInitQueryHistoryItem: vi.fn(), saveQueryHistoryItem: vi.fn(), setAsFavorite: vi.fn() },
}));

const ITEM = { key: 'qh_1', label: 'Account', customLabel: null, isFavorite: false, folder: null } as unknown as QueryHistoryItem;

async function openPopover() {
  render(
    <SaveFavoriteSoql
      selectedOrg={{ uniqueId: 'org' } as SalesforceOrgUi}
      isTooling={false}
      soql="SELECT Id FROM Account"
      sObject="Account"
      sObjectLabel="Account"
      onOpenHistory={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /Save/ }));
  const nameInput = (await screen.findByPlaceholderText('Choose a name')) as HTMLInputElement;
  await waitFor(() => expect(nameInput.value).toBe('Account'));
  // the popover's own trigger is also named "Save"
  const saveButton = document.querySelector('button[type="submit"]') as HTMLButtonElement;
  return { nameInput, saveButton };
}

describe('SaveFavoriteSoql', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(queryHistoryDb.getOrInitQueryHistoryItem).mockResolvedValue(ITEM);
  });

  it('saves once and then shows the query as saved', async () => {
    vi.mocked(queryHistoryDb.saveQueryHistoryItem).mockResolvedValue({ ...ITEM, customLabel: 'My query', isFavorite: true });
    const { nameInput, saveButton } = await openPopover();
    fireEvent.change(nameInput, { target: { value: 'My query' } });

    fireEvent.click(saveButton);

    await waitFor(() => expect(saveButton.textContent).toContain('Saved'));
    expect(saveButton.getAttribute('aria-disabled')).toBe('true');
    expect(queryHistoryDb.saveQueryHistoryItem).toHaveBeenCalledTimes(1);
  });

  it('allows trying again when the query could not be saved', async () => {
    vi.mocked(queryHistoryDb.saveQueryHistoryItem).mockRejectedValue(new Error('QuotaExceededError'));
    const { saveButton } = await openPopover();

    fireEvent.click(saveButton);

    await waitFor(() => expect(fireToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await waitFor(() => expect(saveButton.getAttribute('aria-disabled')).toBeNull());
    expect(saveButton.textContent).toBe('Save');
  });

  it.each(['', '   '])('does not save with a name of "%s"', async (name) => {
    const { nameInput, saveButton } = await openPopover();
    fireEvent.change(nameInput, { target: { value: name } });

    fireEvent.click(saveButton);
    fireEvent.submit(document.getElementById('save-favorite-form') as HTMLFormElement);

    expect(saveButton.getAttribute('aria-disabled')).toBe('true');
    expect(queryHistoryDb.saveQueryHistoryItem).not.toHaveBeenCalled();
  });
});
