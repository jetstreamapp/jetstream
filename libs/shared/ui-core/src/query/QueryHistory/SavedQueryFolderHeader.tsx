import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { Icon, useEscapeToCloseLayer } from '@jetstream/ui';
import { normalizeFolder, queryHistoryDb } from '@jetstream/ui/db';
import { FunctionComponent, RefObject, useEffect, useId, useRef, useState } from 'react';

export interface SavedQueryFolderHeaderProps {
  folder: string;
  /** Saved queries in the folder across the current org scope */
  count: number;
  /** Limits rename and remove to this org's saved queries, matching what the library shows; all orgs when omitted */
  orgUniqueId?: string;
  /** Focus the rename button when shown, so focus is not lost after a rename re-renders the header */
  focusOnMount?: boolean;
  onRenamed: (newFolder: string) => void;
  onRemoved: () => void;
}

type Mode = 'VIEW' | 'RENAME' | 'CONFIRM_REMOVE';

/**
 * Title of the selected folder with rename and remove - folders exist only through the queries in them.
 * Render with `key={folder}` so a different folder starts with fresh rename state.
 */
export const SavedQueryFolderHeader: FunctionComponent<SavedQueryFolderHeaderProps> = ({
  folder,
  count,
  orgUniqueId,
  focusOnMount,
  onRenamed,
  onRemoved,
}) => {
  const inputId = useId();
  const renameButtonRef = useRef<HTMLButtonElement>(null);
  const removeButtonRef = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<Mode>('VIEW');
  const [newName, setNewName] = useState(folder);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const queryCountLabel = `${formatNumber(count)} ${count === 1 ? 'query' : 'queries'}`;

  useEffect(() => {
    if (focusOnMount) {
      renameButtonRef.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Escape abandons the rename or remove instead of closing the whole Query History modal
  useEscapeToCloseLayer(mode !== 'VIEW', () => {
    if (!isSaving) {
      returnToView(mode === 'RENAME' ? renameButtonRef : removeButtonRef);
    }
  });

  function returnToView(focusRef: RefObject<HTMLButtonElement | null>) {
    setMode('VIEW');
    setNewName(folder);
    setError(null);
    window.setTimeout(() => focusRef.current?.focus());
  }

  async function handleRename() {
    const normalized = normalizeFolder(newName);
    if (!normalized || normalized === folder) {
      returnToView(renameButtonRef);
      return;
    }
    try {
      setIsSaving(true);
      setError(null);
      const renamedFolder = await queryHistoryDb.renameSavedQueryFolder(folder, normalized, orgUniqueId);
      onRenamed(renamedFolder);
      // A case-only rename can resolve back to this exact name (another org already uses it), so the keyed header
      // is not remounted and has to leave rename mode itself
      if (renamedFolder === folder) {
        returnToView(renameButtonRef);
      }
    } catch (ex) {
      logger.error('[QUERY HISTORY] Failed to rename folder', ex);
      setError('Failed to rename the folder. Please try again.');
    } finally {
      setIsSaving(false);
    }
  }

  async function handleRemove() {
    try {
      setIsSaving(true);
      setError(null);
      await queryHistoryDb.removeSavedQueryFolder(folder, orgUniqueId);
      onRemoved();
    } catch (ex) {
      logger.error('[QUERY HISTORY] Failed to remove folder', ex);
      setError('Failed to remove the folder. Please try again.');
    } finally {
      setIsSaving(false);
    }
  }

  const errorAlert = error && (
    <div className="slds-notify slds-notify_alert slds-alert_error slds-m-bottom_x-small" role="alert">
      {error}
    </div>
  );

  if (mode === 'RENAME') {
    return (
      <>
        <form
          className="slds-grid slds-grid_vertical-align-end slds-p-top_x-small slds-m-bottom_x-small"
          css={css({ gap: '0.5rem' })}
          onSubmit={(event) => {
            event.preventDefault();
            handleRename();
          }}
        >
          <div className="slds-form-element slds-grow">
            <label className="slds-form-element__label" htmlFor={inputId}>
              Folder name
            </label>
            <div className="slds-form-element__control">
              <input
                id={inputId}
                className="slds-input"
                // eslint-disable-next-line jsx-a11y/no-autofocus
                autoFocus
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
              />
            </div>
          </div>
          <button
            type="button"
            className="slds-button slds-button_neutral"
            onClick={() => returnToView(renameButtonRef)}
            disabled={isSaving}
          >
            Cancel
          </button>
          <button type="submit" className="slds-button slds-button_brand" disabled={isSaving || !normalizeFolder(newName)}>
            Rename
          </button>
        </form>
        {errorAlert}
      </>
    );
  }

  return (
    <>
      <div
        className="slds-grid slds-grid_vertical-align-center slds-grid_align-spread slds-p-top_x-small slds-m-bottom_x-small"
        css={css({ gap: '0.5rem' })}
      >
        <div className="slds-grid slds-grid_vertical-align-center" css={css({ gap: '0.5rem', minWidth: 0, lineHeight: 1.25 })}>
          <Icon
            type="utility"
            icon="opened_folder"
            className="slds-icon slds-icon_small slds-icon-text-default slds-no-flex"
            omitContainer
          />
          <h2 className="slds-text-heading_medium slds-truncate" title={folder}>
            {folder}
          </h2>
          <span className="slds-text-color_weak slds-no-flex">{queryCountLabel}</span>
        </div>
        {mode === 'CONFIRM_REMOVE' ? (
          <div className="slds-grid slds-grid_vertical-align-center slds-no-flex" role="group" aria-label="Confirm remove folder">
            <span className="slds-m-right_x-small">
              {count === 0
                ? 'Remove this empty folder?'
                : `Remove this folder? Its ${queryCountLabel} ${count === 1 ? 'stays' : 'stay'} saved.`}
            </span>
            <button
              type="button"
              className="slds-button slds-button_neutral"
              disabled={isSaving}
              onClick={() => returnToView(removeButtonRef)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="slds-button slds-button_destructive"
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              disabled={isSaving}
              onClick={handleRemove}
            >
              Remove folder
            </button>
          </div>
        ) : (
          <div className="slds-no-flex">
            <button ref={renameButtonRef} type="button" className="slds-button slds-button_neutral" onClick={() => setMode('RENAME')}>
              <Icon type="utility" icon="edit" className="slds-button__icon slds-button__icon_left" omitContainer />
              Rename folder
            </button>
            <button
              ref={removeButtonRef}
              type="button"
              className="slds-button slds-button_neutral"
              onClick={() => setMode('CONFIRM_REMOVE')}
            >
              <Icon type="utility" icon="delete" className="slds-button__icon slds-button__icon_left" omitContainer />
              Remove folder
            </button>
          </div>
        )}
      </div>
      {errorAlert}
    </>
  );
};

export default SavedQueryFolderHeader;
