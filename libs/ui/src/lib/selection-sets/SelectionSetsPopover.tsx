import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { multiWordObjectFilter } from '@jetstream/shared/utils';
import { Maybe, SalesforceOrgUi, SelectionItemType, SelectionSet, SelectionSetItem, SelectionSetRecent } from '@jetstream/types';
import { salesforceOrgsById } from '@jetstream/ui/app-state';
import { hasDexieDb, SELECTION_SET_MAX_NAME_LENGTH, selectionSetDb, SelectionSetLimitError } from '@jetstream/ui/db';
import { formatDistanceToNow } from 'date-fns/formatDistanceToNow';
import { useLiveQuery } from 'dexie-react-hooks';
import { useAtomValue } from 'jotai';
import { FormEvent, ReactNode, useId, useMemo, useRef, useState } from 'react';
import Checkbox from '../form/checkbox/Checkbox';
import DropDown from '../form/dropdown/DropDown';
import Input from '../form/input/Input';
import SearchInput from '../form/search-input/SearchInput';
import { Popover, PopoverRef } from '../popover/Popover';
import { fireToast } from '../toast/AppToast';
import Icon from '../widgets/Icon';
import { useAnnouncer } from '../widgets/useAnnouncer';
import { getApplySelectionMessage, PortableItemIndex, SelectionSetNoun } from './selection-set.utils';
import { useRecentSelectionCapture } from './useRecentSelectionCapture';

/** Above this many saved sets the list gets a filter input */
const FILTER_THRESHOLD = 6;
/** Labels named in a recent selection row before "+N more" */
const RECENT_PREVIEW_COUNT = 3;

/**
 * Opts a multi-select list into saved selections. Passed to the list components as their `selectionSets` prop;
 * without it the list renders exactly as before.
 */
export interface SelectionSetConfig<TItem> {
  itemType: SelectionItemType;
  /** The tool the list is in (e.g. `permission-manager`), for "Only show in this tool" and recent selections */
  surface: string;
  org: SalesforceOrgUi;
  /** How an item is stored in a set - defaults to the list item id and label, for lists keyed by API name */
  getPortableItem?: (item: TItem) => SelectionSetItem;
  /** Extra explanation appended when some items of a set are not in the list (e.g. a toggle that hides them) */
  getMissingItemHint?: (missing: SelectionSetItem[]) => string | null;
}

type ApplyMode = 'replace' | 'add';

export interface SelectionSetsPopoverProps<TItem> {
  config: SelectionSetConfig<TItem>;
  noun: SelectionSetNoun;
  /** The full, unfiltered list - null while it loads */
  items: Maybe<TItem[]>;
  getItemId: (item: TItem) => string;
  defaultGetPortableItem: (item: TItem) => SelectionSetItem;
  selectedIds: string[];
  disabled?: boolean;
  /** Called with the complete new selection */
  onApply: (selectedIds: string[]) => void;
}

type SaveFormState = { recentKey: SelectionSetRecent['key'] | null; items: SelectionSetItem[] };

/**
 * The "Saved selections" button on a list's "N items selected" row, plus the automatic capture of recent
 * selections for that list.
 */
