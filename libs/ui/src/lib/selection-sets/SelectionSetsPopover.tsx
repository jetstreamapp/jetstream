import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { multiWordObjectFilter } from '@jetstream/shared/utils';
import {
  Maybe,
  SalesforceOrgUi,
  SelectionItemType,
  SelectionSet,
  SelectionSetItem,
  SelectionSetRecent,
  SelectionSetSurface,
} from '@jetstream/types';
import { salesforceOrgsById } from '@jetstream/ui/app-state';
import {
  hasDexieDb,
  SELECTION_SET_MAX_NAME_LENGTH,
  selectionSetDb,
  SelectionSetLimitError,
  SelectionSetNameConflictError,
} from '@jetstream/ui/db';
import { formatDistanceToNow } from 'date-fns/formatDistanceToNow';
import { useLiveQuery } from 'dexie-react-hooks';
import { useAtomValue } from 'jotai';
import { FormEvent, ReactNode, useId, useMemo, useRef, useState } from 'react';
import Checkbox from '../form/checkbox/Checkbox';
import DropDown from '../form/dropdown/DropDown';
import Input from '../form/input/Input';
import RadioButton from '../form/radio/RadioButton';
import RadioGroup from '../form/radio/RadioGroup';
import SearchInput from '../form/search-input/SearchInput';
import { Popover, PopoverRef } from '../popover/Popover';
import { fireToast } from '../toast/AppToast';
import Icon from '../widgets/Icon';
import Tooltip from '../widgets/Tooltip';
import { useAnnouncer } from '../widgets/useAnnouncer';
import {
  formatSelectionCount,
  getApplySelectionMessage,
  getRecentsForScope,
  getStoredRecentScope,
  getSurfaceLabel,
  PortableItemIndex,
  RecentSelectionScope,
  SelectionSetNoun,
  storeRecentScope,
} from './selection-set.utils';
import { useRecentSelectionCapture } from './useRecentSelectionCapture';

/** Above this many saved sets the list gets a filter input */
const FILTER_THRESHOLD = 6;
/** Labels named in a recent selection row before "+N more" */
const RECENT_PREVIEW_COUNT = 3;
/** Labels listed in a row's tooltip before "and N more" */
const TOOLTIP_ITEM_COUNT = 20;

/**
 * Opts a multi-select list into saved selections. Passed to the list components as their `selectionSets` prop;
 * without it the list renders exactly as before.
 */
export interface SelectionSetConfig<TItem> {
  itemType: SelectionItemType;
  /** The tool the list is in (e.g. `permission-manager`), for "Only show in this tool" and recent selections */
  surface: SelectionSetSurface;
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

/** `recentKeys` are the copies of the recent being promoted, empty when saving the current selection */
type SaveFormState = { recentKeys: SelectionSetRecent['key'][]; items: SelectionSetItem[] };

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
      announce(`${mode === 'replace' ? 'Applied' : 'Added'} "${name}". ${formatSelectionCount(nextSelectedIds.length, noun)} selected.`);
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
        size="large"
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
            getMissingItemHint={getMissingItemHint}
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
  surface: SelectionSetSurface;
  org: SalesforceOrgUi;
  noun: SelectionSetNoun;
  index: PortableItemIndex<unknown> | null;
  disabled: boolean;
  getSelectedPortableItems: () => SelectionSetItem[];
  getMissingItemHint?: SelectionSetConfig<unknown>['getMissingItemHint'];
  onApply: (set: { name: string; setItems: SelectionSetItem[] }, mode: ApplyMode) => void;
}

