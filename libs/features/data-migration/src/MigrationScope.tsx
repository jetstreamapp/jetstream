import type { MigrationRecipe, RelatedOption, ScopeNode } from '@jetstream/data-migration-engine';
import {
  countScopeNode,
  flattenScope,
  getRelatedOptions,
  getScopeNodeId,
  getUnsupportedReason,
  normalizeRecipe,
} from '@jetstream/data-migration-engine';
import { clearCacheForOrg, describeGlobal, describeSObject } from '@jetstream/shared/data';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { DescribeSObjectResult, ListItem, SalesforceOrgUi } from '@jetstream/types';
import { ComboboxWithItems, Grid, HelpText, Icon, NotSeeingRecentMetadataPopover, ScopedNotification, Spinner } from '@jetstream/ui';
import { OrgLabelBadge, OrgsCombobox, SoqlFilterInput } from '@jetstream/ui-core';
import { applicationCookieState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { JetstreamOrgClient } from './data/jetstream-org-client';
import { getStorageEstimate } from './data/migration-registry';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { REFRESH_METADATA_MESSAGES, formatBytes, getOrgLabel, getTargetOrgBlockReason } from './migration-ui-utils';
import { MigrationStepIndicator } from './MigrationStepIndicator';

const ROOT_ID = 'root';
/**
 * Records are compressed on the device and took about 300 bytes each in testing. Records with long text fields take
 * more, so the warning errs on the side of showing up.
 */
const ESTIMATED_STAGED_BYTES_PER_RECORD = 1024;

interface MigrationScopeProps {
  sourceOrg: SalesforceOrgUi;
  orgs: SalesforceOrgUi[];
  /** A saved recipe to start from */
  initialRecipe?: MigrationRecipe | null;
  initialTargetOrg?: SalesforceOrgUi | null;
  headerActions: HTMLElement | null;
  headerStatus: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  maxRecords: number;
  onCancel: () => void;
  onStart: (recipe: MigrationRecipe, targetOrg: SalesforceOrgUi) => Promise<void>;
}

type CountState = number | 'loading' | 'unknown';

/** A limit is a whole number of records; anything else typed (a decimal, zero, text) is not one the recipe accepts */
function toWholeLimit(value: string): number | undefined {
  const limit = Math.trunc(Number(value));
  return limit > 0 ? limit : undefined;
}

function updateNode(node: ScopeNode, nodeId: string, change: (node: ScopeNode) => ScopeNode): ScopeNode {
  if (node.id === nodeId) {
    return change(node);
  }
  return { ...node, children: node.children.map((child) => updateNode(child, nodeId, change)) };
}

function removeNode(node: ScopeNode, nodeId: string): ScopeNode {
  return { ...node, children: node.children.filter((child) => child.id !== nodeId).map((child) => removeNode(child, nodeId)) };
}

function describeVia(node: ScopeNode, parent: ScopeNode | null) {
  if (node.via.kind === 'child') {
    return `${node.sobject} records whose ${node.via.field} is one of the ${parent?.sobject} records`;
  }
  if (node.via.kind === 'parent') {
    return `${node.sobject} records that the ${parent?.sobject} records point at through ${node.via.field}`;
  }
  return node.sobject;
}

interface ScopeNodeEditorProps {
  org: SalesforceOrgUi;
  node: ScopeNode;
  parent: ScopeNode | null;
  depth: number;
  describes: Record<string, DescribeSObjectResult>;
  counts: Record<string, CountState>;
  onLoadDescribe: (sobject: string) => void;
  onChange: (nodeId: string, change: (node: ScopeNode) => ScopeNode) => void;
  onRemove: (nodeId: string) => void;
}

/** One object in the scope tree, with what can be added beneath it */
const ScopeNodeEditor = ({ org, node, parent, depth, describes, counts, onLoadDescribe, onChange, onRemove }: ScopeNodeEditorProps) => {
  const describe = describes[node.sobject];
  const { via } = node;

  useEffect(() => {
    if (!describe) {
      onLoadDescribe(node.sobject);
    }
  }, [describe, node.sobject, onLoadDescribe]);

  const { childItems, parentItems, unsupportedCount } = useMemo(() => {
    if (!describe) {
      return {
        childItems: [] as ListItem<string, RelatedOption>[],
        parentItems: [] as ListItem<string, RelatedOption>[],
        unsupportedCount: 0,
      };
    }
    const existing = new Set(node.children.map(({ id }) => id));
    const { parents, children } = getRelatedOptions(describe);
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
  }, [describe, node.children, node.id]);

  function addRelated(item: ListItem<string, RelatedOption> | null) {
    const option = item?.meta;
    if (!item || !option) {
      return;
    }
    onChange(node.id, (current) => ({
      ...current,
      children: [
        ...current.children,
        { id: item.id, sobject: option.sobject, via: { kind: option.kind, field: option.field }, children: [] },
      ],
    }));
  }

  const count = counts[node.id];
  return (
    <div
      className="slds-box slds-box_x-small slds-m-top_x-small"
      style={{ marginLeft: depth ? '1.5rem' : 0, borderLeft: depth ? '3px solid #1b96ff' : undefined }}
      data-testid={`migration-scope-node-${node.sobject}`}
    >
      <Grid align="spread" verticalAlign="center">
        <div>
          <strong>{describe?.label ?? node.sobject}</strong>
          <span className="slds-text-color_weak slds-m-left_x-small">{describeVia(node, parent)}</span>
        </div>
        <Grid verticalAlign="center">
          <span className="slds-badge slds-m-right_x-small" title="Number of records this adds">
            {count === 'loading' ? 'Counting…' : typeof count === 'number' ? `${count.toLocaleString()} records` : 'Counted when read'}
          </span>
          {depth > 0 && (
            <button
              className="slds-button slds-button_icon slds-button_icon-border"
              title={`Remove ${node.sobject}`}
              onClick={() => onRemove(node.id)}
            >
              <Icon type="utility" icon="delete" className="slds-button__icon" omitContainer />
              <span className="slds-assistive-text">Remove {node.sobject}</span>
            </button>
          )}
        </Grid>
      </Grid>

      {via.kind === 'child' && (
        <Grid gutters wrap className="slds-m-top_xx-small">
          <div className="slds-col slds-grow">
            <SoqlFilterInput
              id={`${node.id}-where`}
              label={`Filter ${node.sobject} records`}
              labelHelp={`An optional SOQL condition that limits which ${node.sobject} records are brought along, for example CreatedDate = THIS_YEAR. Leave empty to bring every ${node.sobject} record that belongs to the ${parent?.sobject ?? 'parent'} records.`}
              org={org}
              sobject={node.sobject}
              placeholder="CreatedDate = THIS_YEAR"
              value={via.where ?? ''}
              onChange={(where) => onChange(node.id, (current) => ({ ...current, via: { ...via, where: where || undefined } }))}
            />
          </div>
          <div className="slds-col slds-grow-none" style={{ width: '12rem' }}>
            <label className="slds-form-element__label" htmlFor={`${node.id}-limit`}>
              At most per parent
            </label>
            <HelpText
              id={`${node.id}-limit-label-help-text`}
              content={`The most ${node.sobject} records to bring along for each ${parent?.sobject ?? 'parent'} record. This is optional, leave empty to bring them all.`}
            />
            <input
              id={`${node.id}-limit`}
              aria-describedby={`${node.id}-limit-label-help-text`}
              type="number"
              min={1}
              step={1}
              className="slds-input"
              value={via.limitPerParent ?? ''}
              onChange={(event) =>
                onChange(node.id, (current) => ({
                  ...current,
                  via: { ...via, limitPerParent: toWholeLimit(event.target.value) },
                }))
              }
            />
          </div>
        </Grid>
      )}

      {!describe && <p className="slds-text-color_weak slds-m-top_xx-small">Loading related objects…</p>}
      {describe && (
        <Grid gutters wrap className="slds-m-top_xx-small">
          <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-2">
            <ComboboxWithItems
              comboboxProps={{
                label: `Child records of ${node.sobject}`,
                labelHelp: `Records on another object that have a lookup or master-detail field pointing at these ${node.sobject} records. For example, Contacts are child records of Account through Contact.AccountId. Only the child records that belong to the ${node.sobject} records being migrated are brought along.`,
                placeholder: node.children.length ? 'Add another child object' : 'Search for a child object to add',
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
                label: `Parent records of ${node.sobject}`,
                labelHelp: `Records that these ${node.sobject} records point at through one of their own lookup fields. For example, a Contact points at its Account through AccountId. Add one to copy those records too. Otherwise the lookup is matched to a record that already exists in the target org, which you review after the records are read.`,
                placeholder: node.children.length ? 'Add another lookup' : 'Search for a lookup to add',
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
      {describe && (
        <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">
          Each object you add appears below with its own filter and its own related records.
        </p>
      )}
      {unsupportedCount > 0 && (
        <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">
          {unsupportedCount} related objects are not offered because Salesforce does not allow their records to be created (history,
          sharing, feeds, users).
        </p>
      )}

      {node.children.map((child) => (
        <ScopeNodeEditor
          key={child.id}
          org={org}
          node={child}
          parent={node}
          depth={depth + 1}
          describes={describes}
          counts={counts}
          onLoadDescribe={onLoadDescribe}
          onChange={onChange}
          onRemove={onRemove}
        />
      ))}
    </div>
  );
};

/**
 * Stage 1: what to move. The user picks the target org, the starting records and the related records to bring
 * along. Nothing is read from the org here beyond counts; reading starts when they continue.
 */
export const MigrationScope = ({
  sourceOrg,
  orgs,
  initialRecipe,
  initialTargetOrg,
  headerActions,
  headerStatus,
  canWrite,
  writeDeniedReason,
  maxRecords,
  onCancel,
  onStart,
}: MigrationScopeProps) => {
  const { defaultApiVersion } = useAtomValue(applicationCookieState);
  const [targetOrg, setTargetOrg] = useState<SalesforceOrgUi | null>(initialTargetOrg ?? null);
  const [freeBytes, setFreeBytes] = useState<number | null>(null);
  const [name, setName] = useState(initialRecipe?.name ?? '');
  const [root, setRoot] = useState<ScopeNode | null>(initialRecipe?.roots[0] ?? null);
  const [objectItems, setObjectItems] = useState<ListItem[]>([]);
  const [describes, setDescribes] = useState<Record<string, DescribeSObjectResult>>({});
  const [counts, setCounts] = useState<Record<string, CountState>>({});
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [loadingObjects, setLoadingObjects] = useState(false);
  /** Bumped to read the list of objects from the org again */
  const [metadataVersion, setMetadataVersion] = useState(0);

  const targetOptions = useMemo(() => orgs.filter(({ uniqueId }) => uniqueId !== sourceOrg.uniqueId), [orgs, sourceOrg.uniqueId]);
  const blockReason = getTargetOrgBlockReason(sourceOrg, targetOrg);
  const sourceClient = useMemo(() => new JetstreamOrgClient(sourceOrg, defaultApiVersion), [sourceOrg, defaultApiVersion]);

  useEffect(() => {
    let cancelled = false;
    setLoadingObjects(true);
    describeGlobal(sourceOrg)
      .then(({ data }) => {
        if (!cancelled) {
          setObjectItems(
            data.sobjects
              .filter(({ queryable, createable, name: sobject }) => queryable && createable && !getUnsupportedReason(sobject))
              .map(({ name: sobject, label }) => ({ id: sobject, label: `${label} (${sobject})`, value: sobject })),
          );
        }
      })
      .catch((ex) => !cancelled && setError(getErrorMessage(ex)))
      .finally(() => !cancelled && setLoadingObjects(false));
    return () => {
      cancelled = true;
    };
  }, [sourceOrg, metadataVersion]);

  useEffect(() => {
    getStorageEstimate().then(({ usedBytes, quotaBytes }) => setFreeBytes(quotaBytes === null ? null : quotaBytes - (usedBytes ?? 0)));
  }, []);

  /** Each object is described once, however many nodes of the tree ask for it */
  const requestedDescribes = useRef(new Set<string>());
  /** Goes up whenever the counts are cleared or asked for again, so a count still on its way is ignored */
  const countRequest = useRef(0);
  const loadDescribe = useCallback(
    (sobject: string) => {
      if (requestedDescribes.current.has(sobject)) {
        return;
      }
      requestedDescribes.current.add(sobject);
      describeSObject(sourceOrg, sobject)
        .then(({ data }) => setDescribes((prior) => ({ ...prior, [sobject]: data })))
        .catch((ex) => setError(getErrorMessage(ex)));
    },
    [sourceOrg],
  );

  /** Drops the stored copy of both orgs' objects and fields, then reads again what this page is showing */
  async function reloadMetadata() {
    await Promise.all([sourceOrg, targetOrg].map((org) => org && clearCacheForOrg(org)));
    requestedDescribes.current = new Set();
    Object.keys(describes).forEach(loadDescribe);
    clearCounts();
    setMetadataVersion((version) => version + 1);
  }

  const rootVia = root?.via.kind === 'root' ? root.via : null;
  const total = Object.values(counts).reduce((sum: number, count) => sum + (typeof count === 'number' ? count : 0), 0);
  const hasUncounted = !!root && flattenScope([root]).some(({ node }) => typeof counts[node.id] !== 'number');
  const overLimit = total > maxRecords;
  const estimatedBytes = total * ESTIMATED_STAGED_BYTES_PER_RECORD;
  const lowOnSpace = freeBytes !== null && total > 0 && estimatedBytes > freeBytes;

  function clearCounts() {
    countRequest.current++;
    setCounts({});
  }

  function changeRoot(change: Partial<Extract<ScopeNode['via'], { kind: 'root' }>>) {
    clearCounts();
    setRoot((current) => (current && current.via.kind === 'root' ? { ...current, via: { ...current.via, ...change } } : current));
  }

  function changeNode(nodeId: string, change: (node: ScopeNode) => ScopeNode) {
    clearCounts();
    setRoot((current) => (current ? updateNode(current, nodeId, change) : current));
  }

  async function countRecords() {
    if (!root) {
      return;
    }
    setError(null);
    const request = ++countRequest.current;
    const isCurrent = () => countRequest.current === request;
    const nodes = flattenScope([root]);
    setCounts(Object.fromEntries(nodes.map(({ node }) => [node.id, 'loading' as const])));
    for (const { node, parent } of nodes) {
      if (!isCurrent()) {
        return;
      }
      try {
        const count = await countScopeNode(sourceClient, node, parent);
        if (isCurrent()) {
          setCounts((prior) => ({ ...prior, [node.id]: count ?? 'unknown' }));
        }
      } catch (ex) {
        if (isCurrent()) {
          setCounts((prior) => ({ ...prior, [node.id]: 'unknown' }));
          setError(`${node.sobject}: ${getErrorMessage(ex)}`);
        }
      }
    }
  }

  async function start() {
    if (!root || !targetOrg) {
      return;
    }
    setStarting(true);
    setError(null);
    try {
      // Normalised here so the recipe stored with the run is complete from the start
      const recipe = normalizeRecipe({
        ...initialRecipe,
        schemaVersion: 1,
        id: initialRecipe?.id ?? `recipe-${Date.now().toString(36)}`,
        name: name.trim() || `${root.sobject} to ${getOrgLabel(targetOrg)}`,
        roots: [root],
        objects: initialRecipe?.objects ?? {},
        references: initialRecipe?.references ?? {},
        options: { ...initialRecipe?.options, maxRecords },
      });
      await onStart(recipe, targetOrg);
    } catch (ex) {
      setError(getErrorMessage(ex));
      setStarting(false);
    }
  }

  const canStart = !!root && !!targetOrg && !blockReason && canWrite && !starting && !overLimit;

  return (
    <div className="slds-p-around_medium" data-testid="migration-scope">
      {(loadingObjects || starting) && <Spinner />}
      {error && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {error}
        </ScopedNotification>
      )}

      <Grid gutters wrap>
        <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
          <span className="slds-form-element__label">Source org (only ever read)</span>
          <div className="slds-form-element__static">
            <OrgLabelBadge className="" org={sourceOrg} />
          </div>
          <p className="slds-text-body_small slds-text-color_weak">Change the selected org in the header to use a different source.</p>
        </div>
        <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
          <OrgsCombobox
            orgs={targetOptions}
            selectedOrg={targetOrg}
            label="Target org"
            hideLabel={false}
            isRequired
            placeholder="Select a target org"
            helpText="Records are created or updated in this org."
            onSelected={setTargetOrg}
          />
          {!targetOptions.length && <p className="slds-text-color_weak slds-m-top_xx-small">Connect another org to use as a target.</p>}
          {blockReason && <p className="slds-text-color_error slds-m-top_xx-small">{blockReason}</p>}
        </div>
        <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
          <label className="slds-form-element__label" htmlFor="migration-name">
            Name
          </label>
          <input
            id="migration-name"
            className="slds-input"
            placeholder="e.g. Refresh UAT accounts"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
      </Grid>

      <h3 className="slds-text-heading_small slds-m-top_medium">Records to start from</h3>
      <Grid gutters wrap verticalAlign="end" className="slds-m-top_x-small">
        <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
          <ComboboxWithItems
            comboboxProps={{ label: 'Object', isRequired: true, placeholder: 'Select an object', itemLength: 7, usePortal: true }}
            items={objectItems}
            selectedItemId={root?.sobject ?? null}
            onSelected={(item) => {
              clearCounts();
              setRoot(item ? { id: ROOT_ID, sobject: item.id, via: { kind: 'root' }, children: [] } : null);
            }}
          />
        </div>
        <div className="slds-col slds-grow">
          <SoqlFilterInput
            id="migration-where"
            label="Filter"
            labelHelp="An optional SOQL condition that limits which records to start from, for example Industry = 'Technology'. Leave empty to start from every record of the object."
            org={sourceOrg}
            sobject={root?.sobject}
            placeholder="Industry = 'Technology' AND CreatedDate = THIS_YEAR"
            disabled={!root}
            value={rootVia?.where ?? ''}
            onChange={(where) => changeRoot({ where: where || undefined })}
          />
        </div>
        <div className="slds-col slds-grow-none" style={{ width: '10rem' }}>
          <label className="slds-form-element__label" htmlFor="migration-limit">
            At most
          </label>
          <HelpText
            id="migration-limit-label-help-text"
            content="The most records to start from. This is optional, leave empty to start from every record that matches the filter."
          />
          <input
            id="migration-limit"
            aria-describedby="migration-limit-label-help-text"
            type="number"
            min={1}
            step={1}
            className="slds-input"
            disabled={!root}
            value={rootVia?.limit ?? ''}
            onChange={(event) => changeRoot({ limit: toWholeLimit(event.target.value) })}
          />
        </div>
        <div className="slds-col slds-grow-none">
          <button className="slds-button slds-button_neutral" disabled={!root} onClick={countRecords}>
            Count records
          </button>
        </div>
      </Grid>

      {root && (
        <>
          <h3 className="slds-text-heading_small slds-m-top_medium">Related records to bring along</h3>
          <p className="slds-text-color_weak">
            Lookups to records you do not add here are matched to existing records in the target org on a later step.
          </p>
          <ScopeNodeEditor
            org={sourceOrg}
            node={root}
            parent={null}
            depth={0}
            describes={describes}
            counts={counts}
            onLoadDescribe={loadDescribe}
            onChange={changeNode}
            onRemove={(nodeId) => {
              clearCounts();
              setRoot((current) => (current ? removeNode(current, nodeId) : current));
            }}
          />
          {Object.keys(counts).length > 0 && (
            <p className="slds-m-top_small">
              <strong>
                {hasUncounted ? 'At least ' : ''}
                {total.toLocaleString()} records
              </strong>{' '}
              will be read from {getOrgLabel(sourceOrg)}.{hasUncounted && ' Objects further down the tree are counted as they are read.'}
            </p>
          )}
          {lowOnSpace && (
            <ScopedNotification theme="warning" className="slds-m-top_x-small">
              These records need about {formatBytes(estimatedBytes)} on this device while you work on the migration, and the browser has{' '}
              {formatBytes(freeBytes)} left for Jetstream. Free up disk space, delete migrations you no longer need, or narrow the filter.
              If the space runs out while reading, reading stops and can be continued once there is room.
            </ScopedNotification>
          )}
          {overLimit && (
            <ScopedNotification theme="warning" className="slds-m-top_x-small">
              Your plan migrates up to {maxRecords.toLocaleString()} records at a time. Narrow the filter, or upgrade to migrate more.
            </ScopedNotification>
          )}
        </>
      )}

      <MigrationStepIndicator
        container={headerStatus}
        step="scope"
        leading={
          <NotSeeingRecentMetadataPopover
            header="Missing objects or fields?"
            label="Not seeing recent objects or fields?"
            refreshButtonLabel="Reload objects and fields"
            org={sourceOrg}
            loading={loadingObjects}
            disabled={starting}
            messages={REFRESH_METADATA_MESSAGES}
            onReload={reloadMetadata}
          />
        }
      />
      <HeaderActionsPortal container={headerActions}>
        <button className="slds-button slds-button_neutral" onClick={onCancel}>
          <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
          All migrations
        </button>
        <button
          className="slds-button slds-button_brand"
          disabled={!canStart}
          title={canWrite ? undefined : writeDeniedReason}
          onClick={start}
        >
          Read records
          <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" omitContainer />
        </button>
      </HeaderActionsPortal>
    </div>
  );
};