export function SelectionSetsPopover<TItem>({
  config,
  noun,
  items,
  getItemId,
  defaultGetPortableItem,
  selectedIds,
  disabled = false,
  onApply,
}: SelectionSetsPopoverProps<TItem>) {
  const { itemType, surface, org, getMissingItemHint } = config;
  const getPortableItem = config.getPortableItem ?? defaultGetPortableItem;
  const popoverRef = useRef<PopoverRef>(null);
  const { announce, announcer } = useAnnouncer();

  const index = useMemo(
    () => (items ? new PortableItemIndex(items, getItemId, getPortableItem) : null),
    [items, getItemId, getPortableItem],
  );

  const getSelectedPortableItems = () => index?.toPortableItems(selectedIds) ?? [];

  const { startNewSession } = useRecentSelectionCapture({
    itemType,
    surface,
    orgUniqueId: org.uniqueId,
    selectedIds,
    getSelectedPortableItems,
    disabled: disabled || !index,
  });

  function handleApply({ name, setItems }: { name: string; setItems: SelectionSetItem[] }, mode: ApplyMode) {
    if (!index || disabled) {
      return;
    }
    const { matchedIds, missing } = index.resolve(setItems);
    const message = getApplySelectionMessage({
      setName: name,
      noun,
      totalCount: setItems.length,
      matchedCount: matchedIds.length,
      missing,
      hint: missing.length ? getMissingItemHint?.(missing) : null,
    });
    if (matchedIds.length === 0) {
      fireToast({ type: 'warning', message: message ?? '' });
      return;
    }
    const nextSelectedIds = mode === 'replace' ? matchedIds : [...selectedIds, ...matchedIds.filter((id) => !selectedIds.includes(id))];
    startNewSession(null);
    onApply(nextSelectedIds);
    popoverRef.current?.close();
    if (message) {
      fireToast({ type: 'warning', message });
    } else {
      announce(
        `${mode === 'replace' ? 'Applied' : 'Added'} "${name}". ${formatNumber(nextSelectedIds.length)} ${
          nextSelectedIds.length === 1 ? noun.singular : noun.plural
        } selected.`,
      );
    }
  }

  return (
    <>
      {announcer}
      <Popover
        ref={popoverRef}
        testId="selection-sets-popover"
        placement="bottom-start"
        trapFocus
        size="medium"
        bodyStyle={css`
          max-height: 60vh;
          overflow-y: auto;
        `}
        header={
          <header className="slds-popover__header">
            <h2 className="slds-text-heading_small">Saved selections</h2>
          </header>
        }
        content={
          <SelectionSetsPanel
            itemType={itemType}
            surface={surface}
            org={org}
            noun={noun}
            index={index}
            disabled={disabled}
            getSelectedPortableItems={getSelectedPortableItems}
            onApply={handleApply}
          />
        }
        buttonProps={{
          className: 'slds-button slds-button_icon slds-button_icon-x-small',
          'aria-label': 'Saved selections',
          'data-testid': 'selection-sets-trigger',
        }}
        tooltipProps={{ content: 'Saved selections', openDelay: 500 }}
      >
        <Icon type="utility" icon="bookmark" className="slds-button__icon" omitContainer />
      </Popover>
    </>
  );
}

interface SelectionSetsPanelProps {
  itemType: SelectionItemType;
  surface: string;
  org: SalesforceOrgUi;
  noun: SelectionSetNoun;
  index: PortableItemIndex<unknown> | null;
  disabled: boolean;
  getSelectedPortableItems: () => SelectionSetItem[];
  onApply: (set: { name: string; setItems: SelectionSetItem[] }, mode: ApplyMode) => void;
}

function SelectionSetsPanel({ itemType, surface, org, noun, index, disabled, getSelectedPortableItems, onApply }: SelectionSetsPanelProps) {
  const orgsById = useAtomValue(salesforceOrgsById);
  const savedSets = useLiveQuery(() => (hasDexieDb() ? selectionSetDb.getSets(itemType, surface) : []), [itemType, surface]);
  const recents = useLiveQuery(() => (hasDexieDb() ? selectionSetDb.getRecents(itemType, org.uniqueId) : []), [itemType, org.uniqueId]);
  const [saveForm, setSaveForm] = useState<SaveFormState | null>(null);
  const [filter, setFilter] = useState('');

  const currentItems = getSelectedPortableItems();
  const hasSelection = currentItems.length > 0;
  const applyDisabled = disabled || !index;

  const savedRows = useMemo(() => {
    const rows = (savedSets ?? []).map((set) => ({ set, matchCount: index ? index.countMatches(set.items) : null }));
    const filteredRows = filter ? rows.filter(({ set }) => multiWordObjectFilter(['name'], filter)(set)) : rows;
    // Sets with nothing in this org are least useful here, so they go last (the sort is stable, keeping name order)
    return filteredRows.sort((left, right) => Number(left.matchCount === 0) - Number(right.matchCount === 0));
  }, [savedSets, index, filter]);

  function getSourceOrgLabel({ sourceOrgId, sourceOrgLabel }: SelectionSet) {
    const sourceOrg = sourceOrgId ? orgsById[sourceOrgId] : null;
    return sourceOrg?.label ?? sourceOrgLabel;
  }

  return (
    <div>
      {saveForm ? (
        <SaveSelectionForm itemType={itemType} surface={surface} org={org} noun={noun} state={saveForm} onDone={() => setSaveForm(null)} />
      ) : (
        <button
          type="button"
          className="slds-button slds-button_neutral slds-button_stretch"
          disabled={!hasSelection}
          onClick={() => setSaveForm({ recentKey: null, items: currentItems })}
        >
          <Icon type="utility" icon="save" className="slds-button__icon slds-button__icon_left" omitContainer />
          Save current selection
        </button>
      )}

      <section className="slds-m-top_medium" aria-labelledby="selection-sets-saved-heading">
        <h3 id="selection-sets-saved-heading" className="slds-text-title_caps slds-m-bottom_x-small">
          Saved
        </h3>
        {(savedSets?.length ?? 0) > FILTER_THRESHOLD && (
          <div className="slds-m-bottom_x-small">
            <SearchInput id={`selection-sets-filter-${itemType}`} placeholder="Filter saved selections" onChange={setFilter} />
          </div>
        )}
        {!savedSets?.length && <p className="slds-text-color_weak">Nothing saved yet.</p>}
        <ul>
          {savedRows.map(({ set, matchCount }) => (
            <SavedSelectionRow
              key={set.key}
              set={set}
              noun={noun}
              matchCount={matchCount}
              sourceOrgLabel={getSourceOrgLabel(set)}
              applyDisabled={applyDisabled}
              canAdd={hasSelection && !!matchCount}
              hasSelection={hasSelection}
              org={org}
              getSelectedPortableItems={getSelectedPortableItems}
              onApply={onApply}
            />
          ))}
        </ul>
      </section>

      <section className="slds-m-top_medium" aria-labelledby="selection-sets-recent-heading">
        <h3 id="selection-sets-recent-heading" className="slds-text-title_caps slds-m-bottom_x-small">
          Recent selections
        </h3>
        {!recents?.length && <p className="slds-text-color_weak">Selections you make in this org show up here.</p>}
        <ul>
          {recents?.map((recent) => (
            <RecentSelectionRow
              key={recent.key}
              recent={recent}
              applyDisabled={applyDisabled}
              canAdd={hasSelection && !!index?.countMatches(recent.items)}
              onApply={onApply}
              onSaveAs={() => setSaveForm({ recentKey: recent.key, items: recent.items })}
            />
          ))}
        </ul>
      </section>
    </div>
  );
}

