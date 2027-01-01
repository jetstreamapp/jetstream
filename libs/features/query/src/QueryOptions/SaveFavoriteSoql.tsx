import { logger } from '@jetstream/shared/client-logger';
import { Maybe, QueryHistoryItem, SalesforceOrgUi } from '@jetstream/types';
import { ariaDisabledButtonProps, fireToast, Grid, Icon, Input, Popover, PopoverRef, Spinner, Textarea } from '@jetstream/ui';
import { fromQueryHistoryState, MonacoEditor, SavedQueryFolderField } from '@jetstream/ui-core';
import { queryHistoryDb } from '@jetstream/ui/db';
import { Fragment, FunctionComponent, useEffect, useId, useRef, useState } from 'react';

export interface SaveFavoriteSoqlProps {
  className?: string;
  isTooling: boolean;
  selectedOrg: SalesforceOrgUi;
  sObject: Maybe<string>;
  sObjectLabel: Maybe<string>;
  soql: string;
  disabled?: boolean;
  onOpenHistory: (type: fromQueryHistoryState.QueryHistoryType) => void;
}

export const SaveFavoriteSoql: FunctionComponent<SaveFavoriteSoqlProps> = ({
  className,
  selectedOrg,
  isTooling,
  soql,
  sObject,
  sObjectLabel,
  disabled,
  onOpenHistory,
}) => {
  const isMounted = useRef(true);
  const popoverRef = useRef<PopoverRef>(null);
  const fieldId = useId();
  const [name, setName] = useState('');
  const [folder, setFolder] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [queryHistoryItem, setQueryHistoryItem] = useState<QueryHistoryItem | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (queryHistoryItem) {
      const isFolderDirty = folder !== (queryHistoryItem.folder || null);
      setIsDirty((!!name && name !== queryHistoryItem.customLabel) || !queryHistoryItem.isFavorite || isFolderDirty);
    }
  }, [queryHistoryItem, name, folder]);

  async function handlePopoverChange(isOpen: boolean) {
    try {
      setLoading(true);
      if (isOpen && sObject && sObjectLabel) {
        queryHistoryDb
          .getOrInitQueryHistoryItem(selectedOrg, soql, sObject, sObjectLabel, name || undefined, isTooling)
          .then((item) => {
            setQueryHistoryItem(item);
            setName(item.customLabel || item.label);
            setFolder(item.folder || null);
          })
          .catch((ex) => logger.warn(ex));
      } else {
        setQueryHistoryItem(null);
        setIsDirty(false);
        setName('');
        setFolder(null);
      }
    } catch {
      // TODO:
    } finally {
      setLoading(false);
    }
  }

  async function handleSave() {
    const customLabel = name.trim();
    // Guard for aria-disabled (not browser-enforced) and the form-submit path
    if (!isDirty || !queryHistoryItem || !sObject || !sObjectLabel || !customLabel || isSaving) {
      return;
    }
    setIsSaving(true);
    try {
      const savedItem = await queryHistoryDb.saveQueryHistoryItem(selectedOrg, soql, sObject, {
        sObjectLabel,
        isTooling,
        incrementRunCount: false,
        isFavorite: true,
        customLabel,
        folder,
      });
      if (savedItem) {
        setQueryHistoryItem(savedItem);
      }
    } catch (ex) {
      logger.warn('Unable to save favorite', ex);
      fireToast({ message: 'There was a problem saving your query. Please try again.', type: 'error' });
    } finally {
      setIsSaving(false);
    }
  }

  async function handleRemove() {
    if (!queryHistoryItem) {
      return;
    }

    try {
      await queryHistoryDb.setAsFavorite(queryHistoryItem.key, false);
    } catch (ex) {
      logger.warn('Unable to save favorite', ex);
    }
    popoverRef.current?.close();
  }

  function handleOpenHistory() {
    onOpenHistory('SAVED');
    popoverRef.current?.close();
  }

  return (
    <div className={className}>
      <Popover
        ref={popoverRef}
        onChange={handlePopoverChange}
        header={
          <header className="slds-popover__header">
            <h2 className="slds-text-heading_small" title="Save query to favorites">
              Save query to favorites
            </h2>
          </header>
        }
        content={
          <Fragment>
            {loading && <Spinner />}
            <Textarea
              id="soql-manual"
              label={
                <Grid align="spread">
                  <div className="slds-m-right_x-small">
                    <span>Saved SOQL Query</span>
                  </div>
                </Grid>
              }
            >
              <MonacoEditor
                height="300px"
                language="soql"
                value={soql}
                options={{
                  minimap: { enabled: false },
                  tabSize: 2,
                  readOnly: true,
                  lineNumbers: 'off',
                  glyphMargin: false,
                  folding: false,
                  scrollBeyondLastLine: false,
                }}
              />
            </Textarea>
            <form
              id="save-favorite-form"
              onSubmit={(ev) => {
                ev.preventDefault();
                handleSave();
              }}
            >
              <Grid vertical className="slds-m-top_xx-small">
                <div>
                  <p className="slds-text-body_small slds-text-color_weak">Saved queries are visible in Query History.</p>
                  <button className="slds-button" type="button" onClick={handleOpenHistory}>
                    View all saved queries
                  </button>
                </div>
                <hr className="slds-m-vertical_x-small" />
                <Input id="saved-query-name" label="Saved Query Name" className="slds-grow" isRequired>
                  <input
                    id="saved-query-name"
                    className="slds-input"
                    value={name}
                    placeholder="Choose a name"
                    required
                    autoComplete="off"
                    autoFocus
                    onChange={(event) => setName(event.target.value)}
                  />
                </Input>
                <div className="slds-m-top_x-small">
                  <SavedQueryFolderField id={`${fieldId}-folder`} value={folder} onChange={setFolder} />
                </div>
              </Grid>
            </form>
          </Fragment>
        }
        footer={
          <footer className="slds-popover__footer">
            <Grid verticalAlign="center" align="spread">
              <button className="slds-button slds-button_neutral" onClick={() => handleRemove()} disabled={isDirty}>
                Remove
              </button>
              {/* The form's onSubmit owns the save (a click here submits the form) — the guarded click
                  only blocks the submit while disabled, otherwise the save would fire twice per click */}
              <button
                form="save-favorite-form"
                className="slds-button slds-button_brand"
                type="submit"
                {...ariaDisabledButtonProps(!isDirty || !name.trim() || isSaving, () => {})}
              >
                {isDirty ? (
                  'Save'
                ) : (
                  <Fragment>
                    <Icon type="utility" icon="success" className="slds-button__icon slds-button__icon_left" />
                    Saved
                  </Fragment>
                )}
              </button>
            </Grid>
          </footer>
        }
        buttonProps={{
          className: 'slds-button slds-button_neutral',
          disabled,
        }}
      >
        <Icon type="utility" icon="favorite" description="Save query to favorites" className="slds-button__icon slds-button__icon_left" />
        Save
      </Popover>
    </div>
  );
};

export default SaveFavoriteSoql;
