import type { MigrationRecipe, ObjectSettings, ScopeNode, TargetAction } from '@jetstream/data-migration-engine';
import { applyTargetAction, getOwnObjectSettings, getScopeObjects, normalizeRecipe } from '@jetstream/data-migration-engine';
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
import { JetstreamOrgClient } from './data/jetstream-org-client';
import { countIdMapByObject, getStorageEstimate } from './data/migration-registry';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import {
  clearRecordIds,
  getDefaultName,
  getLimitStatus,
  getNewRootId,
  getScopeProblem,
  hasRecordIds,
  removeNode,
  updateNode,
} from './migration-scope-utils';
import { getActionProblem, isDescribePending, isMaskedByDefault } from './migration-target-action';
import {
  REFRESH_METADATA_MESSAGES,
  describeObjectRules,
  formatBytes,
  getOrgLabel,
  getTargetOrgBlockReason,
  removeFixedTargets,
} from './migration-ui-utils';
import { MigrationScopeCheck } from './MigrationScopeCheck';
import { MigrationScopeFields } from './MigrationScopeFields';
import { MigrationScopeNode, type ScopeTreeProps } from './MigrationScopeNode';
import { MigrationScopeTotal } from './MigrationScopeTotal';
import { MigrationStepIndicator } from './MigrationStepIndicator';
import { MigrationTargetAction } from './MigrationTargetAction';
import { useDescribes } from './useDescribes';
import { useOrgLineage, useScopeCounts, useTargetCheck } from './useScopeChecks';
import { useScopeMetadata } from './useScopeMetadata';

/**
 * Records are compressed on the device and took about 300 bytes each in testing. Records with long text fields take
 * more, so the warning errs on the side of showing up.
 */
const ESTIMATED_STAGED_BYTES_PER_RECORD = 1024;

const NO_HISTORY: Record<string, number> = {};