function RowShell({ dimmed, children }: { dimmed?: boolean; children: ReactNode }) {
  return (
    <li
      className="slds-grid slds-grid_vertical-align-center slds-p-vertical_xx-small"
      css={css`
        gap: 0.25rem;
        ${
          dimmed &&
          css`
            opacity: 0.6;
          `
        }
      `}
    >
      {children}
    </li>
  );
}

interface SavedSelectionRowProps {
  set: SelectionSet;
  noun: SelectionSetNoun;
  matchCount: number | null;
  sourceOrgLabel: string | null;
  applyDisabled: boolean;
  canAdd: boolean;
  hasSelection: boolean;
  org: SalesforceOrgUi;
  getSelectedPortableItems: () => SelectionSetItem[];
  onApply: SelectionSetsPanelProps['onApply'];
}

function SavedSelectionRow({
  set,
  noun,
  matchCount,
  sourceOrgLabel,
  applyDisabled,
  canAdd,
  hasSelection,
  org,
  getSelectedPortableItems,
  onApply,
}: SavedSelectionRowProps) {
  const [mode, setMode] = useState<'view' | 'rename' | 'confirm-delete'>('view');
  const [name, setName] = useState(set.name);
  const inputId = useId();
  const total = set.items.length;
  const countLabel =
    matchCount === null || matchCount === total
      ? `${formatNumber(total)} ${total === 1 ? noun.singular : noun.plural}`
      : `${formatNumber(matchCount)} of ${formatNumber(total)} in this org`;

  async function handleRename(event: FormEvent) {
    event.preventDefault();
    try {
      const existing = await selectionSetDb.findSetByName(set.itemType, name);
      if (existing && existing.key !== set.key) {
        fireToast({ type: 'warning', message: `A saved selection named "${existing.name}" already exists.` });
        return;
      }
      await selectionSetDb.renameSet(set.key, name);
      setMode('view');
    } catch (ex) {
      handleError('rename', ex);
    }
  }

  async function handleAction(action: string) {
    try {
      if (action === 'rename') {
        setName(set.name);
        setMode('rename');
      } else if (action === 'update') {
        await selectionSetDb.updateSetItems(set.key, {
          items: getSelectedPortableItems(),
          sourceOrgId: org.uniqueId,
          sourceOrgLabel: org.label,
        });
        fireToast({ type: 'success', message: `Updated "${set.name}" with the current selection.` });
      } else if (action === 'delete') {
        setMode('confirm-delete');
      }
    } catch (ex) {
      handleError('update', ex);
    }
  }

  if (mode === 'rename') {
    return (
      <RowShell>
        <form
          className="slds-grid slds-grid_vertical-align-end slds-grow"
          css={css`
            gap: 0.25rem;
          `}
          onSubmit={handleRename}
        >
          <Input id={inputId} label={`Rename ${set.name}`} hideLabel className="slds-grow">
            <input
              id={inputId}
              className="slds-input"
              value={name}
              maxLength={SELECTION_SET_MAX_NAME_LENGTH}
              autoComplete="off"
              autoFocus
              onChange={(event) => setName(event.target.value)}
            />
          </Input>
          <button type="submit" className="slds-button slds-button_brand" disabled={!name.trim()}>
            Save
          </button>
          <button type="button" className="slds-button slds-button_neutral" onClick={() => setMode('view')}>
            Cancel
          </button>
        </form>
      </RowShell>
    );
  }

  if (mode === 'confirm-delete') {
    return (
      <RowShell>
        <span className="slds-grow">Delete "{set.name}"?</span>
        <button
          type="button"
          className="slds-button slds-button_destructive"
          autoFocus
          onClick={() => selectionSetDb.deleteSet(set.key).catch((ex) => handleError('delete', ex))}
        >
          Delete
        </button>
        <button type="button" className="slds-button slds-button_neutral" onClick={() => setMode('view')}>
          Cancel
        </button>
      </RowShell>
    );
  }

  return (
    <RowShell dimmed={matchCount === 0}>
      <button
        type="button"
        className="slds-button slds-button_reset slds-grow slds-text-align_left slds-truncate"
        title={`Replace the selection with "${set.name}"`}
        disabled={applyDisabled}
        onClick={() => onApply({ name: set.name, setItems: set.items }, 'replace')}
      >
        <span className="slds-text-link slds-truncate slds-show">{set.name}</span>
        <span className="slds-text-body_small slds-text-color_weak slds-truncate slds-show">
          {countLabel}
          {sourceOrgLabel && ` • ${sourceOrgLabel}`}
          {set.surface && ' • this tool only'}
        </span>
      </button>
      {canAdd && (
        <button
          type="button"
          className="slds-button slds-button_icon slds-button_icon-border-filled slds-button_icon-x-small"
          title={`Add "${set.name}" to the selection`}
          aria-label={`Add "${set.name}" to the selection`}
          disabled={applyDisabled}
          onClick={() => onApply({ name: set.name, setItems: set.items }, 'add')}
        >
          <Icon type="utility" icon="add" className="slds-button__icon" omitContainer />
        </button>
      )}
      <DropDown
        position="right"
        buttonClassName="slds-button slds-button_icon slds-button_icon-border-filled slds-button_icon-x-small"
        description={`Actions for ${set.name}`}
        actionText={`Actions for ${set.name}`}
        usePortal
        items={[
          { id: 'rename', value: 'Rename' },
          { id: 'update', value: 'Update with current selection', disabled: !hasSelection },
          { id: 'delete', value: 'Delete' },
        ]}
        onSelected={handleAction}
      />
    </RowShell>
  );
}

