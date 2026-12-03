import { css } from '@emotion/react';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { Icon, List, useEscapeToCloseLayer } from '@jetstream/ui';
import { normalizeFolder } from '@jetstream/ui/db';
import { DragEvent, FunctionComponent, useId, useRef, useState } from 'react';

/** DataTransfer type a saved query card puts its key under while it is dragged onto a folder */
export const SAVED_QUERY_DRAG_TYPE = 'application/x-jetstream-saved-query';

/**
 * Which part of the saved query library is shown. Kept apart from folder names so any name a user types - even one that
 * looks like a reserved word - is just a folder.
 */
export type SavedQueryFolderSelection = { type: 'ALL' } | { type: 'UNFILED' } | { type: 'FOLDER'; name: string };

export const LIBRARY_ALL: SavedQueryFolderSelection = { type: 'ALL' };
export const LIBRARY_UNFILED: SavedQueryFolderSelection = { type: 'UNFILED' };

export function folderSelection(name: string): SavedQueryFolderSelection {
  return { type: 'FOLDER', name };
}

export function isSameFolderSelection(first: SavedQueryFolderSelection, second: SavedQueryFolderSelection) {
  return first.type === second.type && (first.type !== 'FOLDER' || first.name === (second as typeof first).name);
}

export interface SavedQueryLibrarySummary {
  total: number;
  unfiled: number;
  /** Includes folders created this session that no saved query is in yet (count 0) */
  folders: { name: string; count: number }[];
  /** Objects that have at least one saved query */
  objects: { name: string; label: string }[];
}

interface LibraryEntry {
  key: string;
  label: string;
  count: number;
  selection: SavedQueryFolderSelection;
}

export interface SavedQueryLibraryNavProps {
  library: SavedQueryLibrarySummary;
  selectedFolder: SavedQueryFolderSelection;
  onSelected: (selection: SavedQueryFolderSelection) => void;
  onCreateFolder: (folder: string) => void;
  /** A saved query card was dropped on a folder (`null` for "Not in a folder") */
  onQueryDropped: (key: string, folder: string | null) => void;
}

function getDropFolder(entry: LibraryEntry): string | null | undefined {
  if (entry.selection.type === 'FOLDER') {
    return entry.selection.name;
  }
  return entry.selection.type === 'UNFILED' ? null : undefined;
}