const hasSameAction = (settings: Partial<ObjectSettings> = {}, other: Partial<ObjectSettings> = {}) =>
  settings.writeMode === other.writeMode && JSON.stringify(settings.matchKeys) === JSON.stringify(other.matchKeys);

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
  /** What the recipe says itself. What was filled in for the orgs it was made with is worked out again for these. */
  const [initialObjects] = useState<MigrationRecipe['objects']>(() => (initialRecipe ? getOwnObjectSettings(initialRecipe) : {}));
  const [objects, setObjects] = useState(initialObjects);
  const [references, setReferences] = useState<MigrationRecipe['references']>(initialRecipe?.references ?? {});
  /** Null until the user or a recipe decides, and the same for the three below */
  const [maskChoice, setMaskChoice] = useState<boolean | null>(() =>
    initialRecipe?.setup?.isDefaultMasking ? null : (initialRecipe?.options.maskContactDetails ?? null),
  );
  const [preserveAuditFields, setPreserveAuditFields] = useState(initialRecipe?.options.preserveAuditFields ?? false);
  /** Object -> records migrated before between the two orgs. Null until it is known. */
  const [historyCounts, setHistoryCounts] = useState<Record<string, number> | null>(null);
  const [actionChoice, setActionChoice] = useState<TargetAction | null>(() =>
    initialRecipe?.setup?.isProposedAction ? null : (initialRecipe?.setup?.action ?? null),
  );
  /** The orgs the user said to match on the same Id for. It means nothing for others. */
  const [sameIdOrgs, setSameIdOrgs] = useState<string | null>(() =>
    initialRecipe?.setup?.useSameId && initialSourceOrg && initialTargetOrg
      ? `${initialSourceOrg.uniqueId}|${initialTargetOrg.uniqueId}`
      : null,
  );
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
    setHistoryCounts(null);
    if (sourceOrg && usableTargetOrg) {
      countIdMapByObject(sourceOrg.organizationId, usableTargetOrg.organizationId)
        .then((counts) => !cancelled && setHistoryCounts(counts))
        .catch(() => !cancelled && setHistoryCounts({}));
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

  const lineage = useOrgLineage(sourceClient, targetClient);
  const relation = lineage?.relation ?? 'notProven';
  const isActionProposed = !actionChoice && relation === 'sandboxOfSource';
  const action = actionChoice ?? (isActionProposed ? 'refresh' : null);
  const orgsKey = `${sourceOrg?.uniqueId}|${targetOrg?.uniqueId}`;
  const useSameId = relation === 'sandboxOfSource' || (relation === 'sharedOrigin' && sameIdOrgs === orgsKey);
  const maskByDefault = isMaskedByDefault(sourceOrg, usableTargetOrg, lineage);
  const maskContactDetails = maskChoice ?? maskByDefault;

  const scopeObjects = useMemo(() => getScopeObjects({ roots, references }), [roots, references]);
  const sourceFields = useDescribes(sourceClient, scopeObjects);
  const targetFields = useDescribes(targetClient, scopeObjects);
  const sourceDescribes = sourceFields.describes;
  const targetDescribes = targetFields.describes;

  /** The recipe as it would be started. Null while something that is needed is missing. */
  const draft = useMemo(() => {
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
      setup: { ...(isActionProposed ? { isProposedAction: true } : {}), ...(maskChoice === null ? { isDefaultMasking: true } : {}) },
    });
    // Records chosen by hand belong to the org they were chosen in
    return applyTargetAction(isSameTarget ? base : removeFixedTargets(base), action, {
      useSameId,
      historyCounts: historyCounts ?? NO_HISTORY,
      sourceDescribes,
      targetDescribes,
    });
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
    maskChoice,
    action,
    isActionProposed,
    useSameId,
    historyCounts,
    sourceDescribes,
    targetDescribes,
  ]);
  const recipe = draft?.recipe ?? null;
  const statuses = draft?.statuses ?? {};
  const presetObjects = scopeObjects.filter(
    (sobject) => !!initialObjects[sobject]?.writeMode && hasSameAction(initialObjects[sobject], objects[sobject]),
  );

  const { counts, total, isCounting } = useScopeCounts(sourceClient, scopeProblem ? null : roots, sourceOrg?.uniqueId ?? '', maxRecords);
  const targetCheck = useTargetCheck(
    recipe,
    sourceClient,
    targetClient,
    JSON.stringify([sourceOrg?.uniqueId, targetOrg?.uniqueId, version]),
  );
  const checkErrors = targetCheck?.status === 'done' ? targetCheck.problems.filter(({ severity }) => severity === 'error') : [];

  const isOverLimit = getLimitStatus(total, maxRecords) === 'over';
  const estimatedBytes = (total?.minimum ?? 0) * ESTIMATED_STAGED_BYTES_PER_RECORD;
  const lowOnSpace = freeBytes !== null && estimatedBytes > 0 && estimatedBytes > freeBytes;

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
    maskChoice,
    preserveAuditFields,
    actionChoice,
    sameIdOrgs,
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

  function changeObjectAction(sobject: string, settings: Pick<ObjectSettings, 'writeMode' | 'matchKeys'> | null) {
    setObjects((current) => {
      const { writeMode: _writeMode, matchKeys: _matchKeys, ...others } = current[sobject] ?? {};
      return { ...current, [sobject]: { ...others, ...settings } };
    });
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
    // What is proposed depends on both of these
    if (historyCounts === null || !lineage) {
      return 'Comparing the orgs…';
    }
    const actionProblem = getActionProblem({
      sobjects: scopeObjects,
      statuses,
      objects: recipe?.objects ?? {},
      hasAction: !!action,
      failedObjects: [...sourceFields.failed, ...targetFields.failed],
      isLoading: (sobject) => isDescribePending(sobject, [sourceFields, targetFields]),
      getObjectLabel,
    });
    if (actionProblem) {
      return actionProblem;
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

      {sourceOrg && usableTargetOrg && (
        <MigrationTargetAction
          action={action}
          isProposed={isActionProposed}
          sourceLabel={getOrgLabel(sourceOrg)}
          targetLabel={getOrgLabel(usableTargetOrg)}
          relation={relation}
          useSameId={useSameId}
          historyCounts={historyCounts ?? NO_HISTORY}
          recipe={recipe}
          sobjects={scopeObjects}
          statuses={statuses}
          presetObjects={presetObjects}
          isEditing={isEditing}
          sourceDescribes={sourceDescribes}
          targetDescribes={targetDescribes}
          failedObjects={[...sourceFields.failed, ...targetFields.failed]}
          disabled={starting}
          getObjectLabel={getObjectLabel}
          onRetryFields={() => {
            sourceFields.retry();
            targetFields.retry();
          }}
          onActionChange={setActionChoice}
          onUseSameIdChange={(value) => setSameIdOrgs(value ? orgsKey : null)}
          onObjectChange={changeObjectAction}
        />
      )}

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
          {recipe && sourceClient && targetClient && (
            <MigrationScopeFields
              recipe={recipe}
              sourceDescribes={sourceDescribes}
              targetDescribes={targetDescribes}
              getObjectLabel={getObjectLabel}
              onChange={(sobject, settings) => setObjects((current) => ({ ...current, [sobject]: { ...current[sobject], ...settings } }))}
            />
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
          <MigrationScopeTotal
            counts={counts}
            total={total}
            isCounting={isCounting}
            objectCount={scopeObjects.length}
            broughtAlong={broughtAlong}
            maxRecords={maxRecords}
            upgradeMaxRecords={upgradeMaxRecords}
            getObjectLabel={getObjectLabel}
          />
          {lowOnSpace && (
            <ScopedNotification theme="warning" className="slds-m-top_x-small">
              Not enough local storage: about {formatBytes(estimatedBytes)} needed, {formatBytes(freeBytes)} available. Free up disk space,
              delete old migrations, or narrow the filter.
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
          {maskByDefault && !maskContactDetails && (
            <ScopedNotification theme="warning" className="slds-m-vertical_x-small">
              Production data is copied to a sandbox. Mask email addresses and phone numbers to prevent messages to real customers.
            </ScopedNotification>
          )}
          <Checkbox
            id="migration-option-mask"
            label="Mask email addresses and phone numbers"
            labelHelp="Applies to all email and phone fields without their own masking, and to what identifies users. Mask names and other fields under Fields to read. Masked fields cannot be used for matching."
            checked={maskContactDetails}
            onChange={setMaskChoice}
          />
          {maskByDefault && maskContactDetails && maskChoice === null && (
            <p className="slds-text-color_weak slds-p-left_large" data-testid="migration-mask-reason">
              On because production data is copied to a sandbox, where automation could contact real customers.
            </p>
          )}
          <Checkbox
            id="migration-option-audit"
            label="Keep original created and last modified dates and users"
            labelHelp="Applies to new records. Requires the Set Audit Fields upon Record Creation permission in the target org."
            checked={preserveAuditFields}
            onChange={setPreserveAuditFields}
          />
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
        {isCounting && !disabledReason && (
          <span className="slds-text-color_weak slds-m-horizontal_x-small">Records are still being counted</span>
        )}
        <button className="slds-button slds-button_brand" disabled={!!disabledReason} title={disabledReason ?? undefined} onClick={start}>
          Read records
          <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" omitContainer />
        </button>
      </HeaderActionsPortal>
    </div>
  );
};