function RecentSelectionRow({
  recent,
  applyDisabled,
  canAdd,
  onApply,
  onSaveAs,
}: {
  recent: SelectionSetRecent;
  applyDisabled: boolean;
  canAdd: boolean;
  onApply: SelectionSetsPanelProps['onApply'];
  onSaveAs: () => void;
}) {
  const labels = recent.items.slice(0, RECENT_PREVIEW_COUNT).map(({ label, key }) => label || key);
  const remainder = recent.items.length - labels.length;
  const name = remainder > 0 ? `${labels.join(', ')} +${formatNumber(remainder)} more` : labels.join(', ');
  const applyTarget = { name: 'recent selection', setItems: recent.items };

  return (
    <RowShell>
      <button
        type="button"
        className="slds-button slds-button_reset slds-grow slds-text-align_left slds-truncate"
        title={`Replace the selection with: ${name}`}
        disabled={applyDisabled}
        onClick={() => onApply(applyTarget, 'replace')}
      >
        <span className="slds-text-link slds-truncate slds-show">{name}</span>
        <span className="slds-text-body_small slds-text-color_weak slds-show">
          {formatDistanceToNow(recent.updatedAt, { addSuffix: true })}
        </span>
      </button>
      {canAdd && (
        <button
          type="button"
          className="slds-button slds-button_icon slds-button_icon-border-filled slds-button_icon-x-small"
          title="Add to the selection"
          aria-label={`Add ${name} to the selection`}
          disabled={applyDisabled}
          onClick={() => onApply(applyTarget, 'add')}
        >
          <Icon type="utility" icon="add" className="slds-button__icon" omitContainer />
        </button>
      )}
      <button
        type="button"
        className="slds-button slds-button_icon slds-button_icon-border-filled slds-button_icon-x-small"
        title="Save as..."
        aria-label={`Save ${name} as a named selection`}
        onClick={onSaveAs}
      >
        <Icon type="utility" icon="save" className="slds-button__icon" omitContainer />
      </button>
      <button
        type="button"
        className="slds-button slds-button_icon slds-button_icon-border-filled slds-button_icon-x-small"
        title="Remove"
        aria-label={`Remove recent selection ${name}`}
        onClick={() => selectionSetDb.deleteRecent(recent.key).catch((ex) => handleError('remove', ex))}
      >
        <Icon type="utility" icon="close" className="slds-button__icon" omitContainer />
      </button>
    </RowShell>
  );
}