export const SavedQueryLibraryNav: FunctionComponent<SavedQueryLibraryNavProps> = ({
  library,
  selectedFolder,
  onSelected,
  onCreateFolder,
  onQueryDropped,
}) => {
  const inputId = useId();
  const newFolderButtonRef = useRef<HTMLButtonElement>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);

  const entries: LibraryEntry[] = [
    { key: 'all', label: 'All saved queries', count: library.total, selection: LIBRARY_ALL },
    ...library.folders.map(({ name, count }): LibraryEntry => ({
      key: `folder:${name}`,
      label: name,
      count,
      selection: folderSelection(name),
    })),
    { key: 'unfiled', label: 'Not in a folder', count: library.unfiled, selection: LIBRARY_UNFILED },
  ];

  // Escape abandons the new folder instead of closing the whole Query History modal
  useEscapeToCloseLayer(isCreating, () => stopCreating());

  /** Focus is only restored when the input unmounts while focused (Enter / Escape) - a blur has already moved it on */
  function stopCreating(restoreFocus = true) {
    setIsCreating(false);
    setNewFolderName('');
    if (restoreFocus) {
      window.setTimeout(() => newFolderButtonRef.current?.focus());
    }
  }

  function handleCreate() {
    const folder = normalizeFolder(newFolderName);
    if (folder) {
      onCreateFolder(folder);
    }
    stopCreating();
  }

  function handleSelected(key: string) {
    const entry = entries.find((item) => item.key === key);
    if (entry) {
      onSelected(entry.selection);
    }
  }

  /** The folder entry under the pointer - drag events are handled once here rather than on every row */
  function getEntryFromEvent(event: DragEvent<HTMLElement>) {
    const key = (event.target as HTMLElement).closest('li')?.querySelector<HTMLElement>('[data-library-entry]')?.dataset.libraryEntry;
    const entry = entries.find((item) => item.key === key);
    return entry && getDropFolder(entry) !== undefined ? entry : undefined;
  }

  function handleDragOver(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes(SAVED_QUERY_DRAG_TYPE)) {
      return;
    }
    const entry = getEntryFromEvent(event);
    if (entry) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    }
    setDropTargetKey(entry?.key ?? null);
  }

  function handleDragLeave(event: DragEvent<HTMLElement>) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDropTargetKey(null);
    }
  }

  function handleDrop(event: DragEvent<HTMLElement>) {
    setDropTargetKey(null);
    const entry = getEntryFromEvent(event);
    const key = event.dataTransfer.getData(SAVED_QUERY_DRAG_TYPE);
    if (entry && key) {
      event.preventDefault();
      onQueryDropped(key, getDropFolder(entry) ?? null);
    }
  }

  return (
    // Drop targets for a pointer-only shortcut - each card's Move to folder menu is the keyboard equivalent
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <nav
      aria-label="Saved query folders"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      css={css`
        li:has([data-drop-target='true']) {
          outline: 2px dashed var(--slds-g-color-brand-base-50, #0176d3);
          outline-offset: -2px;
          background-color: var(--slds-g-color-brand-base-95, #eef4ff);
        }
      `}
    >
      <div className="slds-grid slds-grid_vertical-align-center slds-grid_align-spread slds-p-around_x-small">
        <h2 className="slds-text-title_caps">Folders</h2>
        {!isCreating && (
          <button ref={newFolderButtonRef} type="button" className="slds-button" onClick={() => setIsCreating(true)}>
            <Icon type="utility" icon="add" className="slds-button__icon slds-button__icon_left" omitContainer />
            New folder
          </button>
        )}
      </div>
      {isCreating && (
        <form
          className="slds-p-horizontal_x-small slds-p-bottom_x-small"
          onSubmit={(event) => {
            event.preventDefault();
            handleCreate();
          }}
        >
          <label className="slds-assistive-text" htmlFor={inputId}>
            New folder name
          </label>
          <input
            id={inputId}
            className="slds-input"
            placeholder="Folder name"
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            value={newFolderName}
            onChange={(event) => setNewFolderName(event.target.value)}
            onBlur={() => {
              if (!normalizeFolder(newFolderName)) {
                stopCreating(false);
              }
            }}
          />
          <p className="slds-text-body_small slds-text-color_weak slds-m-top_xxx-small">
            Press Enter, then drag queries onto the folder or use Move to folder.
          </p>
        </form>
      )}
      <List
        ariaLabel="Saved query folders"
        items={entries}
        isActive={(entry: LibraryEntry) => isSameFolderSelection(entry.selection, selectedFolder)}
        onSelected={handleSelected}
        getContent={(entry: LibraryEntry) => ({
          key: entry.key,
          heading: (
            <span
              className="slds-grid slds-grid_vertical-align-center"
              css={css({ gap: '0.5rem' })}
              data-library-entry={entry.key}
              data-drop-target={dropTargetKey === entry.key}
            >
              <Icon
                type="utility"
                icon={entry.selection.type === 'ALL' ? 'favorite' : entry.selection.type === 'FOLDER' ? 'open_folder' : 'file'}
                className="slds-icon slds-icon_x-small slds-icon-text-default slds-no-flex"
                omitContainer
              />
              <span className="slds-truncate slds-col" title={entry.label}>
                {entry.label}
              </span>
              <span className="slds-text-color_weak slds-text-body_small slds-no-flex">
                <span className="slds-assistive-text">, </span>
                {formatNumber(entry.count)}
                <span className="slds-assistive-text"> {entry.count === 1 ? 'query' : 'queries'}</span>
              </span>
            </span>
          ),
        })}
      />
    </nav>
  );
};

export default SavedQueryLibraryNav;
