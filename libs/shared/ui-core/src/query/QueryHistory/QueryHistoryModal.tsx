/* eslint-disable @typescript-eslint/no-explicit-any */
import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { multiWordObjectFilter } from '@jetstream/shared/utils';
import { ListItem, QueryHistoryItem, QueryHistorySelection, SalesforceOrgUi, UpDown } from '@jetstream/types';
import { ComboboxWithItems, EmptyState, Grid, GridCol, Icon, List, Modal, SearchInput, Spinner } from '@jetstream/ui';
import { salesforceOrgsById } from '@jetstream/ui/app-state';
import { dataSync, getDexieDb, queryHistoryDb } from '@jetstream/ui/db';
import { useLiveQuery } from 'dexie-react-hooks';
import { useAtomValue } from 'jotai';
import uniq from 'lodash/uniq';
import uniqBy from 'lodash/uniqBy';
import { createRef, forwardRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fromQueryHistoryState } from '../..';
import QueryHistoryEmptyState from './QueryHistoryEmptyState';
import { QueryHistoryExportPopover } from './QueryHistoryExportPopover';
import QueryHistoryItemCard from './QueryHistoryItemCard';
import QueryHistoryWhichOrg from './QueryHistoryWhichOrg';
import QueryHistoryWhichType from './QueryHistoryWhichType';
import { sortFolderNames, useSavedQueryFolders } from './SavedQueryFolderField';
import { SavedQueryFolderHeader } from './SavedQueryFolderHeader';
import {
  folderSelection,
  LIBRARY_ALL,
  SavedQueryFolderSelection,
  SavedQueryLibraryNav,
  SavedQueryLibrarySummary,
} from './SavedQueryLibraryNav';

const SHOWING_STEP = 25;
const SOBJECT_ALL = 'ALL';

const EMPTY_LIBRARY: SavedQueryLibrarySummary = { total: 0, unfiled: 0, folders: [], objects: [] };

const SEARCH_FIELDS: (keyof QueryHistoryItem)[] = ['label', 'customLabel', 'soql'];
/** The folder only counts once a query is saved - an un-saved query keeps it in case it is saved again */
const SAVED_SEARCH_FIELDS: (keyof QueryHistoryItem)[] = [...SEARCH_FIELDS, 'folder'];

/** Makes a filter that is narrowing the list hard to miss */
const activeFilterCss = css`
  .slds-input {
    background-color: var(--slds-g-color-warning-container-1, #fef1cd);
    border-color: var(--slds-g-color-border-warning-1, #dd7a01);
    font-weight: 600;
  }
`;

const defaultSelectedObject: QueryHistorySelection = {
  key: SOBJECT_ALL,
  name: 'All',
  label: 'All Objects',
  isTooling: false,
};

const SQL_FILTER_INPUT_ID = 'query-history-sql-filter';

export type QueryHistoryType = 'HISTORY' | 'SAVED';
export type WhichOrgType = 'ALL' | 'SELECTED';

export interface QueryHistoryRef {
  open: (type: fromQueryHistoryState.QueryHistoryType) => void;
}

export interface QueryHistoryProps {
  className?: string;
  selectedOrg: SalesforceOrgUi;
  initialType?: QueryHistoryType;
  onRestore?: (soql: string, tooling: boolean) => void;
  onclose: () => void;
}

