import { QueryHistoryItem, SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useCallback, useState } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryHistoryItemCard, QueryHistoryItemCardProps } from '../QueryHistoryItemCard';

vi.mock('../../../app/MonacoEditor', () => ({ MonacoEditor: () => null }));
vi.mock('../../RestoreQuery/RestoreQuery', () => ({ RestoreQuery: () => null }));
vi.mock('../SavedQueryFolderField', () => ({ SavedQueryFolderField: () => null }));

const ITEM = {
  key: 'qh_org-1:accountselectidfromaccount',
  hashedKey: 'hashed',
  org: 'org-1',
  sObject: 'Account',
  label: 'Account',
  customLabel: 'My accounts',
  soql: 'SELECT Id FROM Account',
  isTooling: false,
  isFavorite: true,
  runCount: 1,
  lastRun: new Date(Date.UTC(2026, 0, 1)),
  createdAt: new Date(Date.UTC(2026, 0, 1)),
  updatedAt: new Date(Date.UTC(2026, 0, 1)),
  folder: 'Cleanup',
} as QueryHistoryItem;

function renderCard(props: Partial<QueryHistoryItemCardProps> = {}) {
  const onSave = vi.fn();
  const result = render(
    <MemoryRouter>
      <QueryHistoryItemCard
        isOnSavedQueries
        item={ITEM}
        itemOrg={undefined}
        showOrg={false}
        onExecute={vi.fn()}
        onSave={onSave}
        startRestore={vi.fn()}
        endRestore={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  );
  const starButton = () => screen.getByRole('button', { name: 'Saved query' });
  return { ...result, onSave, starButton };
}

describe('QueryHistoryItemCard un-save on the Saved tab', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits before removing so the user can undo', () => {
    const { onSave, starButton } = renderCard();

    fireEvent.click(starButton());
    expect(screen.getByText('Removed from saved queries.')).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(onSave).toHaveBeenCalledWith(ITEM, false);
  });

  it('starring again during the undo window cancels the removal', () => {
    const { onSave, starButton } = renderCard();

    fireEvent.click(starButton());
    fireEvent.click(starButton());

    expect(starButton().getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText('Removed from saved queries.')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(onSave).not.toHaveBeenCalled();
  });

  it('still removes the query when the card unmounts during the undo window', () => {
    const { onSave, starButton, unmount } = renderCard();

    fireEvent.click(starButton());
    unmount();

    expect(onSave).toHaveBeenCalledWith(ITEM, false);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('editing during the undo window cancels the removal', () => {
    const { onSave, starButton } = renderCard({ itemOrg: { uniqueId: 'org-1' } as SalesforceOrgUi });

    fireEvent.click(starButton());
    fireEvent.click(screen.getByRole('button', { name: 'Edit query' }));
    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.queryByText('Removed from saved queries.')).toBeNull();
  });
});

/** Two cards sharing the modal's single-edit lock */
function TwoCards() {
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const handleEditingChange = useCallback((cardId: string, isEditing: boolean) => {
    setEditingCardId((prev) => (isEditing ? cardId : prev === cardId ? null : prev));
  }, []);
  const sharedProps = {
    isOnSavedQueries: true,
    itemOrg: { uniqueId: 'org-1' } as SalesforceOrgUi,
    showOrg: false,
    editingCardId,
    onEditingChange: handleEditingChange,
    onExecute: vi.fn(),
    onSave: vi.fn(),
    startRestore: vi.fn(),
    endRestore: vi.fn(),
  };
  return (
    <MemoryRouter>
      <QueryHistoryItemCard {...sharedProps} item={ITEM} />
      <QueryHistoryItemCard {...sharedProps} item={{ ...ITEM, key: 'qh_org-1:other', customLabel: 'Other' }} />
    </MemoryRouter>
  );
}

describe('QueryHistoryItemCard edit lock', () => {
  it('only lets one card edit at a time, so Escape always cancels the edit in view', () => {
    render(<TwoCards />);
    const [firstEdit, secondEdit] = screen.getAllByRole('button', { name: 'Edit query' });

    fireEvent.click(firstEdit);

    expect(screen.getAllByRole('button', { name: 'Edit query' })).toHaveLength(1);
    expect(secondEdit.getAttribute('aria-disabled')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    const editButtons = screen.getAllByRole('button', { name: 'Edit query' });
    expect(editButtons).toHaveLength(2);
    expect(editButtons.map((button) => button.getAttribute('aria-disabled'))).not.toContain('true');
  });
});

describe('QueryHistoryItemCard folder', () => {
  it('shows the folder of a saved query', () => {
    renderCard();

    expect(screen.getByText('Cleanup')).toBeTruthy();
  });

  it('hides the folder an un-saved query kept from when it was saved', () => {
    renderCard({ isOnSavedQueries: false, item: { ...ITEM, isFavorite: false } });

    expect(screen.queryByText('Cleanup')).toBeNull();
  });

  it('opens the folder when its chip is clicked', () => {
    const onFolderSelected = vi.fn();
    renderCard({ isOnSavedQueries: false, onFolderSelected });

    fireEvent.click(screen.getByRole('button', { name: 'Open folder Cleanup' }));
    expect(onFolderSelected).toHaveBeenCalledWith('Cleanup');
  });

  it('moves the query to another folder, or out of its folder, from the Move to folder menu', () => {
    const onMoveToFolder = vi.fn();
    renderCard({ folders: ['Cleanup', 'Reports'], onMoveToFolder });

    fireEvent.click(screen.getByRole('button', { name: 'Move to folder' }));
    expect(screen.queryByRole('menuitem', { name: 'Cleanup' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reports' }));
    expect(onMoveToFolder).toHaveBeenCalledWith(ITEM, 'Reports');

    fireEvent.click(screen.getByRole('button', { name: 'Move to folder' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Not in a folder' }));
    expect(onMoveToFolder).toHaveBeenLastCalledWith(ITEM, null);
  });

  it('puts the query key on the drag so a folder can receive it', () => {
    renderCard({ folders: ['Reports'], onMoveToFolder: vi.fn() });
    const setData = vi.fn();
    const setDragImage = vi.fn();

    fireEvent.dragStart(screen.getByRole('button', { name: /Drag to move to a folder/ }), {
      dataTransfer: { setData, setDragImage, effectAllowed: '' },
    });
    expect(setData).toHaveBeenCalledWith('application/x-jetstream-saved-query', ITEM.key);
    // A compact label with the query name, not a snapshot of the card (which also caught the cards below it)
    expect((setDragImage.mock.calls[0][0] as HTMLElement).textContent).toBe('My accounts');
  });
});
