import type { ObjectSettings, ParentNote, RelatedOption, ScopeNode, ScopeSuggestion } from '@jetstream/data-migration-engine';
import { getRelatedOptions, getScopeNodeId } from '@jetstream/data-migration-engine';
import type { DescribeSObjectResult, ListItem, SalesforceOrgUi } from '@jetstream/types';
import { Checkbox, ComboboxWithItems, Grid, Icon, Input, RadioButton, RadioGroup, Textarea } from '@jetstream/ui';
import { SoqlFilterInput } from '@jetstream/ui-core';
import { useEffect, useMemo, useState } from 'react';
import { EMPTY_ROOT_DRAFT, getIdsText, hasAllRecordsChoice, type RootDraft } from './migration-root-drafts';
import { describeNodeCount, getOrderForNewLimit, isValidLimit, type RootVia } from './migration-scope-utils';
import { parseRecordIds } from './migration-ui-utils';
import { MigrationScopeSuggestions, type SuggestionDetails } from './MigrationScopeSuggestions';
import { MigrationSortOrder } from './MigrationSortOrder';
import type { CountState } from './useScopeChecks';

interface LimitInputProps {
  id: string;
  label: string;
  labelHelp: string;
  value: number | undefined;
  onChange: (limit: number | undefined) => void;
}

const LimitInput = ({ id, label, labelHelp, value, onChange }: LimitInputProps) => {
  return (
    <Input
      id={id}
      label={label}
      labelHelp={labelHelp}
      hasError={!isValidLimit(value)}
      hideErrorIcon
      errorMessageId={`${id}-error`}
      errorMessage="Enter a whole number above 0"
    >
      <input
        id={id}
        type="number"
        min={1}
        step={1}
        className="slds-input"
        placeholder="No limit"
        value={value === undefined || Number.isNaN(value) ? '' : value}
        onChange={({ target }) =>
          // The browser reports text it cannot read as empty, which is not the same as no limit
          onChange(target.validity.badInput ? Number.NaN : target.value === '' ? undefined : Number(target.value))
        }
      />
    </Input>
  );
};

interface RootRecordsProps {
  org: SalesforceOrgUi;
  root: ScopeNode;
  via: RootVia;
  draft: RootDraft;
  /** Records of the current selection. Undefined until they are counted. */
  recordCount?: number;
  describe: DescribeSObjectResult | undefined;
  /** Key prefix of the object, to tell pasted Ids of another object apart */
  keyPrefix?: string | null;
  /** Pasted Ids the source org has no matching record for. Undefined until it is known. */
  missingIds?: number;
  onChange: (via: RootVia) => void;
  onDraftChange: (change: Partial<RootDraft>) => void;
}

