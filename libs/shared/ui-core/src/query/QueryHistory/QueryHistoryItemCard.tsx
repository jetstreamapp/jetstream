import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { pluralizeFromNumber } from '@jetstream/shared/utils';
import { DropDownItem, QueryHistoryItem, SalesforceOrgUi } from '@jetstream/types';
import { Badge, CopyToClipboard, DisabledReasonButton, DropDown, Icon, Input, Spinner, useEscapeToCloseLayer } from '@jetstream/ui';
import { queryHistoryDb } from '@jetstream/ui/db';
import { isQueryValid } from '@jetstreamapp/soql-parser-js';
import { formatDate } from 'date-fns/format';
import clamp from 'lodash/clamp';
import { DragEvent, FunctionComponent, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { MonacoEditor } from '../../app/MonacoEditor';
import { OrgLabelBadge } from '../../orgs/OrgLabelBadge';
import { QueryRestoreErrors } from '../RestoreQuery/query-restore-utils';
import { RestoreQuery } from '../RestoreQuery/RestoreQuery';
import { SoqlValidIndicator } from '../ValidQueryText';
import { SavedQueryFolderField } from './SavedQueryFolderField';
import { SAVED_QUERY_DRAG_TYPE } from './SavedQueryLibraryNav';

const REM_PER_LINE = 1.2;
const PREVIEW_MAX_REM = 7.5;
const EDIT_MAX_REM = 16;
/** How long an un-save on the Saved tab can be undone before it is written */
const UNDO_REMOVE_MS = 5000;

const chipCss = css`
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  max-width: 16rem;
  padding: 0 0.5rem;
  border-radius: 1rem;
  border: 1px solid var(--slds-g-color-border-1, #e5e5e5);
  background-color: var(--slds-g-color-surface-container-2, #f3f3f3);
  color: var(--slds-g-color-on-surface-2, #3e3e3c);
  font-size: 0.75rem;
  line-height: 1.375rem;
  white-space: nowrap;
  > span {
    overflow: hidden;
    text-overflow: ellipsis;
  }
`;

const chipButtonCss = css`
  ${chipCss};
  cursor: pointer;
  &:hover {
    border-color: var(--slds-g-color-brand-base-50, #0176d3);
    color: var(--slds-g-color-brand-base-50, #0176d3);
  }
  &:focus-visible {
    outline: 2px solid var(--slds-g-color-brand-base-50, #0176d3);
    outline-offset: 1px;
  }
`;

const metaSeparatorCss = css`
  &:not(:last-child)::after {
    content: '·';
    margin: 0 0.375rem;
  }
`;

export interface QueryHistoryItemCardProps {
  isOnSavedQueries: boolean;
  item: QueryHistoryItem;
  /** The org the query was run against - undefined when that org is no longer connected */
  itemOrg: SalesforceOrgUi | undefined;
  /** Queries from several orgs are listed together, so each card says which org it belongs to */
  showOrg: boolean;
  /** When provided, the folder chip is a button that opens that folder */
  onFolderSelected?: (folder: string) => void;
  /** Folders the query can be moved to; with `onMoveToFolder`, a saved query gets a drag handle and a "Move to folder" menu */
  folders?: string[];
  onMoveToFolder?: (item: QueryHistoryItem, folder: string | null) => void;
  onExecute: (item: QueryHistoryItem) => void;
  onSave: (item: QueryHistoryItem, value: boolean) => void;
  onQueryUpdated?: () => void;
  /** The card currently in edit mode, if any - every other card's Edit button is disabled until it is done */
  editingCardId?: string | null;
  onEditingChange?: (cardId: string, isEditing: boolean) => void;
  startRestore: () => void;
  endRestore: (fatalError: boolean, isTooling: boolean, errors?: QueryRestoreErrors) => void;
}

const MOVE_TO_UNFILED_ID = 'unfiled';
const MOVE_TO_FOLDER_PREFIX = 'folder:';

/** A pill with the query name, rendered off-screen just long enough to become the drag image */
function createDragPreview(name: string) {
  const preview = document.createElement('div');
  preview.textContent = name;
  Object.assign(preview.style, {
    position: 'fixed',
    top: '-1000px',
    left: '-1000px',
    maxWidth: '20rem',
    padding: '0.25rem 0.75rem',
    borderRadius: '1rem',
    background: 'var(--slds-g-color-brand-base-50, #0176d3)',
    color: '#fff',
    fontSize: '0.8125rem',
    fontWeight: '600',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    pointerEvents: 'none',
  });
  document.body.appendChild(preview);
  return preview;
}

export const QueryHistoryItemCard: FunctionComponent<QueryHistoryItemCardProps> = ({
  isOnSavedQueries,
  item,
  itemOrg,
  showOrg,
  onFolderSelected,
  folders = [],
  onMoveToFolder,
  onExecute,
  onSave,
  onQueryUpdated,
  editingCardId,
  onEditingChange,
  startRestore,
  endRestore,
}) => {
  const [currentItem, setCurrentItem] = useState(item);
  const { sObject, customLabel, label, soql, isTooling, runCount, recordCount, lastRun, folder } = currentItem;
  const displayName = customLabel ?? label;
  const fieldId = useId();
  const removeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLElement>(null);

  const [isRemoving, setIsRemoving] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const soqlEditorId = useId();
  const cardRef = useRef<HTMLElement>(null);
  // Escape while editing cancels the edit (and is consumed here) instead of closing the whole
  // Query History modal and discarding the unsaved changes with it. Inside the SOQL editor the first
  // Escape only leaves the editor, as its name announces, so a stray press doesn't discard the edit.
  // Several cards can be in edit mode at once, so the press belongs to the card that holds focus.
  useEscapeToCloseLayer(
    isEditing,
    () => {
      // Still consumed while a save is in flight (the modal must not close), but the edit cannot be
      // cancelled any more: the save would persist anyway, behind a card showing the old text
      if (!isSaving) {
        handleCancelEdit();
      }
    },
    { codeEditorEscapeLeavesEditor: true, followsFocus: true, getLayerElement: () => cardRef.current },
  );
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const [editedSoql, setEditedSoql] = useState(soql);
  const [editedName, setEditedName] = useState(displayName);
  const [editedFolder, setEditedFolder] = useState(folder || null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const queryIsValid = !isEditing || (!!editedSoql && isQueryValid(editedSoql));
  const previewLineCount = Math.max(soql.split('\n').length, 1);
  const editLineCount = Math.max(editedSoql.split('\n').length, 3);
  const isPreviewScrollable = previewLineCount * REM_PER_LINE + 0.5 > PREVIEW_MAX_REM;
  const isSaved = currentItem.isFavorite && !isRemoving;
  // Each editing card owns an Escape layer and only the most recently opened one answers Escape, so with two cards
  // in edit mode Escape could discard the draft the user is not looking at - only one card edits at a time
  const isEditBlocked = !!editingCardId && editingCardId !== fieldId;

  useEffect(() => {
    if (!isEditing || !onEditingChange) {
      return;
    }
    onEditingChange(fieldId, true);
    // Also runs when the card unmounts mid-edit (filter or tab change), so the other cards are not left locked
    return () => onEditingChange(fieldId, false);
  }, [fieldId, isEditing, onEditingChange]);

  useEffect(() => {
    setCurrentItem(item);
  }, [item]);

  // Escape cancels the edit instead of closing the whole modal and discarding it; inside the SOQL editor the first
  // Escape only leaves the editor
  useEscapeToCloseLayer(
    isEditing,
    () => {
      if (!isSaving) {
        exitEditMode();
      }
    },
    { codeEditorEscapeLeavesEditor: true, getLayerElement: () => cardRef.current },
  );

  // Read at unmount, when the props and state captured by the effect below would be stale
  const pendingRemovalRef = useRef({ item: currentItem, onSave });
  useEffect(() => {
    pendingRemovalRef.current = { item: currentItem, onSave };
  });

  // Closing the modal or changing the filter unmounts the card - a removal the user did not undo still happens
  useEffect(() => {
    return () => {
      if (removeTimerRef.current) {
        clearTimeout(removeTimerRef.current);
        removeTimerRef.current = null;
        const { item: pendingItem, onSave: save } = pendingRemovalRef.current;
        save(pendingItem, false);
      }
    };
  }, []);

  function handleToggleSaved() {
    // Starring again while the removal can still be undone is the same as Undo
    if (isRemoving) {
      handleUndoRemove();
      return;
    }
    if (isSaved && isOnSavedQueries) {
      // Removing from the Saved tab would make the card vanish immediately - give the user a moment to undo
      setIsRemoving(true);
      removeTimerRef.current = setTimeout(() => {
        removeTimerRef.current = null;
        onSave(currentItem, false);
        // The card can stay mounted (e.g. the user switched to History), so Undo must not outlive the removal
        setIsRemoving(false);
        setCurrentItem((prev) => ({ ...prev, isFavorite: false }));
      }, UNDO_REMOVE_MS);
      return;
    }
    onSave(currentItem, !isSaved);
    setCurrentItem((prev) => ({ ...prev, isFavorite: !isSaved }));
  }

  function handleUndoRemove() {
    if (removeTimerRef.current) {
      clearTimeout(removeTimerRef.current);
      removeTimerRef.current = null;
    }
    setIsRemoving(false);
  }

  function handleEdit() {
    // Editing means the user wants to keep the query - a pending un-save would otherwise fire mid-edit or right after
    handleUndoRemove();
    setEditedSoql(soql);
    setEditedName(displayName);
    setEditedFolder(folder || null);
    setError(null);
    setIsEditing(true);
  }

  function exitEditMode() {
    setIsEditing(false);
    setError(null);
    // The edit button is re-rendered when the header actions come back
    window.setTimeout(() => editButtonRef.current?.focus());
  }

  const isDirty = editedSoql !== soql || (editedName.trim() || label) !== displayName || editedFolder !== (folder || null);

  async function handleSaveEdit() {
    if (!itemOrg || !isDirty) {
      exitEditMode();
      return;
    }
    try {
      setIsSaving(true);
      setError(null);
      const updatedItem = await queryHistoryDb.updateSavedQuery(
        itemOrg,
        currentItem,
        editedSoql,
        editedName.trim() || label,
        isTooling,
        currentItem.isFavorite ? editedFolder : undefined,
      );
      setCurrentItem(updatedItem);
      exitEditMode();
      onQueryUpdated?.();
    } catch (ex) {
      logger.error('[ERROR] Failed to update saved query', ex);
      setError('Failed to update query. Please try again.');
    } finally {
      setIsSaving(false);
    }
  }

  // An un-saved query keeps its folder in case it is saved again, but it is not shown or editable until then
  const visibleFolder = currentItem.isFavorite ? folder : null;
  const canMove = !!onMoveToFolder && isSaved && !isEditing;
  // Folders to drop onto are only listed beside Saved Queries
  const canDrag = canMove && isOnSavedQueries;
  const moveItems: DropDownItem[] = [
    ...folders
      .filter((name) => name !== folder)
      .map((name): DropDownItem => ({
        id: `${MOVE_TO_FOLDER_PREFIX}${name}`,
        value: name,
        icon: { type: 'utility', icon: 'open_folder' },
      })),
    ...(folder ? [{ id: MOVE_TO_UNFILED_ID, value: 'Not in a folder', icon: { type: 'utility', icon: 'file' } }] : []),
  ];

  function handleMoveSelected(id: string) {
    onMoveToFolder?.(currentItem, id === MOVE_TO_UNFILED_ID ? null : id.slice(MOVE_TO_FOLDER_PREFIX.length));
  }

  function handleDragStart(event: DragEvent<HTMLButtonElement>) {
    event.dataTransfer.setData(SAVED_QUERY_DRAG_TYPE, currentItem.key);
    event.dataTransfer.effectAllowed = 'move';
    // Snapshotting the card itself also captured the cards below it in the scrolling list, so drag a small label instead
    const preview = createDragPreview(displayName);
    event.dataTransfer.setDragImage(preview, 12, 12);
    // The browser copies the image when the drag starts, so the element is only needed until then
    window.setTimeout(() => preview.remove());
  }

  return (
    <article
      ref={cardRef}
      className="slds-card slds-card_boundary slds-m-bottom_x-small"
      data-testid={`query-history-${soql}`}
      data-query-key={currentItem.key}
      aria-label={displayName}
      css={css`
        padding: 0.75rem;
      `}
    >
      {!isEditing && (
        <div className="slds-grid slds-grid_vertical-align-start slds-grid_align-spread slds-wrap" css={css({ gap: '0.5rem' })}>
          <div className="slds-media slds-media_center slds-col" css={css({ minWidth: '12rem' })}>
            {canDrag && (
              <button
                type="button"
                draggable
                className="slds-button slds-button_icon slds-m-right_xx-small"
                css={css({ cursor: 'grab' })}
                title="Drag onto a folder to move this query"
                aria-label="Drag to move to a folder. Use Move to folder from the keyboard."
                tabIndex={-1}
                onDragStart={handleDragStart}
              >
                <Icon type="utility" icon="drag_and_drop" className="slds-button__icon" omitContainer />
              </button>
            )}
            <div className="slds-media__figure">
              <Icon
                type="standard"
                icon={isTooling ? 'settings' : 'record_lookup'}
                description={isTooling ? 'Metadata query' : 'Object query'}
                className="slds-icon slds-icon_small"
                containerClassname={isTooling ? 'slds-icon-standard-settings' : 'slds-icon-standard-record-lookup'}
              />
            </div>
            <div className="slds-media__body" css={css({ minWidth: 0 })}>
              <h3 className="slds-text-heading_small slds-truncate" title={displayName}>
                {displayName}
              </h3>
              <p className="slds-text-body_small slds-text-color_weak slds-truncate">
                <span css={metaSeparatorCss}>{sObject}</span>
                <span css={metaSeparatorCss}>Last run {formatDate(lastRun, 'MMM d, yyyy h:mm a')}</span>
                <span css={metaSeparatorCss}>
                  {formatNumber(runCount)} {pluralizeFromNumber('run', runCount)}
                </span>
                {typeof recordCount === 'number' && (
                  <span css={metaSeparatorCss}>
                    {formatNumber(recordCount)} {pluralizeFromNumber('record', recordCount)}
                  </span>
                )}
              </p>
            </div>
          </div>
          <div className="slds-grid slds-grid_vertical-align-center slds-no-flex" css={css({ gap: '0.25rem' })}>
            <DisabledReasonButton
              className={`slds-button slds-button_icon ${isSaved ? 'slds-button_icon-brand' : 'slds-button_icon-border-filled'}`}
              aria-label="Saved query"
              aria-pressed={isSaved}
              tooltip={isSaved ? 'Remove from saved queries' : 'Save query'}
              onClick={handleToggleSaved}
            >
              <Icon type="utility" icon={isSaved ? 'favorite' : 'favorite_alt'} className="slds-button__icon" omitContainer />
            </DisabledReasonButton>
            <DisabledReasonButton
              ref={editButtonRef}
              className="slds-button slds-button_icon slds-button_icon-border-filled"
              aria-label="Edit query"
              tooltip={currentItem.isFavorite ? 'Edit name, folder and SOQL' : 'Edit name and SOQL'}
              disabled={!itemOrg || isEditBlocked}
              disabledReason={
                itemOrg ? 'Save or cancel the query you are editing first' : 'Connect the org this query belongs to before editing it'
              }
              onClick={handleEdit}
            >
              <Icon type="utility" icon="edit" className="slds-button__icon" omitContainer />
            </DisabledReasonButton>
            {canMove && (
              <DropDown
                buttonClassName="slds-button slds-button_icon slds-button_icon-border-filled"
                buttonContent={
                  <Icon type="utility" icon="open_folder" className="slds-button__icon" omitContainer description="Move to folder" />
                }
                description="Move to folder"
                actionText="Move to folder"
                position="right"
                usePortal
                disabled={moveItems.length === 0}
                items={moveItems}
                onSelected={handleMoveSelected}
              />
            )}
            <RestoreQuery
              soql={soql}
              isTooling={isTooling}
              className="slds-button_neutral"
              startRestore={startRestore}
              endRestore={endRestore}
            />
            <Link
              className="slds-button slds-button_brand"
              onClick={() => onExecute(currentItem)}
              to={`${APP_ROUTES.QUERY.ROUTE}/results`}
              state={{ soql, isTooling, sobject: { label, name: sObject } }}
            >
              <Icon type="utility" icon="right" className="slds-button__icon slds-button__icon_left" omitContainer />
              Execute
            </Link>
          </div>
        </div>
      )}

      {/* Always mounted so screen readers announce the removal when its text appears */}
      <div
        className={isRemoving ? 'slds-grid slds-grid_vertical-align-center slds-m-top_x-small' : undefined}
        css={css({ gap: '0.25rem' })}
      >
        <span role="status" className={isRemoving ? 'slds-text-body_small' : 'slds-assistive-text'}>
          {isRemoving && 'Removed from saved queries.'}
        </span>
        {isRemoving && (
          <button type="button" className="slds-button" onClick={handleUndoRemove}>
            Undo
          </button>
        )}
      </div>
      {!isEditing && (!!visibleFolder || showOrg) && (
        <div className="slds-grid slds-wrap slds-grid_vertical-align-center slds-m-top_x-small" css={css({ gap: '0.375rem' })}>
          {showOrg && itemOrg && <OrgLabelBadge org={itemOrg} />}
          {showOrg && !itemOrg && <Badge type="inverse">Org not connected</Badge>}
          {visibleFolder &&
            (onFolderSelected ? (
              <button
                type="button"
                css={chipButtonCss}
                aria-label={`Open folder ${visibleFolder}`}
                title={`Open folder ${visibleFolder}`}
                onClick={() => onFolderSelected(visibleFolder)}
              >
                <Icon type="utility" icon="open_folder" className="slds-icon slds-icon_xx-small slds-icon-text-default" omitContainer />
                <span>{visibleFolder}</span>
              </button>
            ) : (
              <span css={chipCss}>
                <Icon type="utility" icon="open_folder" className="slds-icon slds-icon_xx-small slds-icon-text-default" omitContainer />
                <span className="slds-assistive-text">Folder:</span>
                <span>{visibleFolder}</span>
              </span>
            ))}
        </div>
      )}

      {!isEditing && (
        <div
          className="slds-m-top_x-small"
          css={css`
            position: relative;
            border: 1px solid var(--slds-g-color-border-1, #e5e5e5);
            border-radius: 0.25rem;
            overflow: hidden;
          `}
        >
          <MonacoEditor
            height={`${clamp(previewLineCount * REM_PER_LINE + 0.5, 2, PREVIEW_MAX_REM)}rem`}
            language="soql"
            value={soql}
            options={{
              ariaLabel: `SOQL for ${displayName}`,
              readOnly: true,
              domReadOnly: true,
              minimap: { enabled: false },
              lineNumbers: 'off',
              glyphMargin: false,
              folding: false,
              contextmenu: false,
              renderLineHighlight: 'none',
              scrollBeyondLastLine: false,
              overviewRulerLanes: 0,
              overviewRulerBorder: false,
              hideCursorInOverviewRuler: true,
              padding: { top: 4, bottom: 4 },
              scrollbar: {
                alwaysConsumeMouseWheel: false,
                handleMouseWheel: isPreviewScrollable,
                vertical: isPreviewScrollable ? 'auto' : 'hidden',
                horizontal: 'auto',
              },
            }}
          />
          <CopyToClipboard
            className="slds-m-right_xx-small"
            css={css`
              position: absolute;
              top: 0.25rem;
              right: 0.25rem;
            `}
            content={soql}
          />
        </div>
      )}

      {isEditing && (
        <form
          aria-label={`Edit ${displayName}`}
          onSubmit={(event) => {
            event.preventDefault();
            handleSaveEdit();
          }}
        >
          <Input id={`${fieldId}-name`} label="Name">
            <input
              id={`${fieldId}-name`}
              className="slds-input"
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              placeholder={label}
              value={editedName}
              onChange={(event) => setEditedName(event.target.value)}
            />
          </Input>
          {currentItem.isFavorite && (
            <div className="slds-m-top_x-small">
              <SavedQueryFolderField id={`${fieldId}-folder`} value={editedFolder} extraFolders={folders} onChange={setEditedFolder} />
            </div>
          )}
          <div className="slds-form-element slds-m-top_x-small">
            <span className="slds-form-element__label">SOQL</span>
            <div
              css={css`
                border: 1px solid var(--slds-g-color-border-1, #e5e5e5);
                border-radius: 0.25rem;
                overflow: hidden;
              `}
            >
              <MonacoEditor
                height={`${clamp(editLineCount * REM_PER_LINE + 0.5, 4, EDIT_MAX_REM)}rem`}
                language="soql"
                value={editedSoql}
                onChange={(value) => setEditedSoql(value || '')}
                options={{
                  ariaLabel: 'SOQL',
                  minimap: { enabled: false },
                  tabSize: 2,
                  lineNumbers: 'off',
                  glyphMargin: false,
                  folding: false,
                  scrollBeyondLastLine: false,
                  overviewRulerLanes: 0,
                  overviewRulerBorder: false,
                  padding: { top: 4, bottom: 4 },
                  scrollbar: { alwaysConsumeMouseWheel: false },
                }}
              />
            </div>
            <SoqlValidIndicator soql={editedSoql} queryIsValid={queryIsValid} />
            {editedSoql !== soql && (
              <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">
                Changing the SOQL keeps this query's run count and history.
              </p>
            )}
          </div>
          {error && (
            <div className="slds-notify slds-notify_alert slds-alert_error slds-m-top_x-small" role="alert">
              {error}
            </div>
          )}
          <div className="slds-grid slds-grid_align-end slds-grid_vertical-align-center slds-m-top_small" css={css({ gap: '0.5rem' })}>
            {isSaving && <Spinner size="x-small" inline />}
            <button type="button" className="slds-button slds-button_neutral" onClick={exitEditMode} disabled={isSaving}>
              Cancel
            </button>
            <button type="submit" className="slds-button slds-button_brand" disabled={!queryIsValid || !isDirty || isSaving}>
              Save changes
            </button>
          </div>
        </form>
      )}
    </article>
  );
};

export default QueryHistoryItemCard;