function SelectionSetsPanel({
  itemType,
  surface,
  org,
  noun,
  index,
  disabled,
  getSelectedPortableItems,
  getMissingItemHint,
  onApply,
}: SelectionSetsPanelProps) {
  const orgsById = useAtomValue(salesforceOrgsById);
  const savedSets = useLiveQuery(() => (hasDexieDb() ? selectionSetDb.getSets(itemType, surface) : []), [itemType, surface]);
  const recents = useLiveQuery(() => (hasDexieDb() ? selectionSetDb.getRecents(itemType, org.uniqueId) : []), [itemType, org.uniqueId]);
  const [saveForm, setSaveForm] = useState<SaveFormState | null>(null);
  const [filter, setFilter] = useState('');
  const [recentScope, setRecentScope] = useState<RecentSelectionScope>(getStoredRecentScope);
  const recentScopeName = useId();

  const visibleRecents = useMemo(() => getRecentsForScope(recents ?? [], surface, recentScope), [recents, surface, recentScope]);
  const hasOtherToolRecents = !!recents?.some((recent) => recent.surface !== surface);

  function handleRecentScopeChange(scope: RecentSelectionScope) {
    setRecentScope(scope);
    storeRecentScope(scope);
  }

  const currentItems = getSelectedPortableItems();
  const hasSelection = currentItems.length > 0;
  const applyDisabled = disabled || !index;

  const savedRows = useMemo(() => {
    const rows = (savedSets ?? []).map((set) => {
      const missing = index ? index.resolve(set.items).missing : null;
      const missingHint = missing?.length ? (getMissingItemHint?.(missing) ?? null) : null;
      return { set, missing, missingHint, matchCount: missing ? set.items.length - missing.length : null };
    });
    const filteredRows = filter ? rows.filter(({ set }) => multiWordObjectFilter(['name'], filter)(set)) : rows;
    // Sets with nothing in this org are least useful here, so they go last (the sort is stable, keeping name order)
    return filteredRows.sort((left, right) => Number(left.matchCount === 0) - Number(right.matchCount === 0));
  }, [savedSets, index, filter, getMissingItemHint]);

  function getSourceOrgLabel({ sourceOrgId, sourceOrgLabel }: SelectionSet) {
    const sourceOrg = sourceOrgId ? orgsById[sourceOrgId] : null;
    return sourceOrg?.label ?? sourceOrgLabel;
  }

  return (
    // The popover is portaled, but React still bubbles events through the component tree: without this, submitting
    // the save or rename form would also submit a form the list sits in (Create Object's deploy form)
    <div onSubmit={(event) => event.stopPropagation()}>
      {saveForm ? (
        <SaveSelectionForm itemType={itemType} surface={surface} org={org} noun={noun} state={saveForm} onDone={() => setSaveForm(null)} />
      ) : (
        <button
          type="button"
          className="slds-button slds-button_neutral slds-button_stretch"
          disabled={!hasSelection}
          onClick={() => setSaveForm({ recentKeys: [], items: currentItems })}
        >
          <Icon type="utility" icon="save" className="slds-button__icon slds-button__icon_left" omitContainer />
          Save current selection
        </button>
      )}

      <section className="slds-m-top_medium" aria-labelledby="selection-sets-saved-heading">
        <h3 id="selection-sets-saved-heading" className="slds-text-title_caps slds-m-bottom_x-small">
          Saved
        </h3>
        {/* Stays visible while a filter is applied, even if deleting a set drops the count below the threshold */}
        {((savedSets?.length ?? 0) > FILTER_THRESHOLD || !!filter) && (
          <div className="slds-m-bottom_x-small">
            <SearchInput id={`selection-sets-filter-${itemType}`} placeholder="Filter saved selections" onChange={setFilter} />
          </div>
        )}
        {!savedSets?.length && <p className="slds-text-color_weak">Nothing saved yet.</p>}
        <ul>
          {savedRows.map(({ set, missing, missingHint, matchCount }) => (
            <SavedSelectionRow
              key={set.key}
              set={set}
              noun={noun}
              matchCount={matchCount}
              missing={missing ?? []}
              missingHint={missingHint}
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
        <div className="slds-grid slds-grid_align-spread slds-grid_vertical-align-center slds-m-bottom_x-small">
          <h3 id="selection-sets-recent-heading" className="slds-text-title_caps">
            Recent
          </h3>
          {/* Only offered once another tool has recents - until then both options list the same thing */}
          {(hasOtherToolRecents || recentScope === 'all') && (
            <RadioGroup label="Show recent selections from" hideLabel isButtonGroup>
              <RadioButton
                name={recentScopeName}
                label="This tool"
                value="tool"
                checked={recentScope === 'tool'}
                onChange={() => handleRecentScopeChange('tool')}
              />
              <RadioButton
                name={recentScopeName}
                label="All tools"
                value="all"
                checked={recentScope === 'all'}
                onChange={() => handleRecentScopeChange('all')}
              />
            </RadioGroup>
          )}
        </div>
        {!visibleRecents.length && (
          <p className="slds-text-color_weak">
            {hasOtherToolRecents
              ? 'No recent selections in this tool yet. Choose "All tools" to see selections from other tools.'
              : 'Selections you make in this org show up here after you leave the page.'}
          </p>
        )}
        <ul>
          {visibleRecents.map(({ recent, copyKeys }) => (
            <RecentSelectionRow
              key={recent.key}
              recent={recent}
              copyKeys={copyKeys}
              fromOtherTool={recent.surface !== surface}
              noun={noun}
              applyDisabled={applyDisabled}
              canAdd={hasSelection && !!index?.countMatches(recent.items)}
              onApply={onApply}
              onSaveAs={() => setSaveForm({ recentKeys: copyKeys, items: recent.items })}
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
      className="slds-grid slds-grid_vertical-align-start slds-p-vertical_x-small"
      css={css`
        gap: 0.5rem;
        & + & {
          border-top: 1px solid var(--slds-g-color-border-base-1, #e5e5e5);
        }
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

/** Icon buttons stay on the first line of a row instead of wrapping under the text */
function RowActions({ children }: { children: ReactNode }) {
  return (
    <div
      className="slds-grid slds-shrink-none"
      css={css`
        gap: 0.25rem;
      `}
    >
      {children}
    </div>
  );
}

const rowNameStyle = css`
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
`;

/** The items of a set, for a row tooltip */
function ItemListTooltipContent({ heading, items, hint }: { heading: string; items: SelectionSetItem[]; hint?: string | null }) {
  const listed = items.slice(0, TOOLTIP_ITEM_COUNT);
  const remainder = items.length - listed.length;
  return (
    <div>
      <p className="slds-m-bottom_xx-small">{heading}</p>
      <ul>
        {listed.map(({ key, label }) => (
          <li key={key}>{label || key}</li>
        ))}
      </ul>
      {remainder > 0 && <p className="slds-m-top_xx-small">and {formatNumber(remainder)} more</p>}
      {hint && <p className="slds-m-top_x-small">{hint}</p>}
    </div>
  );
}

/**
 * The main, clickable part of a row. Unavailable rows use aria-disabled rather than disabled so they keep focus
 * and pointer events, which is what lets the tooltip explain why.
 */
function RowApplyButton({
  unavailable,
  tooltip,
  onClick,
  children,
}: {
  unavailable: boolean;
  tooltip: ReactNode;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip className="slds-grow" content={tooltip} openDelay={300}>
      <button
        type="button"
        className="slds-button slds-button_reset slds-text-align_left slds-show"
        css={css`
          width: 100%;
          min-width: 0;
          ${
            unavailable &&
            css`
              cursor: not-allowed;
            `
          }
        `}
        aria-disabled={unavailable || undefined}
        onClick={() => {
          if (!unavailable) {
            onClick();
          }
        }}
      >
        {children}
      </button>
    </Tooltip>
  );
}

interface SavedSelectionRowProps {
  set: SelectionSet;
  noun: SelectionSetNoun;
  matchCount: number | null;
  /** Items of the set that are not in this org's list */
  missing: SelectionSetItem[];
  /** Why some of `missing` may be hidden rather than absent (e.g. a visibility toggle) */
  missingHint: string | null;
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
  missing,
  missingHint,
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
      ? formatSelectionCount(total, noun)
      : `${formatNumber(matchCount)} of ${formatNumber(total)} found in this org`;
  const noneInOrg = matchCount === 0;

  async function handleRename(event: FormEvent) {
    event.preventDefault();
    try {
      await selectionSetDb.renameSet(set.key, name);
      setMode('view');
    } catch (ex) {
      if (ex instanceof SelectionSetNameConflictError) {
        fireToast({ type: 'warning', message: ex.message });
        return;
      }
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

  const tooltip = noneInOrg ? (
    <ItemListTooltipContent
      heading={`None of these ${noun.plural} are in this org, so this selection can't be applied:`}
      items={set.items}
      hint={missingHint}
    />
  ) : missing.length > 0 ? (
    <ItemListTooltipContent heading="Not in this org, so they won't be selected:" items={missing} hint={missingHint} />
  ) : (
    <ItemListTooltipContent heading="Replace the selection with:" items={set.items} />
  );

  return (
    <RowShell dimmed={noneInOrg}>
      <RowApplyButton
        unavailable={applyDisabled || noneInOrg}
        tooltip={tooltip}
        onClick={() => onApply({ name: set.name, setItems: set.items }, 'replace')}
      >
        <span className="slds-text-link slds-show" css={rowNameStyle}>
          {set.name}
        </span>
        <span className="slds-text-body_small slds-text-color_weak slds-show">{countLabel}</span>
        {sourceOrgLabel && <span className="slds-text-body_small slds-text-color_weak slds-show slds-truncate">From {sourceOrgLabel}</span>}
        {set.surface && <span className="slds-text-body_small slds-text-color_weak slds-show">Only listed in this tool</span>}
      </RowApplyButton>
      <RowActions>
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
      </RowActions>
    </RowShell>
  );
}

function RecentSelectionRow({
  recent,
  copyKeys,
  fromOtherTool,
  noun,
  applyDisabled,
  canAdd,
  onApply,
  onSaveAs,
}: {
  recent: SelectionSetRecent;
  /** Every copy the row stands for - removing the row removes them all */
  copyKeys: SelectionSetRecent['key'][];
  /** Captured in a tool other than the one the list is in */
  fromOtherTool: boolean;
  noun: SelectionSetNoun;
  applyDisabled: boolean;
  canAdd: boolean;
  onApply: SelectionSetsPanelProps['onApply'];
  onSaveAs: () => void;
}) {
  const labels = recent.items.slice(0, RECENT_PREVIEW_COUNT).map(({ label, key }) => label || key);
  const remainder = recent.items.length - labels.length;
  const name = remainder > 0 ? `${labels.join(', ')} +${formatNumber(remainder)} more` : labels.join(', ');
  const applyTarget = { name: 'recent selection', setItems: recent.items };
  const usedIn = fromOtherTool ? ` in ${getSurfaceLabel(recent.surface) ?? 'another tool'}` : '';

  return (
    <RowShell>
      <RowApplyButton
        unavailable={applyDisabled}
        tooltip={<ItemListTooltipContent heading="Replace the selection with:" items={recent.items} />}
        onClick={() => onApply(applyTarget, 'replace')}
      >
        <span className="slds-text-link slds-show" css={rowNameStyle}>
          {name}
        </span>
        <span className="slds-text-body_small slds-text-color_weak slds-show">{formatSelectionCount(recent.items.length, noun)}</span>
        <span className="slds-text-body_small slds-text-color_weak slds-show">
          Used {formatDistanceToNow(recent.updatedAt, { addSuffix: true })}
          {usedIn}
        </span>
      </RowApplyButton>
      <RowActions>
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
          onClick={() => selectionSetDb.deleteRecents(copyKeys).catch((ex) => handleError('remove', ex))}
        >
          <Icon type="utility" icon="close" className="slds-button__icon" omitContainer />
        </button>
      </RowActions>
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
  surface: SelectionSetSurface;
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
      const saved = state.recentKeys.length
        ? await selectionSetDb.saveRecentAsSet(state.recentKeys, input)
        : await selectionSetDb.saveSet(input);
      fireToast({
        type: 'success',
        message: `Saved "${saved.name}" (${formatSelectionCount(saved.items.length, noun)}).`,
      });
      onDone();
    } catch (ex) {
      setSaving(false);
      if (ex instanceof SelectionSetNameConflictError) {
        setOverwriteTarget(ex.existing);
        return;
      }
      handleError('save', ex);
    }
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || saving) {
      return;
    }
    await save();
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
        labelHelp={`Leave unchecked to offer this selection anywhere you pick ${noun.plural}. Check it to list it only in this tool.`}
        onChange={setOnlyThisTool}
      />
      <div className="slds-m-top_x-small">
        <button type="submit" className="slds-button slds-button_brand" disabled={!name.trim() || saving}>
          Save {formatSelectionCount(state.items.length, noun)}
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