export const QueryHistoryModal = forwardRef<any, QueryHistoryProps>(({ selectedOrg, initialType, onRestore, onclose }, _ref) => {
  const [whichType, setWhichType] = useState<QueryHistoryType>(() => initialType || 'HISTORY');
  const [whichOrg, setWhichOrg] = useState<WhichOrgType>('SELECTED');
  const orgsById = useAtomValue(salesforceOrgsById);
  const ulRef = createRef<HTMLUListElement>();
  const isSavedView = whichType === 'SAVED';

  const [selectedObject, setSelectedObject] = useState(SOBJECT_ALL);
  const [selectedFolder, setSelectedFolder] = useState<SavedQueryFolderSelection>(LIBRARY_ALL);
  /** A folder that was just renamed, so its new header takes focus instead of dropping it */
  const [renamedFolder, setRenamedFolder] = useState<string | null>(null);
  /** Folders created with "New folder" that no saved query is in yet - they last until the modal closes */
  const [newFolders, setNewFolders] = useState<string[]>([]);
  const allOrgFolders = useSavedQueryFolders();

  const selectObjectsList = useLiveQuery(
    () =>
      getDexieDb()
        ._query_history_object.orderBy('sObject')
        .filter((item) => whichOrg === 'ALL' || item.org === selectedOrg.uniqueId)
        .toArray()
        .then((items) => [
          defaultSelectedObject,
          ...uniqBy(items, 'sObject').map((item): QueryHistorySelection => ({
            key: item.sObject,
            name: item.sObject,
            label: item.sObjectLabel,
            isTooling: item.isTooling === 'true',
          })),
        ]),
    [whichOrg],
    [] as QueryHistorySelection[],
  );

  /** Folders (with counts) and objects across the saved queries in the current org scope */
  const savedLibrary = useLiveQuery(
    () =>
      (whichOrg === 'ALL'
        ? getDexieDb().query_history.where('isFavoriteIdx').equals('true')
        : getDexieDb().query_history.where({ org: selectedOrg.uniqueId, isFavoriteIdx: 'true' })
      )
        .toArray()
        .then((items): SavedQueryLibrarySummary => {
          const folderCounts = new Map<string, number>();
          let unfiled = 0;
          for (const { folder } of items) {
            if (folder) {
              folderCounts.set(folder, (folderCounts.get(folder) || 0) + 1);
            } else {
              unfiled++;
            }
          }
          return {
            total: items.length,
            unfiled,
            folders: Array.from(folderCounts, ([name, count]) => ({ name, count })),
            objects: uniqBy(items, 'sObject')
              .map(({ sObject, label }) => ({ name: sObject, label }))
              .sort((first, second) => first.label.localeCompare(second.label, undefined, { sensitivity: 'base' })),
          };
        }),
    [whichOrg, selectedOrg.uniqueId],
    EMPTY_LIBRARY,
  );

  const library = useMemo((): SavedQueryLibrarySummary => {
    const existing = new Set(savedLibrary.folders.map(({ name }) => name.toLowerCase()));
    const emptyFolders = newFolders.filter((name) => !existing.has(name.toLowerCase())).map((name) => ({ name, count: 0 }));
    const folders = [...savedLibrary.folders, ...emptyFolders];
    const sortedNames = sortFolderNames(folders.map(({ name }) => name));
    return { ...savedLibrary, folders: sortedNames.map((name) => folders.find((folder) => folder.name === name)!) };
  }, [savedLibrary, newFolders]);
  const folderNames = useMemo(() => library.folders.map(({ name }) => name), [library.folders]);

  // A selection that no longer exists (its last query was moved out) falls back to everything,
  // rather than hiding every query behind a filter the UI no longer shows
  const activeFolder =
    selectedFolder.type !== 'FOLDER' || library.folders.some(({ name }) => name === selectedFolder.name) ? selectedFolder : LIBRARY_ALL;
  // Same for an object picked on History (or dropped by an org scope change) that has no saved queries - the object
  // picker could not show it, so it must not filter the saved queries either
  const activeObject =
    !isSavedView || selectedObject === SOBJECT_ALL || library.objects.some(({ name }) => name === selectedObject)
      ? selectedObject
      : SOBJECT_ALL;

  const [isRestoring, setIsRestoring] = useState(false);
  const [sObjectFilterValue, setSObjectFilterValue] = useState('');
  const [filteredSelectObjectsList, setFilteredSelectObjectsList] = useState(selectObjectsList);

  const [sqlFilterValue, setSqlFilterValue] = useState('');
  const [showingUpTo, setShowingUpTo] = useState(SHOWING_STEP);
  const [refreshCounter, setRefreshCounter] = useState(0);
  const [editingCardId, setEditingCardId] = useState<string | null>(null);

  const handleCardEditingChange = useCallback((cardId: string, isEditing: boolean) => {
    setEditingCardId((prev) => (isEditing ? cardId : prev === cardId ? null : prev));
  }, []);

  const filterRecordsFn = useCallback(
    (item: QueryHistoryItem) => {
      if (activeObject !== SOBJECT_ALL && item.sObject !== activeObject) {
        return false;
      }
      if (whichOrg === 'SELECTED' && item.org !== selectedOrg.uniqueId) {
        return false;
      }
      if (whichType === 'SAVED') {
        if (!item.isFavorite) {
          return false;
        }
        if (activeFolder.type === 'UNFILED' ? !!item.folder : activeFolder.type === 'FOLDER' && item.folder !== activeFolder.name) {
          return false;
        }
      }
      if (sqlFilterValue) {
        return multiWordObjectFilter<QueryHistoryItem>(item.isFavorite ? SAVED_SEARCH_FIELDS : SEARCH_FIELDS, sqlFilterValue)(item);
      }
      return true;
    },
    [activeFolder, activeObject, selectedOrg.uniqueId, sqlFilterValue, whichOrg, whichType],
  );

  const queryHistory = useLiveQuery(
    // Since we want to sort by lastRun, we cannot use a normal where clause
    () => getDexieDb().query_history.orderBy('lastRun').reverse().filter(filterRecordsFn).limit(showingUpTo).toArray(),
    [filterRecordsFn, showingUpTo, refreshCounter],
    [] as QueryHistoryItem[],
  );

  /**
   * Saving an edited query can change the item's KEY (it derives from the SOQL text), which
   * remounts that card on refresh — unmounting the Edit button the card itself just refocused and
   * dropping keyboard focus to <body>. Remember the saved key and, once the refreshed list renders,
   * hand focus to the new card's Edit button. One-shot: cleared on the first delivery whether or
   * not the item is still visible (the current filter may exclude the edited query).
   */
  const pendingFocusEditKeyRef = useRef<QueryHistoryItem['key'] | null>(null);
  useEffect(() => {
    if (pendingFocusEditKeyRef.current === null) {
      return;
    }
    const editButton = document.querySelector<HTMLButtonElement>(
      `[data-query-key="${CSS.escape(pendingFocusEditKeyRef.current)}"] button[aria-label="Edit query"]`,
    );
    pendingFocusEditKeyRef.current = null;
    editButton?.focus();
  }, [queryHistory]);

  const totalRecordCount = useLiveQuery(
    () => getDexieDb().query_history.orderBy('lastRun').reverse().filter(filterRecordsFn).count(),
    [filterRecordsFn, showingUpTo, refreshCounter],
    0,
  );

  const objectItems = useMemo(
    () => library.objects.map(({ name, label }): ListItem => ({ id: name, label, secondaryLabel: name, value: name })),
    [library.objects],
  );

  // History made on another device should be here when the modal opens, not whenever the next sync happens to run
  useEffect(() => {
    dataSync.syncNow();
  }, []);

  // reset load more when specific properties changes
  const activeFolderKey = activeFolder.type === 'FOLDER' ? `FOLDER:${activeFolder.name}` : activeFolder.type;
  useEffect(() => {
    setShowingUpTo(SHOWING_STEP);
  }, [activeObject, whichType, whichOrg, activeFolderKey]);

  useEffect(() => {
    if (!sObjectFilterValue && selectObjectsList !== filteredSelectObjectsList) {
      setFilteredSelectObjectsList(selectObjectsList);
    } else if (sObjectFilterValue) {
      setFilteredSelectObjectsList(
        selectObjectsList.filter(multiWordObjectFilter(['name', 'label'], sObjectFilterValue, (item) => item.key === SOBJECT_ALL)),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectObjectsList, sObjectFilterValue]);

  function handleExecute() {
    onclose();
  }

  function handleSearchKeyboard(_direction: UpDown) {
    if (ulRef && ulRef.current) {
      ulRef.current.focus();
    }
  }

  function handleStartRestore() {
    setIsRestoring(true);
  }

  function handleEndRestore(item: QueryHistoryItem, fatalError: boolean) {
    const { soql, isTooling } = item;
    setIsRestoring(false);
    if (!fatalError) {
      onRestore && onRestore(soql, isTooling);
      onclose();
    }
  }

  function showMore() {
    setShowingUpTo(showingUpTo + SHOWING_STEP);
  }

  async function handleSaveFavorite(item: QueryHistoryItem, isFavorite: boolean) {
    try {
      await queryHistoryDb.setAsFavorite(item.key, isFavorite);
    } catch (ex) {
      logger.warn('[ERROR] Could not update query history', ex);
    }
  }

  /** Picking an object in the History sidebar starts a fresh search; on Saved Queries the filters compose instead */
  function handleHistoryObjectSelected(sObject: string) {
    setSelectedObject(sObject);
    setSqlFilterValue('');
  }

  function handleFolderSelected(selection: SavedQueryFolderSelection) {
    setRenamedFolder(null);
    setSelectedFolder(selection);
  }

  function handleFolderRenamed(oldFolder: string, newFolder: string) {
    // An empty folder only lives in this modal, so renaming it is just a new name here. Renaming onto another empty
    // folder's name (in any letter case) merges the two under the new name instead of listing it twice
    const lowerCased = newFolder.toLowerCase();
    setNewFolders((prev) => uniq(prev.map((name) => (name === oldFolder || name.toLowerCase() === lowerCased ? newFolder : name))));
    setRenamedFolder(newFolder);
    setSelectedFolder(folderSelection(newFolder));
  }

  function handleFolderRemoved(folder: string) {
    setNewFolders((prev) => prev.filter((name) => name !== folder));
    handleFolderSelected(LIBRARY_ALL);
    // The focused Remove button unmounts with the folder header - keep keyboard focus in the library
    window.setTimeout(() => document.getElementById(SQL_FILTER_INPUT_ID)?.focus());
  }

  function handleCreateFolder(folder: string) {
    const lowerCased = folder.toLowerCase();
    // Folder names are unique ignoring case across every org, so reuse another org's spelling instead of adding a
    // second folder that only differs in case
    const existingFolder =
      library.folders.find(({ name }) => name.toLowerCase() === lowerCased)?.name ??
      allOrgFolders.find((name) => name.toLowerCase() === lowerCased);
    if (!library.folders.some(({ name }) => name.toLowerCase() === lowerCased)) {
      setNewFolders((prev) => [...prev, existingFolder ?? folder]);
    }
    handleFolderSelected(folderSelection(existingFolder ?? folder));
  }

  async function handleMoveToFolder(key: string, folder: string | null) {
    try {
      // The key comes off a drag, which only ever carries a saved query's own key
      await queryHistoryDb.moveSavedQueryToFolder(key as QueryHistoryItem['key'], folder);
    } catch (ex) {
      logger.warn('[ERROR] Could not move saved query to folder', ex);
    }
  }

  /**
   * Moving a query out of the folder being viewed removes its card while the card's Move to folder button has focus.
   * Hand focus to the same button on the neighboring card (or the search when no card is left) so keyboard users keep
   * their place instead of being dropped back to the top of the modal.
   */
  function handleMoveFromMenu(key: string, folder: string | null) {
    const leavesView =
      isSavedView &&
      ((activeFolder.type === 'FOLDER' && activeFolder.name !== folder) || (activeFolder.type === 'UNFILED' && folder !== null));
    if (leavesView) {
      const index = queryHistory.findIndex((item) => item.key === key);
      const neighborKey = (queryHistory[index + 1] ?? queryHistory[index - 1])?.key;
      const neighborButton = neighborKey
        ? document.querySelector<HTMLButtonElement>(
            `[data-query-key="${CSS.escape(neighborKey)}"] button[title="Move to folder"]:not(:disabled)`,
          )
        : null;
      (neighborButton ?? document.getElementById(SQL_FILTER_INPUT_ID))?.focus();
    }
    return handleMoveToFolder(key, folder);
  }

  function resetFilters() {
    setSelectedObject(SOBJECT_ALL);
    setSqlFilterValue('');
    handleFolderSelected(LIBRARY_ALL);
  }

  /** Opens a folder of the library on its own, from either tab, without any other filter narrowing it */
  function handleOpenFolder(folder: string) {
    if (!isSavedView) {
      handleSetWhichType('SAVED');
    }
    setSelectedObject(SOBJECT_ALL);
    setSqlFilterValue('');
    handleFolderSelected(folderSelection(folder));
  }

  function handleSetWhichType(type: fromQueryHistoryState.QueryHistoryType) {
    setWhichType(type);
    setWhichOrg('ALL');
  }

  const selectedFolderSummary = activeFolder.type === 'FOLDER' ? library.folders.find(({ name }) => name === activeFolder.name) : undefined;
  const hasActiveFilters = !!sqlFilterValue || activeObject !== SOBJECT_ALL || (isSavedView && activeFolder.type !== 'ALL');
  // Saved queries outlive the object list (removing an org keeps them), so each tab decides from its own data
  const isEmpty = isSavedView ? library.total === 0 : selectObjectsList.length <= 1;

  return (
    <Modal
      header="Query History"
      className="slds-grow"
      tagline={
        <Grid align="spread" verticalAlign="center">
          <QueryHistoryWhichOrg selectedOrg={selectedOrg} whichOrg={whichOrg} onChange={setWhichOrg} />
          <Grid>
            <QueryHistoryWhichType which={whichType} onChange={handleSetWhichType} />
            <QueryHistoryExportPopover selectedOrg={selectedOrg} whichType={whichType} />
          </Grid>
        </Grid>
      }
      size="lg"
      onClose={() => onclose()}
    >
      {isRestoring && <Spinner />}
      {isEmpty && <QueryHistoryEmptyState whichType={whichType} whichOrg={whichOrg} />}
      {!isEmpty && (
        <Grid className="slds-scrollable_y">
          <GridCol size={6} sizeMedium={3} className="slds-scrollable_y">
            {isSavedView ? (
              <SavedQueryLibraryNav
                library={library}
                selectedFolder={activeFolder}
                onSelected={handleFolderSelected}
                onCreateFolder={handleCreateFolder}
                onQueryDropped={handleMoveToFolder}
              />
            ) : (
              <>
                <div className="slds-p-bottom--xx-small">
                  <SearchInput
                    id="query-history-object-filter"
                    className="slds-p-around_xx-small"
                    placeholder="Filter Objects"
                    autoFocus
                    value={sObjectFilterValue}
                    onChange={setSObjectFilterValue}
                    onArrowKeyUpDown={handleSearchKeyboard}
                  />
                  <div className="slds-text-body_small slds-text-color_weak slds-p-left--xx-small">
                    Showing {formatNumber(filteredSelectObjectsList.length)} of {formatNumber(selectObjectsList.length)} objects
                  </div>
                </div>
                <List
                  ref={ulRef}
                  ariaLabel="Salesforce objects"
                  items={filteredSelectObjectsList}
                  isActive={(item: QueryHistorySelection) => item.key === selectedObject}
                  subheadingPlaceholder
                  onSelected={handleHistoryObjectSelected}
                  getContent={(item: QueryHistorySelection) => ({
                    key: item.key,
                    heading: (
                      <Grid align="spread">
                        <div className="slds-truncate">{item.label}</div>
                        {item.key !== SOBJECT_ALL && (
                          <Icon
                            type="utility"
                            className="slds-icon slds-icon-text-default slds-icon_x-small"
                            icon={item.isTooling ? 'setup' : 'record_lookup'}
                            title={item.isTooling ? 'Metadata Query' : 'Object Query'}
                          />
                        )}
                      </Grid>
                    ),
                    subheading: item.key !== SOBJECT_ALL ? item.name : '',
                  })}
                />
              </>
            )}
          </GridCol>
          <GridCol className="slds-p-horizontal_small slds-scrollable_y">
            {isSavedView && selectedFolderSummary && (
              <SavedQueryFolderHeader
                key={selectedFolderSummary.name}
                folder={selectedFolderSummary.name}
                count={selectedFolderSummary.count}
                orgUniqueId={whichOrg === 'SELECTED' ? selectedOrg.uniqueId : undefined}
                focusOnMount={renamedFolder === selectedFolderSummary.name}
                onRenamed={(newFolder) => handleFolderRenamed(selectedFolderSummary.name, newFolder)}
                onRemoved={() => handleFolderRemoved(selectedFolderSummary.name)}
              />
            )}
            <div
              className="slds-grid slds-wrap slds-grid_vertical-align-end slds-p-top_xx-small"
              css={css`
                gap: 0.5rem;
              `}
            >
              <SearchInput
                id={SQL_FILTER_INPUT_ID}
                className="slds-grow"
                placeholder={isSavedView ? 'Search saved queries' : 'Filter Queries'}
                autoFocus={isSavedView}
                value={sqlFilterValue}
                onChange={setSqlFilterValue}
              />
              {isSavedView && (
                <div css={[css({ width: '13rem' }), activeObject !== SOBJECT_ALL && activeFilterCss]}>
                  <ComboboxWithItems
                    comboboxProps={{
                      label: 'Object',
                      hideLabel: true,
                      placeholder: 'All objects',
                      usePortal: true,
                      showClearButton: true,
                      onClear: () => setSelectedObject(SOBJECT_ALL),
                    }}
                    items={objectItems}
                    selectedItemId={activeObject === SOBJECT_ALL ? null : activeObject}
                    onSelected={(item) => setSelectedObject(item.value)}
                  />
                </div>
              )}
            </div>
            <div className="slds-grid slds-grid_vertical-align-center slds-p-vertical_xx-small" css={css({ gap: '0.5rem' })}>
              <span className="slds-text-body_small slds-text-color_weak" role="status">
                Showing {formatNumber(queryHistory.length)} of {formatNumber(totalRecordCount)} queries
              </span>
              {hasActiveFilters && (
                <button type="button" className="slds-button slds-text-body_small" onClick={resetFilters}>
                  <Icon type="utility" icon="undo" className="slds-button__icon slds-button__icon_left" omitContainer />
                  Reset filters
                </button>
              )}
            </div>
            {queryHistory.map((item) => (
              <QueryHistoryItemCard
                key={item.key}
                isOnSavedQueries={isSavedView}
                item={item}
                itemOrg={orgsById[item.org]}
                showOrg={whichOrg === 'ALL'}
                onFolderSelected={handleOpenFolder}
                folders={folderNames}
                onMoveToFolder={({ key }, folder) => handleMoveFromMenu(key, folder)}
                onExecute={handleExecute}
                onSave={handleSaveFavorite}
                onQueryUpdated={(updatedKey) => {
                  pendingFocusEditKeyRef.current = updatedKey;
                  // Force refresh by incrementing the counter
                  setRefreshCounter((prev) => prev + 1);
                }}
                editingCardId={editingCardId}
                onEditingChange={handleCardEditingChange}
                startRestore={handleStartRestore}
                endRestore={(fatalError) => handleEndRestore(item, fatalError)}
              />
            ))}
            {queryHistory.length === 0 &&
              (selectedFolderSummary?.count === 0 ? (
                <EmptyState
                  headline="This folder is empty."
                  subHeading="Open All saved queries, then drag queries onto this folder or use Move to folder on a query."
                />
              ) : (
                <EmptyState headline="There are no matching queries." subHeading="Adjust your selection." />
              ))}
            {queryHistory.length < totalRecordCount && (
              <div className="slds-grid slds-grid_align-center slds-m-around_small">
                <button className="slds-button slds-button_neutral" onClick={showMore}>
                  Load More
                </button>
              </div>
            )}
          </GridCol>
        </Grid>
      )}
    </Modal>
  );
});