/** Which records of a starting object are read: a filter with a limit, or a list of Ids */
const RootRecords = ({
  org,
  root,
  via,
  draft,
  recordCount,
  describe,
  keyPrefix,
  missingIds = 0,
  onChange,
  onDraftChange,
}: RootRecordsProps) => {
  const isByIds = !!via.ids;
  // Ids entered for another source org mean nothing in this one
  const idsText = getIdsText(draft, org.uniqueId);
  const { invalid } = parseRecordIds(idsText);
  const otherObject = (via.ids ?? []).filter((id) => keyPrefix && !id.startsWith(keyPrefix));
  const idProblem = otherObject.length
    ? `${otherObject.length.toLocaleString()} Ids are not ${root.sobject} records, such as ${otherObject[0]}.`
    : invalid.length
      ? `${invalid.length.toLocaleString()} lines without a record Id are ignored, such as "${invalid[0].slice(0, 60)}".`
      : null;
  // Ids of another object are not found either, and are already mentioned
  const notFound = missingIds - otherObject.length;
  const notFoundProblem =
    notFound > 0 ? `${notFound.toLocaleString()} ${notFound === 1 ? 'Id was' : 'Ids were'} not found or cannot be copied.` : null;

  // Each way of choosing keeps what was entered while the other one is shown
  function showIds() {
    if (!isByIds) {
      onDraftChange({ filter: { where: via.where, limit: via.limit }, isAllConfirmed: false });
      onChange({ ...via, ids: parseRecordIds(idsText).ids, where: undefined, limit: undefined });
    }
  }

  function showFilter() {
    if (isByIds) {
      // Text the browser could not read as a number is gone by now, 0 keeps it a limit that has to be fixed
      const limit = Number.isNaN(draft.filter?.limit) ? 0 : draft.filter?.limit;
      onChange({ ...via, ids: undefined, where: draft.filter?.where, limit });
    }
  }

  function changeFilter(change: Pick<RootVia, 'where'> | Pick<RootVia, 'limit' | 'orderBy'>) {
    // All records were chosen for the filter and limit as they were
    onDraftChange({ isAllConfirmed: false });
    onChange({ ...via, ...change });
  }

  const allRecords = `All ${recordCount === undefined || via.limit !== undefined ? '' : `${recordCount.toLocaleString()} `}${root.sobject} records`;

  return (
    <Grid gutters wrap verticalAlign="start" className="slds-m-top_x-small">
      <div className="slds-col slds-grow-none">
        <RadioGroup label="Select records by" isButtonGroup>
          <RadioButton
            id={`${root.id}-by-filter`}
            name={`${root.id}-records-by`}
            label="Filter"
            value="filter"
            checked={!isByIds}
            onChange={showFilter}
          />
          <RadioButton
            id={`${root.id}-by-ids`}
            name={`${root.id}-records-by`}
            label="Record Ids"
            value="ids"
            checked={isByIds}
            onChange={showIds}
          />
        </RadioGroup>
      </div>
      {isByIds ? (
        <div className="slds-col slds-grow">
          <Textarea
            id={`${root.id}-ids`}
            label={`Record Ids (${(via.ids ?? []).length.toLocaleString()})`}
            isRequired
            labelHelp="Paste record Ids or record links, separated by lines, commas or spaces."
            helpText={[idProblem, notFoundProblem].filter(Boolean).join(' ') || null}
          >
            <textarea
              id={`${root.id}-ids`}
              className="slds-textarea"
              rows={4}
              value={idsText}
              onChange={(event) => {
                const { ids } = parseRecordIds(event.target.value);
                onDraftChange({
                  idTexts: { ...draft.idTexts, [org.uniqueId]: event.target.value },
                  ...(ids.length ? { hadIds: true } : {}),
                });
                onChange({ ...via, ids });
              }}
            />
          </Textarea>
        </div>
      ) : (
        <>
          <div className="slds-col slds-grow">
            <SoqlFilterInput
              id={`${root.id}-where`}
              label="Filter"
              labelHelp="SOQL condition. Leave empty to include all records."
              org={org}
              sobject={root.sobject}
              placeholder="All records"
              value={via.where ?? ''}
              onChange={(where) => changeFilter({ where: where || undefined })}
            />
            {hasAllRecordsChoice(root, draft) && (
              <Checkbox
                id={`${root.id}-all`}
                label={via.limit === undefined ? allRecords : `${allRecords}, up to the record limit`}
                checked={!!draft.isAllConfirmed}
                onChange={(isAllConfirmed) => onDraftChange({ isAllConfirmed })}
              />
            )}
          </div>
          <div className="slds-col slds-grow-none" style={{ width: '12rem' }}>
            <LimitInput
              id={`${root.id}-limit`}
              label="Record limit"
              labelHelp="Maximum number of records to read. Related records are not counted."
              value={via.limit}
              onChange={(limit) =>
                changeFilter({ limit, ...(via.limit === undefined ? { orderBy: getOrderForNewLimit(describe, via.orderBy) } : {}) })
              }
            />
          </div>
          {via.limit !== undefined && (
            <div className="slds-col slds-grow-none">
              <MigrationSortOrder describe={describe} orderBy={via.orderBy} onChange={(orderBy) => onChange({ ...via, orderBy })} />
            </div>
          )}
        </>
      )}
    </Grid>
  );
};

/** What every card of the tree needs, passed down unchanged */
export interface ScopeTreeProps {
  org: SalesforceOrgUi;
  describes: Record<string, DescribeSObjectResult>;
  /** Objects that could not be described, with the reason */
  describeErrors: Record<string, string>;
  counts: Record<string, CountState>;
  /** What is worth adding to each node, by node id */
  suggestions: Record<string, ScopeSuggestion[]>;
  targetLabel: string;
  getObjectLabel: (sobject: string) => string;
  /** Required parents that cannot be suggested, by node id */
  parentNotes: Record<string, ParentNote[]>;
  getSuggestionDetails: (nodeId: string, suggestion: ScopeSuggestion) => SuggestionDetails;
  onSelectSuggestion: (nodeId: string, suggestion: ScopeSuggestion) => void;
  onCountAgain: (nodeId: string, suggestion: ScopeSuggestion) => void;
  onParentActionChange: (sobject: string, action: ObjectSettings['writeMode']) => void;
  getTargetReason: (sobject: string) => string | null;
  onLoadDescribe: (sobject: string) => void;
  /** What was entered for the starting objects, by node id */
  rootDrafts: Record<string, RootDraft>;
  onRootDraftChange: (rootId: string, change: Partial<RootDraft>) => void;
  onChange: (nodeId: string, change: (node: ScopeNode) => ScopeNode) => void;
  onRemove: (nodeId: string) => void;
}

