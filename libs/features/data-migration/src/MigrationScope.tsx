import type { MigrationRecipe, ScopeNode } from '@jetstream/data-migration-engine';
import { getScopeObjects, normalizeRecipe } from '@jetstream/data-migration-engine';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { ListItem, SalesforceOrgUi } from '@jetstream/types';
import {
  Checkbox,
  ComboboxWithItems,
  ConfirmationModalPromise,
  Grid,
  Icon,
  NotSeeingRecentMetadataPopover,
  Pill,
  ScopedNotification,
  Spinner,
} from '@jetstream/ui';
import { ConfirmPageChange, OrgsCombobox } from '@jetstream/ui-core';
import { applicationCookieState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { JetstreamOrgClient } from './data/jetstream-org-client';
import { countIdMap, getStorageEstimate } from './data/migration-registry';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import {
  addHistoryDefaults,
  clearRecordIds,
  getDefaultName,
  getHistoryExceptions,
  getNewRootId,
  getScopeProblem,
  hasHistoryDefault,
  hasRecordIds,
  removeHistoryDefaults,
  removeNode,
  updateNode,
} from './migration-scope-utils';
import {
  REFRESH_METADATA_MESSAGES,
  describeObjectRules,
  formatBytes,
  getOrgLabel,
  getTargetOrgBlockReason,
  removeFixedTargets,
} from './migration-ui-utils';
import { MigrationScopeCheck } from './MigrationScopeCheck';
import { MigrationScopeNode, type ScopeTreeProps } from './MigrationScopeNode';
import { MigrationStepIndicator } from './MigrationStepIndicator';
import { useScopeCounts, useTargetCheck } from './useScopeChecks';
import { useScopeMetadata } from './useScopeMetadata';

/**
 * Records are compressed on the device and took about 300 bytes each in testing. Records with long text fields take
 * more, so the warning errs on the side of showing up.
 */
const ESTIMATED_STAGED_BYTES_PER_RECORD = 1024;

interface MigrationScopeProps {
  orgs: SalesforceOrgUi[];
  initialSourceOrg: SalesforceOrgUi | null;
  initialTargetOrg: SalesforceOrgUi | null;
  /** A saved recipe or an earlier migration to start from */
  initialRecipe: MigrationRecipe | null;
  /** The selection of a migration that has not written anything is changed, rather than a new migration made */
  isEditing: boolean;
  headerActions: HTMLElement | null;
  headerStatus: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  maxRecords: number;
  /** The limit of a paid plan, when the user can upgrade to it */
  upgradeMaxRecords: number | null;
  onCancel: () => void;
  onStart: (recipe: MigrationRecipe, sourceOrg: SalesforceOrgUi, targetOrg: SalesforceOrgUi) => Promise<void>;
}

/**
 * Step 1: the orgs, the records to start from and the related records that come with them. Records are counted and
 * both orgs are checked while the user chooses. The records are read when they continue.
 */
export const MigrationScope = ({
  orgs,
  initialSourceOrg,
  initialTargetOrg,
  initialRecipe,
  isEditing,
  headerActions,
  headerStatus,
  canWrite,
  writeDeniedReason,
  maxRecords,
  upgradeMaxRecords,
  onCancel,
  onStart,
}: MigrationScopeProps) => {
  const { defaultApiVersion } = useAtomValue(applicationCookieState);
  const [sourceOrg, setSourceOrg] = useState(initialSourceOrg);
  const [targetOrg, setTargetOrg] = useState(initialTargetOrg);
  const [name, setName] = useState(() => {
    // A name nobody typed keeps following the selection
    const isDefaultName =
      !!initialRecipe && !!initialTargetOrg && initialRecipe.name === getDefaultName(initialRecipe.roots, getOrgLabel(initialTargetOrg));
    return isDefaultName ? '' : (initialRecipe?.name ?? '');
  });
  const [roots, setRoots] = useState<ScopeNode[]>(initialRecipe?.roots ?? []);
  /** The picker for another starting object is open, and becomes a card once its object is chosen */
  const [addingRoot, setAddingRoot] = useState(false);
  const [objects, setObjects] = useState<MigrationRecipe['objects']>(initialRecipe?.objects ?? {});
  const [references, setReferences] = useState<MigrationRecipe['references']>(initialRecipe?.references ?? {});
  const [maskContactDetails, setMaskContactDetails] = useState(initialRecipe?.options.maskContactDetails ?? false);
  const [preserveAuditFields, setPreserveAuditFields] = useState(initialRecipe?.options.preserveAuditFields ?? false);
  /** Records migrated before between the two orgs. Null until it is known. */
  const [historyCount, setHistoryCount] = useState<number | null>(null);
  /** Null until the user decides */
  const [useHistoryChoice, setUseHistoryChoice] = useState<boolean | null>(null);
  const [freeBytes, setFreeBytes] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const targetOptions = useMemo(() => orgs.filter(({ uniqueId }) => uniqueId !== sourceOrg?.uniqueId), [orgs, sourceOrg?.uniqueId]);
  const blockReason = getTargetOrgBlockReason(sourceOrg, targetOrg);
  const usableTargetOrg = blockReason ? null : targetOrg;
  const {
    version,
    source,
    target,
    describes,
    describeErrors,
    objectItems,
    getTargetReason,
    loadDescribe,
    resetDescribes,
    reloadMetadata,
    retry,
  } = useScopeMetadata(sourceOrg, usableTargetOrg);

  // A new client when the metadata is read again, because a client keeps what it described
  const sourceClient = useMemo(
    () => (sourceOrg ? new JetstreamOrgClient(sourceOrg, defaultApiVersion) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sourceOrg, defaultApiVersion, version],
  );
  const targetClient = useMemo(
    () => (usableTargetOrg ? new JetstreamOrgClient(usableTargetOrg, defaultApiVersion) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [usableTargetOrg, defaultApiVersion, version],
  );

  useEffect(() => {
    let cancelled = false;
    setHistoryCount(null);
    if (sourceOrg && usableTargetOrg) {
      countIdMap(sourceOrg.organizationId, usableTargetOrg.organizationId)
        .then((count) => !cancelled && setHistoryCount(count))
        .catch(() => !cancelled && setHistoryCount(0));
    }
    return () => {
      cancelled = true;
    };
  }, [sourceOrg, usableTargetOrg]);

  useEffect(() => {
    getStorageEstimate().then(({ usedBytes, quotaBytes }) => setFreeBytes(quotaBytes === null ? null : quotaBytes - (usedBytes ?? 0)));
  }, []);

  const scopeProblem = getScopeProblem(roots);
  const isSameTarget = !!targetOrg && targetOrg.uniqueId === initialTargetOrg?.uniqueId;
  // Between the same orgs, an edited migration without the setting had it turned off
  const useHistory = useHistoryChoice ?? (!(isEditing && isSameTarget && initialRecipe) || hasHistoryDefault(initialRecipe));

  /** The recipe as it would be started. Null while something that is needed is missing. */
  const recipe = useMemo((): MigrationRecipe | null => {
    if (scopeProblem || !sourceOrg || !targetOrg) {
      return null;
    }
    const base = normalizeRecipe({
      ...initialRecipe,
      schemaVersion: 1,
      id: initialRecipe?.id ?? `recipe-${sourceOrg.organizationId}`,
      name: name.trim() || getDefaultName(roots, getOrgLabel(targetOrg)),
      roots,
      objects,
      references,
      options: { ...initialRecipe?.options, maskContactDetails, preserveAuditFields, maxRecords },
    });
    // Records chosen by hand belong to the org they were chosen in
    const result = isSameTarget ? base : removeFixedTargets(base);
    if (!useHistory) {
      return removeHistoryDefaults(result);
    }
    return historyCount ? addHistoryDefaults(result) : result;
  }, [
    scopeProblem,
    sourceOrg,
    targetOrg,
    initialRecipe,
    isSameTarget,
    name,
    roots,
    objects,
    references,
    maskContactDetails,
    preserveAuditFields,
    maxRecords,
    historyCount,
    useHistory,
  ]);
  const historyExceptions = recipe && historyCount ? getHistoryExceptions(recipe, useHistory) : [];

  const { counts, error: countError } = useScopeCounts(sourceClient, scopeProblem ? null : roots, sourceOrg?.uniqueId ?? '');
  const targetCheck = useTargetCheck(
    recipe,
    sourceClient,
    targetClient,
    JSON.stringify([sourceOrg?.uniqueId, targetOrg?.uniqueId, version]),
  );
  const checkErrors = targetCheck?.status === 'done' ? targetCheck.problems.filter(({ severity }) => severity === 'error') : [];

  const knownCounts = Object.values(counts).filter((count): count is number => typeof count === 'number');
  const total = knownCounts.reduce((sum, count) => sum + count, 0);
  const isCounting = Object.values(counts).includes('loading');
  const hasUncounted = Object.values(counts).includes('unknown');
  // Two parts of the tree can hold the same record, so only one part on its own says for certain that it is too much
  const isOverLimit = knownCounts.some((count) => count > maxRecords);
  const mayBeOverLimit = !isOverLimit && total > maxRecords;
  const estimatedBytes = total * ESTIMATED_STAGED_BYTES_PER_RECORD;
  const lowOnSpace = freeBytes !== null && total > 0 && estimatedBytes > freeBytes;

  const scopeObjects = recipe ? getScopeObjects(recipe) : [];
  const broughtAlong = Object.keys(references).filter((sobject) => references[sobject].mode === 'bringAlong');
  const rules = Object.entries(objects).flatMap(([sobject, settings]) =>
    describeObjectRules(settings).map(({ key, label, remove }) => ({ key: `${sobject}-${key}`, sobject, label, remove })),
  );

  const draftKey = JSON.stringify([
    sourceOrg?.uniqueId,
    targetOrg?.uniqueId,
    name,
    roots,
    objects,
    references,
    maskContactDetails,
    preserveAuditFields,
    useHistoryChoice,
  ]);
  const [initialDraftKey] = useState(draftKey);
  const hasUnsavedSelection = roots.length > 0 && draftKey !== initialDraftKey;

  function getObjectLabel(sobject: string) {
    return source.objects?.get(sobject)?.label ?? sobject;
  }

  /** The chosen object stays listed, so its name is shown even when one of the orgs does not have it */
  function getRootItems({ sobject }: ScopeNode): ListItem[] {
    if (objectItems.some(({ id }) => id === sobject)) {
      return objectItems;
    }
    return [{ id: sobject, label: `${getObjectLabel(sobject)} (${sobject})`, value: sobject }, ...objectItems];
  }

  async function changeSource(org: SalesforceOrgUi) {
    if (org.uniqueId === sourceOrg?.uniqueId) {
      return;
    }
    const confirmed =
      !roots.length ||
      (await ConfirmationModalPromise({
        header: 'Change source org?',
        content: `The selected objects and filters are kept and checked against ${getOrgLabel(org)}.${
          hasRecordIds(roots) ? ' Record Ids are cleared.' : ''
        }`,
        confirm: 'Change source org',
      }));
    if (!confirmed) {
      return;
    }
    resetDescribes();
    setSourceOrg(org);
    setRoots(clearRecordIds);
    if (targetOrg?.uniqueId === org.uniqueId) {
      setTargetOrg(null);
    }
  }

  function addRoot(sobject: string) {
    setAddingRoot(false);
    setRoots((current) => [...current, { id: getNewRootId(current), sobject, via: { kind: 'root' }, children: [] }]);
  }

  async function changeRootObject(root: ScopeNode, sobject: string) {
    if (root.sobject === sobject) {
      return;
    }
    const confirmed =
      !root.children.length ||
      (await ConfirmationModalPromise({
        header: `Change object to ${getObjectLabel(sobject)}?`,
        content: `The related objects of ${getObjectLabel(root.sobject)} and their filters are removed.`,
        confirm: 'Change object',
      }));
    if (confirmed) {
      // A new id, so nothing typed for the previous object is carried over to this one
      setRoots((current) =>
        current.map((currentRoot) =>
          currentRoot.id === root.id ? { id: getNewRootId(current), sobject, via: { kind: 'root' }, children: [] } : currentRoot,
        ),
      );
    }
  }

  async function removeScopeNode(nodeId: string) {
    const root = roots.find(({ id }) => id === nodeId);
    const confirmed =
      !root?.children.length ||
      (await ConfirmationModalPromise({
        header: `Remove ${getObjectLabel(root.sobject)}?`,
        content: 'Its related objects and their filters are also removed.',
        confirm: 'Remove',
      }));
    if (confirmed) {
      setRoots((current) => current.filter(({ id }) => id !== nodeId).map((currentRoot) => removeNode(currentRoot, nodeId)));
    }
  }

  async function cancel() {
    const confirmed =
      !hasUnsavedSelection ||
      (await ConfirmationModalPromise({
        header: 'Discard changes?',
        content: isEditing ? 'The migration keeps its current selection.' : 'The selected objects and filters are not saved.',
        confirm: 'Discard changes',
      }));
    if (confirmed) {
      onCancel();
    }
  }

  async function start() {
    if (!recipe || !sourceOrg || !targetOrg) {
      return;
    }
    setStarting(true);
    setError(null);
    try {
      await onStart({ ...recipe, id: initialRecipe?.id ?? `recipe-${Date.now().toString(36)}` }, sourceOrg, targetOrg);
    } catch (ex) {
      setError(getErrorMessage(ex));
      setStarting(false);
    }
  }

  function getDisabledReason() {
    if (!canWrite) {
      return writeDeniedReason ?? 'You do not have access to write records';
    }
    if (!sourceOrg) {
      return 'Select a source org';
    }
    if (!targetOrg) {
      return 'Select a target org';
    }
    if (blockReason) {
      return blockReason;
    }
    if (scopeProblem) {
      return scopeProblem;
    }
    if (isOverLimit) {
      return `More than ${maxRecords.toLocaleString()} records selected`;
    }
    if (checkErrors.length) {
      return 'Fix the errors on this page';
    }
    // Reading before this is known would miss that records were migrated before
    if (historyCount === null) {
      return 'Checking for previously migrated records…';
    }
    return starting ? 'Starting…' : null;
  }
  const disabledReason = getDisabledReason();

  const tree: ScopeTreeProps | null = sourceOrg && {
    org: sourceOrg,
    describes,
    describeErrors,
    counts,
    getTargetReason,
    onLoadDescribe: loadDescribe,
    onChange: (nodeId, change) => setRoots((current) => current.map((root) => updateNode(root, nodeId, change))),
    onRemove: removeScopeNode,
  };

  return (
    <div className="slds-p-around_medium" data-testid="migration-scope">
      <ConfirmPageChange actionInProgress={hasUnsavedSelection && !starting} />
      {(source.loading || starting) && <Spinner />}
      {error && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {error}
        </ScopedNotification>
      )}

      <Grid gutters wrap>
        <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
          <OrgsCombobox
            orgs={orgs}
            selectedOrg={sourceOrg}
            label="Source org"
            hideLabel={false}
            isRequired
            placeholder="Select a source org"
            disabled={starting}
            onSelected={changeSource}
          />
          {source.error && (
            <p className="slds-text-color_error slds-m-top_xx-small">
              Objects could not be loaded: {source.error}{' '}
              <button className="slds-button" onClick={retry}>
                Try again
              </button>
            </p>
          )}
        </div>
        <div className="slds-col slds-size_1-of-1 slds-large-size_1-of-3">
          <OrgsCombobox
            orgs={targetOptions}
            selectedOrg={targetOrg}
            label="Target org"
            hideLabel={false}
            isRequired
            placeholder="Select a target org"
            disabled={starting}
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
            placeholder={roots.length && targetOrg ? getDefaultName(roots, getOrgLabel(targetOrg)) : 'Optional'}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
      </Grid>

      {tree && (
        <>
          <h3 className="slds-text-heading_small slds-m-top_medium">Records</h3>
          {roots.map((root) => (
            <MigrationScopeNode
              key={root.id}
              tree={tree}
              node={root}
              parent={null}
              objectItems={getRootItems(root)}
              keyPrefix={source.objects?.get(root.sobject)?.keyPrefix}
              onObjectChange={(sobject) => changeRootObject(root, sobject)}
            />
          ))}
          {(!roots.length || addingRoot) && (
            <Grid className="slds-box slds-box_small slds-m-top_x-small" align="spread" verticalAlign="end">
              <div className="slds-size_1-of-1 slds-large-size_1-of-3">
                <ComboboxWithItems
                  comboboxProps={{ label: 'Object', isRequired: true, placeholder: 'Select an object', itemLength: 7, usePortal: true }}
                  items={objectItems}
                  selectedItemId={null}
                  onSelected={(item) => item && addRoot(item.id)}
                />
              </div>
              {roots.length > 0 && (
                <button className="slds-button slds-button_neutral" onClick={() => setAddingRoot(false)}>
                  Cancel
                </button>
              )}
            </Grid>
          )}
          {roots.length > 0 && !addingRoot && (
            <button className="slds-button slds-m-top_x-small" onClick={() => setAddingRoot(true)}>
              <Icon type="utility" icon="add" className="slds-button__icon slds-button__icon_left" omitContainer />
              Add another object
            </button>
          )}
        </>
      )}

      {roots.length > 0 && (
        <>
          {/* A recipe does not say which org its record Ids are from. Selecting another source clears them. */}
          {initialRecipe && !initialTargetOrg && roots.some(({ via }) => via.kind === 'root' && !!via.ids?.length) && (
            <ScopedNotification theme="info" className="slds-m-top_small">
              This recipe selects records by Id. Check that the source org is the org they are from.
            </ScopedNotification>
          )}
          {broughtAlong.length > 0 && (
            <div className="slds-m-top_small" role="group" aria-label="Also included objects">
              <p>Also included:</p>
              {broughtAlong.map((sobject) => (
                <Pill
                  key={sobject}
                  className="slds-m-right_xx-small slds-m-top_xx-small"
                  title={sobject}
                  onRemove={() => setReferences((current) => ({ ...current, [sobject]: { ...current[sobject], mode: 'resolve' } }))}
                >
                  {getObjectLabel(sobject)}
                </Pill>
              ))}
            </div>
          )}
          {rules.length > 0 && (
            <div className="slds-m-top_small" role="group" aria-label="Value changes" data-testid="migration-rules">
              <p>Value changes:</p>
              {rules.map(({ key, sobject, label, remove }) => (
                <Pill
                  key={key}
                  className="slds-m-right_xx-small slds-m-top_xx-small"
                  title={`${sobject}: ${label}`}
                  onRemove={() =>
                    setObjects((current) => ({ ...current, [sobject]: { ...current[sobject], ...remove(current[sobject]) } }))
                  }
                >
                  {getObjectLabel(sobject)}: {label}
                </Pill>
              ))}
            </div>
          )}
          <p className="slds-m-top_small" aria-live="polite">
            {isCounting && 'Counting records…'}
            {!isCounting && Object.keys(counts).length > 0 && (
              <strong>
                {hasUncounted ? 'At least ' : 'About '}
                {total.toLocaleString()} {total === 1 ? 'record' : 'records'}
                {scopeObjects.length > 1 && ` from ${scopeObjects.length} objects`}
              </strong>
            )}
          </p>
          {countError && (
            <ScopedNotification theme="warning" className="slds-m-top_x-small">
              {countError}
            </ScopedNotification>
          )}
          {lowOnSpace && (
            <ScopedNotification theme="warning" className="slds-m-top_x-small">
              Not enough local storage: about {formatBytes(estimatedBytes)} needed, {formatBytes(freeBytes)} available. Free up disk space,
              delete old migrations, or narrow the filter.
            </ScopedNotification>
          )}
          {(isOverLimit || mayBeOverLimit) && (
            <ScopedNotification theme={isOverLimit ? 'error' : 'warning'} className="slds-m-top_x-small">
              Your Jetstream plan is limited to {maxRecords.toLocaleString()} records per migration.{' '}
              {isOverLimit ? 'Narrow the filter to continue.' : 'Reading stops if this selection exceeds the limit.'}
              {upgradeMaxRecords && (
                <>
                  {' '}
                  <Link to={APP_ROUTES.BILLING.ROUTE}>Upgrade</Link> for up to {upgradeMaxRecords.toLocaleString()} records.
                </>
              )}
            </ScopedNotification>
          )}

          {targetOrg && !blockReason && (
            <MigrationScopeCheck
              targetLabel={getOrgLabel(targetOrg)}
              check={target.error ? { status: 'failed', message: target.error } : targetCheck}
              onRetry={retry}
            />
          )}

          <h3 className="slds-text-heading_small slds-m-top_medium">Options</h3>
          {targetOrg?.orgIsSandbox && sourceOrg && !sourceOrg.orgIsSandbox && !maskContactDetails && (
            <ScopedNotification theme="warning" className="slds-m-vertical_x-small">
              Production data is copied to a sandbox. Mask email addresses and phone numbers to prevent messages to real customers.
            </ScopedNotification>
          )}
          <Checkbox
            id="migration-option-mask"
            label="Mask email addresses and phone numbers"
            labelHelp="Applies to all email and phone fields. Names and text fields are not masked. Masked fields cannot be used for matching."
            checked={maskContactDetails}
            onChange={setMaskContactDetails}
          />
          <Checkbox
            id="migration-option-audit"
            label="Keep original created and last modified dates and users"
            labelHelp="Applies to new records. Requires the Set Audit Fields upon Record Creation permission in the target org."
            checked={preserveAuditFields}
            onChange={setPreserveAuditFields}
          />
          {!!historyCount && (
            <>
              <Checkbox
                id="migration-option-history"
                label="Update previously migrated records instead of creating duplicates"
                labelHelp={`${historyCount.toLocaleString()} records were migrated between these orgs on this device. Applies to objects without their own action.`}
                checked={useHistory}
                onChange={setUseHistoryChoice}
              />
              {historyExceptions.length > 0 && (
                <p className="slds-text-color_weak slds-p-left_large" data-testid="migration-history-exceptions">
                  {useHistory ? 'Not applied to' : 'Still matched to previously migrated records:'}{' '}
                  {historyExceptions.map(getObjectLabel).join(', ')}
                  {useHistory && ' (own action set)'}
                </p>
              )}
            </>
          )}
        </>
      )}

      <MigrationStepIndicator
        container={headerStatus}
        step="scope"
        leading={
          sourceOrg && (
            <NotSeeingRecentMetadataPopover
              header="Missing objects or fields?"
              label="Not seeing recent objects or fields?"
              refreshButtonLabel="Reload objects and fields"
              org={sourceOrg}
              loading={source.loading}
              disabled={starting}
              messages={REFRESH_METADATA_MESSAGES}
              onReload={reloadMetadata}
            />
          )
        }
      />
      <HeaderActionsPortal container={headerActions}>
        <button className="slds-button slds-button_neutral" disabled={starting} onClick={cancel}>
          {isEditing ? (
            'Cancel'
          ) : (
            <>
              <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
              All migrations
            </>
          )}
        </button>
        <button className="slds-button slds-button_brand" disabled={!!disabledReason} title={disabledReason ?? undefined} onClick={start}>
          Read records
          <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" omitContainer />
        </button>
      </HeaderActionsPortal>
    </div>
  );
};
