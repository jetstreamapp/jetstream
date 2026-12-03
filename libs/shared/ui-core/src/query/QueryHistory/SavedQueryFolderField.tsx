import { ListItem } from '@jetstream/types';
import { ComboboxWithItems } from '@jetstream/ui';
import { getDexieDb, normalizeFolder } from '@jetstream/ui/db';
import { useLiveQuery } from 'dexie-react-hooks';
import { useMemo } from 'react';

const EMPTY_FOLDERS: string[] = [];

export function sortFolderNames(folders: string[]) {
  return [...folders].sort((first, second) => first.localeCompare(second, undefined, { sensitivity: 'base' }));
}

/** Sorted, keeping the first spelling of names that only differ in letter case */
function uniqueFolderNames(folders: string[]) {
  const byLowerCase = new Map<string, string>();
  for (const folder of folders) {
    if (!byLowerCase.has(folder.toLowerCase())) {
      byLowerCase.set(folder.toLowerCase(), folder);
    }
  }
  return sortFolderNames(Array.from(byLowerCase.values()));
}

function toListItem(value: string): ListItem {
  return { id: value, label: value, value };
}

/** Every folder used by any saved query (across all orgs), offered when filing a query */
export function useSavedQueryFolders() {
  return useLiveQuery(
    () =>
      getDexieDb()
        .query_history.where('isFavoriteIdx')
        .equals('true')
        .toArray()
        .then((items) =>
          sortFolderNames(Array.from(new Set(items.map(({ folder }) => folder).filter((folder): folder is string => !!folder)))),
        ),
    [],
    EMPTY_FOLDERS,
  );
}

export interface SavedQueryFolderFieldProps {
  id: string;
  value: string | null;
  /** Folders to offer beyond the ones saved queries already use, e.g. an empty folder just created in the library */
  extraFolders?: string[];
  onChange: (value: string | null) => void;
}

/** Folder for a saved query - pick one other saved queries already use, so naming stays consistent, or create one */
export function SavedQueryFolderField({ id, value, extraFolders = EMPTY_FOLDERS, onChange }: SavedQueryFolderFieldProps) {
  const savedFolders = useSavedQueryFolders();

  // The current folder may be one created in this edit that no saved query uses yet. Names are unique ignoring case,
  // so a folder that only differs in case is listed once - under the current value's spelling, so it stays selected
  const folders = useMemo(
    () => uniqueFolderNames([...(value ? [value] : []), ...savedFolders, ...extraFolders]),
    [savedFolders, extraFolders, value],
  );
  const folderItems = useMemo(() => folders.map(toListItem), [folders]);

  function setFolder(folder: string | null) {
    onChange(normalizeFolder(folder));
  }

  return (
    <ComboboxWithItems
      comboboxProps={{
        label: 'Folder',
        placeholder: folders.length ? 'Choose or create a folder' : 'Create a folder',
        noItemsPlaceholder: 'Type a name to create a folder',
        usePortal: true,
        showClearButton: true,
        inputProps: { id },
        onClear: () => setFolder(null),
      }}
      items={folderItems}
      selectedItemId={value}
      createItem={{ getLabel: (text) => `Create folder "${text}"`, onCreate: setFolder }}
      onSelected={(item) => setFolder(item.value)}
    />
  );
}