interface MigrationScopeNodeProps {
  tree: ScopeTreeProps;
  node: ScopeNode;
  parent: ScopeNode | null;
  /** Only used by the starting object of a card */
  objectItems?: ListItem[];
  keyPrefix?: string | null;
  onObjectChange?: (sobject: string) => void;
}

/** One object of the selection with its records, and the related objects that come with it nested beneath */
export const MigrationScopeNode = ({ tree, node, parent, objectItems = [], keyPrefix, onObjectChange }: MigrationScopeNodeProps) => {
  const { org, describes, describeErrors, counts, getTargetReason, onLoadDescribe, onChange, onRemove } = tree;
  const { via } = node;
  const isRoot = via.kind === 'root';
  const describe = describes[node.sobject];
  const describeError = describeErrors[node.sobject];
  const label = describe?.label ?? node.sobject;
  const count = counts[node.id];
  // Related objects of related objects are the exception, so those pickers wait behind a button
  const [showRelated, setShowRelated] = useState(isRoot);

  useEffect(() => {
    if (!describe) {
      onLoadDescribe(node.sobject);
    }
  }, [describe, node.sobject, onLoadDescribe]);

  const { childItems, parentItems, unsupportedCount } = useMemo(() => {
    if (!describe) {
      return { childItems: [], parentItems: [], unsupportedCount: 0 };
    }
    const existing = new Set(node.children.map(({ id }) => id));
    const { parents, children } = getRelatedOptions(describe, getTargetReason);
    const toItems = (options: RelatedOption[]) =>
      options
        .filter((option) => !option.unsupportedReason && !existing.has(getScopeNodeId(node.id, option.kind, option.sobject, option.field)))
        .map((option): ListItem<string, RelatedOption> => ({
          id: getScopeNodeId(node.id, option.kind, option.sobject, option.field),
          label: option.label,
          value: option.sobject,
          meta: option,
        }));
    return {
      childItems: toItems(children),
      parentItems: toItems(parents),
      unsupportedCount: children.filter(({ unsupportedReason }) => unsupportedReason).length,
    };
  }, [describe, node.children, node.id, getTargetReason]);

  function addRelated(option: RelatedOption | undefined) {
    if (!option) {
      return;
    }
    const id = getScopeNodeId(node.id, option.kind, option.sobject, option.field);
    const related: ScopeNode = { id, sobject: option.sobject, via: { kind: option.kind, field: option.field }, children: [] };
    onChange(node.id, (current) => ({ ...current, children: [...current.children, related] }));
  }

  return (
    <div
      className={isRoot ? 'slds-box slds-box_small slds-m-top_x-small' : 'slds-p-left_small slds-p-vertical_xx-small slds-m-top_small'}
      style={isRoot ? undefined : { marginLeft: '0.5rem', borderLeft: '3px solid #1b96ff' }}
      data-testid={`migration-scope-node-${node.sobject}`}
    >
      <Grid align="spread" verticalAlign={isRoot ? 'end' : 'center'} wrap>
        {isRoot ? (
          <div className="slds-size_1-of-1 slds-large-size_1-of-3">
            <ComboboxWithItems
              comboboxProps={{ label: 'Object', isRequired: true, placeholder: 'Select an object', itemLength: 7, usePortal: true }}
              items={objectItems}
              selectedItemId={node.sobject}
              onSelected={(item) => item && onObjectChange?.(item.id)}
            />
          </div>
        ) : (
          <div>
            <strong title={node.sobject}>{label}</strong>
            <span className="slds-text-color_weak slds-m-left_x-small">
              {via.kind === 'child' ? 'Child' : 'Parent'} of {(parent && describes[parent.sobject]?.label) ?? parent?.sobject} ({via.field})
            </span>
          </div>
        )}
        <Grid verticalAlign="center">
          {count !== undefined && (
            <span className="slds-badge slds-m-right_x-small">{count === 'loading' ? 'Counting…' : describeNodeCount(count)}</span>
          )}
          <button
            className="slds-button slds-button_icon slds-button_icon-border"
            title={`Remove ${label}`}
            onClick={() => onRemove(node.id)}
          >
            <Icon type="utility" icon="delete" className="slds-button__icon" omitContainer />
            <span className="slds-assistive-text">Remove {label}</span>
          </button>
        </Grid>
      </Grid>

      {via.kind === 'root' && (
        <RootRecords
          org={org}
          root={node}
          via={via}
          draft={tree.rootDrafts[node.id] ?? EMPTY_ROOT_DRAFT}
          recordCount={count !== undefined && count !== 'loading' && count.status === 'counted' ? count.count : undefined}
          describe={describe}
          keyPrefix={keyPrefix}
          missingIds={count !== undefined && count !== 'loading' && count.status === 'counted' ? count.missingIds : undefined}
          onChange={(nextVia) => onChange(node.id, (current) => ({ ...current, via: nextVia }))}
          onDraftChange={(change) => tree.onRootDraftChange(node.id, change)}
        />
      )}
      {via.kind === 'child' && (
        <Grid gutters wrap className="slds-m-top_xx-small">
          <div className="slds-col slds-grow">
            <SoqlFilterInput
              id={`${node.id}-where`}
              label={`Filter ${label}`}
              labelHelp="SOQL condition. Leave empty to include all child records."
              org={org}
              sobject={node.sobject}
              placeholder="All child records"
              value={via.where ?? ''}
              onChange={(where) => onChange(node.id, (current) => ({ ...current, via: { ...via, where: where || undefined } }))}
            />
          </div>
          <div className="slds-col slds-grow-none" style={{ width: '12rem' }}>
            <LimitInput
              id={`${node.id}-limit`}
              label="Limit per parent"
              labelHelp="Maximum number of child records for each parent record."
              value={via.limitPerParent}
              onChange={(limitPerParent) =>
                onChange(node.id, (current) => ({
                  ...current,
                  via: {
                    ...via,
                    limitPerParent,
                    ...(via.limitPerParent === undefined ? { orderBy: getOrderForNewLimit(describe, via.orderBy) } : {}),
                  },
                }))
              }
            />
          </div>
          {via.limitPerParent !== undefined && (
            <div className="slds-col slds-grow-none">
              <MigrationSortOrder
                describe={describe}
                orderBy={via.orderBy}
                onChange={(orderBy) => onChange(node.id, (current) => ({ ...current, via: { ...via, orderBy } }))}
              />
            </div>
          )}
        </Grid>
      )}

      <MigrationScopeSuggestions
        label={label}
        suggestions={tree.suggestions[node.id] ?? []}
        targetLabel={tree.targetLabel}
        getObjectLabel={tree.getObjectLabel}
        notes={tree.parentNotes[node.id] ?? []}
        getDetails={(suggestion) => tree.getSuggestionDetails(node.id, suggestion)}
        onCountAgain={(suggestion) => tree.onCountAgain(node.id, suggestion)}
        onActionChange={tree.onParentActionChange}
        onChange={(suggestion, isSelected) => (isSelected ? tree.onSelectSuggestion(node.id, suggestion) : onRemove(suggestion.id))}
      />

      {node.children.map((child) => (
        <MigrationScopeNode key={child.id} tree={tree} node={child} parent={node} />
      ))}

      {!showRelated && (
        <button className="slds-button slds-m-top_xx-small" onClick={() => setShowRelated(true)}>
          <Icon type="utility" icon="add" className="slds-button__icon slds-button__icon_left" omitContainer />
          Add objects related to {label}
        </button>
      )}
      {showRelated && !describe && !describeError && <p className="slds-text-color_weak slds-m-top_x-small">Loading related objects…</p>}
      {!describe && describeError && (
        <p className="slds-text-color_error slds-m-top_x-small">
          {label} fields could not be loaded: {describeError}{' '}
          <button className="slds-button" onClick={() => onLoadDescribe(node.sobject)}>
            Try again
          </button>
        </p>
      )}
      {showRelated && describe && (
        <Grid gutters wrap className="slds-m-top_x-small">
          <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-2">
            <ComboboxWithItems
              comboboxProps={{
                label: `Add child object of ${label}`,
                labelHelp: `Objects with a lookup to ${label}. Only children of the selected records are included.`,
                placeholder: 'Search child objects',
                itemLength: 7,
                usePortal: true,
              }}
              items={childItems}
              selectedItemId={null}
              onSelected={(item) => addRelated(item?.meta)}
            />
          </div>
          <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-2">
            <ComboboxWithItems
              comboboxProps={{
                label: `Add parent object of ${label}`,
                labelHelp: `Objects that ${label} looks up to. Parents that are not added are matched to existing records in the target org.`,
                placeholder: 'Search parent objects',
                itemLength: 7,
                usePortal: true,
              }}
              items={parentItems}
              selectedItemId={null}
              onSelected={(item) => addRelated(item?.meta)}
            />
          </div>
        </Grid>
      )}
      {isRoot && unsupportedCount > 0 && (
        <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">
          {unsupportedCount.toLocaleString()} child objects are not listed because they are not supported or not available in the target
          org.
        </p>
      )}
    </div>
  );
};
