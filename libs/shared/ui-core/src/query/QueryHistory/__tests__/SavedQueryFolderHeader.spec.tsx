import { queryHistoryDb } from '@jetstream/ui/db';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SavedQueryFolderHeader } from '../SavedQueryFolderHeader';

vi.mock('@jetstream/ui/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jetstream/ui/db')>();
  return {
    ...actual,
    queryHistoryDb: { ...actual.queryHistoryDb, renameSavedQueryFolder: vi.fn(), removeSavedQueryFolder: vi.fn() },
  };
});

const renameMock = vi.mocked(queryHistoryDb.renameSavedQueryFolder);
const removeMock = vi.mocked(queryHistoryDb.removeSavedQueryFolder);

function renderHeader(count = 2) {
  const onRenamed = vi.fn();
  const onRemoved = vi.fn();
  render(<SavedQueryFolderHeader folder="Cleanup" count={count} orgUniqueId="org-1" onRenamed={onRenamed} onRemoved={onRemoved} />);
  return { onRenamed, onRemoved };
}

describe('SavedQueryFolderHeader', () => {
  beforeEach(() => {
    renameMock.mockReset();
    removeMock.mockReset();
  });

  it('asks for confirmation before removing, and removes only within the org scope', async () => {
    const { onRemoved } = renderHeader();

    fireEvent.click(screen.getByRole('button', { name: 'Remove folder' }));
    expect(removeMock).not.toHaveBeenCalled();
    expect(screen.getByText('Remove this folder? Its 2 queries stay saved.')).toBeTruthy();

    removeMock.mockResolvedValue();
    fireEvent.click(screen.getByRole('button', { name: 'Remove folder' }));

    await waitFor(() => expect(onRemoved).toHaveBeenCalled());
    expect(removeMock).toHaveBeenCalledWith('Cleanup', 'org-1');
  });

  it('words the confirmation for an empty folder', () => {
    renderHeader(0);
    fireEvent.click(screen.getByRole('button', { name: 'Remove folder' }));
    expect(screen.getByText('Remove this empty folder?')).toBeTruthy();
  });

  it('says a single query stays saved', () => {
    renderHeader(1);
    fireEvent.click(screen.getByRole('button', { name: 'Remove folder' }));
    expect(screen.getByText('Remove this folder? Its 1 query stays saved.')).toBeTruthy();
  });

  it('cancelling the confirmation removes nothing', () => {
    renderHeader();

    fireEvent.click(screen.getByRole('button', { name: 'Remove folder' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(removeMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Rename folder/ })).toBeTruthy();
  });

  it('reports the folder name the rename ended up with', async () => {
    const { onRenamed } = renderHeader();
    renameMock.mockResolvedValue('Reports');

    fireEvent.click(screen.getByRole('button', { name: /Rename folder/ }));
    fireEvent.change(screen.getByLabelText('Folder name'), { target: { value: 'reports' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));

    await waitFor(() => expect(onRenamed).toHaveBeenCalledWith('Reports'));
    expect(renameMock).toHaveBeenCalledWith('Cleanup', 'reports', 'org-1');
  });

  it('leaves rename mode when the rename resolves back to the same folder name', async () => {
    const { onRenamed } = renderHeader();
    renameMock.mockResolvedValue('Cleanup');

    fireEvent.click(screen.getByRole('button', { name: /Rename folder/ }));
    fireEvent.change(screen.getByLabelText('Folder name'), { target: { value: 'cleanup' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));

    await waitFor(() => expect(onRenamed).toHaveBeenCalledWith('Cleanup'));
    expect(await screen.findByRole('button', { name: /Rename folder/ })).toBeTruthy();
    expect(screen.queryByLabelText('Folder name')).toBeNull();
  });

  it('shows an error when the rename fails', async () => {
    renderHeader();
    renameMock.mockRejectedValue(new Error('boom'));

    fireEvent.click(screen.getByRole('button', { name: /Rename folder/ }));
    fireEvent.change(screen.getByLabelText('Folder name'), { target: { value: 'Reports' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));

    expect((await screen.findByRole('alert')).textContent).toContain('Failed to rename the folder');
  });
});
