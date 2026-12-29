import type { RelatedOption, ScopeNode } from '@jetstream/data-migration-engine';
import { getRelatedOptions, getScopeNodeId } from '@jetstream/data-migration-engine';
import type { DescribeSObjectResult, ListItem, SalesforceOrgUi } from '@jetstream/types';
import { ComboboxWithItems, Grid, Icon, Input, RadioButton, RadioGroup, Textarea } from '@jetstream/ui';
import { SoqlFilterInput } from '@jetstream/ui-core';
import { useEffect, useMemo, useState } from 'react';
import { describeNodeCount, getOrderForNewLimit, isValidLimit, type RootVia } from './migration-scope-utils';
import { parseRecordIds } from './migration-ui-utils';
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
  describe: DescribeSObjectResult | undefined;
  /** Key prefix of the object, to tell pasted Ids of another object apart */
  keyPrefix?: string | null;
  /** Pasted Ids the source org has no matching record for. Undefined until it is known. */
  missingIds?: number;
  onChange: (via: RootVia) => void;
}

/** Which records of a starting object are read: a filter with a limit, or a list of Ids */
const RootRecords = ({ org, root, via, describe, keyPrefix, missingIds = 0, onChange }: RootRecordsProps) => {
  // Each way of choosing keeps what was entered while the other one is shown
  const [idsDraft, setIdsDraft] = useState({ orgId: org.uniqueId, text: via.ids?.join('\n') ?? '' });
  const [filterDraft, setFilterDraft] = useState<Pick<RootVia, 'where' | 'limit'>>({});
  const isByIds = !!via.ids;
  // Ids entered for another source org mean nothing in this one
  const idsText = idsDraft.orgId === org.uniqueId ? idsDraft.text : '';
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

  function showIds() {
    if (!isByIds) {
      setFilterDraft({ where: via.where, limit: via.limit });
      onChange({ ...via, ids: parseRecordIds(idsText).ids, where: undefined, limit: undefined });
    }
  }

  function showFilter() {
    if (isByIds) {
      // Text the browser could not read as a number is gone by now, 0 keeps it a limit that has to be fixed
      const limit = Number.isNaN(filterDraft.limit) ? 0 : filterDraft.limit;
      onChange({ ...via, ids: undefined, where: filterDraft.where, limit });
    }
  }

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
                setIdsDraft({ orgId: org.uniqueId, text: event.target.value });
                onChange({ ...via, ids: parseRecordIds(event.target.value).ids });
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
              onChange={(where) => onChange({ ...via, where: where || undefined })}
            />
          </div>
          <div className="slds-col slds-grow-none" style={{ width: '12rem' }}>
            <LimitInput
              id={`${root.id}-limit`}
              label="Record limit"
              labelHelp="Maximum number of records to read. Related records are not counted."
              value={via.limit}
              onChange={(limit) =>
                onChange({ ...via, limit, ...(via.limit === undefined ? { orderBy: getOrderForNewLimit(describe, via.orderBy) } : {}) })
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
  getTargetReason: (sobject: string) => string | null;
  onLoadDescribe: (sobject: string) => void;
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

  function addRelated(item: ListItem<string, RelatedOption> | null) {
    const option = item?.meta;
    if (!item || !option) {
      return;
    }
    const related: ScopeNode = { id: item.id, sobject: option.sobject, via: { kind: option.kind, field: option.field }, children: [] };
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
          describe={describe}
          keyPrefix={keyPrefix}
          missingIds={count !== undefined && count !== 'loading' && count.status === 'counted' ? count.missingIds : undefined}
          onChange={(nextVia) => onChange(node.id, (current) => ({ ...current, via: nextVia }))}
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
              onSelected={addRelated}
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
              onSelected={addRelated}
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