function SaveSelectionForm({
  itemType,
  surface,
  org,
  noun,
  state,
  onDone,
}: {
  itemType: SelectionItemType;
  surface: string;
  org: SalesforceOrgUi;
  noun: SelectionSetNoun;
  state: SaveFormState;
  onDone: () => void;
}) {
  const inputId = useId();
  const checkboxId = useId();
  const [name, setName] = useState('');
  const [onlyThisTool, setOnlyThisTool] = useState(false);
  const [overwriteTarget, setOverwriteTarget] = useState<SelectionSet | null>(null);
  const [saving, setSaving] = useState(false);

  async function save(replaceKey?: SelectionSet['key']) {
    setSaving(true);
    try {
      const input = {
        itemType,
        surface: onlyThisTool ? surface : null,
        name,
        items: state.items,
        sourceOrgId: org.uniqueId,
        sourceOrgLabel: org.label,
        replaceKey,
      };
      const saved = state.recentKey ? await selectionSetDb.saveRecentAsSet(state.recentKey, input) : await selectionSetDb.saveSet(input);
      fireToast({
        type: 'success',
        message: `Saved "${saved.name}" (${formatNumber(saved.items.length)} ${saved.items.length === 1 ? noun.singular : noun.plural}).`,
      });
      onDone();
    } catch (ex) {
      handleError('save', ex);
      setSaving(false);
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || saving) {
      return;
    }
    try {
      const existing = await selectionSetDb.findSetByName(itemType, name);
      if (existing) {
        setOverwriteTarget(existing);
        return;
      }
      await save();
    } catch (ex) {
      handleError('save', ex);
    }
  }

  if (overwriteTarget) {
    return (
      <div role="group" aria-labelledby={`${inputId}-overwrite`} className="slds-box slds-box_x-small">
        <p id={`${inputId}-overwrite`} className="slds-m-bottom_x-small">
          A saved selection named "{overwriteTarget.name}" already exists. Overwrite it?
        </p>
        <button
          type="button"
          className="slds-button slds-button_destructive"
          autoFocus
          disabled={saving}
          onClick={() => save(overwriteTarget.key)}
        >
          Overwrite
        </button>
        <button type="button" className="slds-button slds-button_neutral" onClick={() => setOverwriteTarget(null)}>
          Cancel
        </button>
      </div>
    );
  }

  return (
    <form className="slds-box slds-box_x-small" onSubmit={handleSubmit}>
      <Input id={inputId} label="Name" isRequired>
        <input
          id={inputId}
          className="slds-input"
          value={name}
          maxLength={SELECTION_SET_MAX_NAME_LENGTH}
          autoComplete="off"
          autoFocus
          required
          onChange={(event) => setName(event.target.value)}
        />
      </Input>
      <Checkbox
        id={checkboxId}
        className="slds-m-top_x-small"
        checked={onlyThisTool}
        label="Only show in this tool"
        onChange={setOnlyThisTool}
      />
      <div className="slds-m-top_x-small">
        <button type="submit" className="slds-button slds-button_brand" disabled={!name.trim() || saving}>
          Save {formatNumber(state.items.length)} {state.items.length === 1 ? noun.singular : noun.plural}
        </button>
        <button type="button" className="slds-button slds-button_neutral" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function handleError(action: string, ex: unknown) {
  if (ex instanceof SelectionSetLimitError) {
    fireToast({ type: 'error', message: ex.message });
    return;
  }
  logger.warn(`[SELECTION SETS] Unable to ${action} selection`, ex);
  fireToast({ type: 'error', message: `There was a problem trying to ${action} the selection. Please try again.` });
}

export default SelectionSetsPopover;
