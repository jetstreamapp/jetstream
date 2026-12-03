import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIBRARY_ALL, SAVED_QUERY_DRAG_TYPE, SavedQueryLibraryNav, SavedQueryLibrarySummary } from '../SavedQueryLibraryNav';

const LIBRARY: SavedQueryLibrarySummary = {
  total: 3,
  unfiled: 1,
  folders: [{ name: 'Cleanup', count: 2 }],
  objects: [],
};

function renderNav() {
  const onCreateFolder = vi.fn();
  const onQueryDropped = vi.fn();
  render(
    <>
      <SavedQueryLibraryNav
        library={LIBRARY}
        selectedFolder={LIBRARY_ALL}
        onSelected={vi.fn()}
        onCreateFolder={onCreateFolder}
        onQueryDropped={onQueryDropped}
      />
      <input aria-label="Elsewhere" />
    </>,
  );
  return { onCreateFolder, onQueryDropped };
}

function startCreating() {
  fireEvent.click(screen.getByRole('button', { name: 'New folder' }));
  return screen.getByLabelText('New folder name');
}

function dropQueryOn(label: string, key = 'qh_org-1:query') {
  const target = screen.getByText(label);
  const dataTransfer = { types: [SAVED_QUERY_DRAG_TYPE], getData: () => key, dropEffect: 'none' };
  fireEvent.dragOver(target, { dataTransfer });
  fireEvent.drop(target, { dataTransfer });
}

describe('SavedQueryLibraryNav', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates a folder on Enter and returns focus to the New folder button', () => {
    const { onCreateFolder } = renderNav();
    const input = startCreating();

    fireEvent.change(input, { target: { value: '  Reports ' } });
    fireEvent.submit(input);
    act(() => {
      vi.runAllTimers();
    });

    expect(onCreateFolder).toHaveBeenCalledWith('Reports');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'New folder' }));
  });

  it('abandons a blank folder on blur without pulling focus back', () => {
    const { onCreateFolder } = renderNav();
    const input = startCreating();
    const elsewhere = screen.getByLabelText('Elsewhere');

    elsewhere.focus();
    fireEvent.blur(input, { relatedTarget: elsewhere });
    act(() => {
      vi.runAllTimers();
    });

    expect(screen.queryByLabelText('New folder name')).toBeNull();
    expect(onCreateFolder).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(elsewhere);
  });

  it('files a dropped query into a folder, or out of every folder', () => {
    const { onQueryDropped } = renderNav();

    dropQueryOn('Cleanup');
    dropQueryOn('Not in a folder');

    expect(onQueryDropped.mock.calls).toEqual([
      ['qh_org-1:query', 'Cleanup'],
      ['qh_org-1:query', null],
    ]);
  });

  it('ignores a drop on All saved queries', () => {
    const { onQueryDropped } = renderNav();

    dropQueryOn('All saved queries');

    expect(onQueryDropped).not.toHaveBeenCalled();
  });
});
