import type {
  MigrationRecipe,
  ObjectSettings,
  ScopeNode,
  ScopeNodeCount,
  ScopeSuggestion,
  TargetAction,
} from '@jetstream/data-migration-engine';
import {
  ScopeCounter,
  addRequiredParents,
  applyTargetAction,
  flattenScope,
  forgetDroppedConstant,
  getActionSettings,
  getObjectSettings,
  getOwnObjectSettings,
  getParentNotes,
  getParentsAddedWith,
  getRequiredOnlyObjects,
  getScopeNodeId,
  getScopeObjects,
  getScopeSuggestions,
  isSameOrgId,
  normalizeRecipe,
  removeFixedTargets,
  withoutSameIdKeys,
} from '@jetstream/data-migration-engine';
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
import { EMPTY_ROOT_DRAFT, applyRecordIdsOfOrg, assignFoundIds, getAllRecordsProblem, getInitialRootDrafts } from './migration-root-drafts';
import {
  describeAddition,
  describeNodeCount,
  getDefaultName,
  getLimitStatus,
  getNewRootId,
  getNodePath,
  getScopeProblem,
  hasRecordIds,
  removeNode,
  updateNode,
} from './migration-scope-utils';
import { describeParentAction, getActionProblem, isDescribePending, isMaskedByDefault } from './migration-target-action';
import { REFRESH_METADATA_MESSAGES, describeObjectRules, formatBytes, getOrgLabel, getTargetOrgBlockReason } from './migration-ui-utils';
import { MigrationParentsUnknown } from './MigrationParentsUnknown';
import { MigrationQueryNotice } from './MigrationQueryNotice';
import { MigrationScopeCheck } from './MigrationScopeCheck';
import { MigrationScopeFields } from './MigrationScopeFields';
import { MigrationScopeNode, type ScopeTreeProps } from './MigrationScopeNode';
import type { SuggestionDetails } from './MigrationScopeSuggestions';
import { MigrationScopeTotal } from './MigrationScopeTotal';
import { MigrationStepIndicator } from './MigrationStepIndicator';
import { MigrationTargetAction } from './MigrationTargetAction';
import type { QuerySelection } from './query-selection';
import { useDescribes } from './useDescribes';
import { useOrgLineage, useRelationCounts, useScopeCounts, useTargetCheck } from './useScopeChecks';
import { useScopeMetadata } from './useScopeMetadata';

/**
 * Records are compressed on the device and took about 300 bytes each in testing. Records with long text fields take
 * more, so the warning errs on the side of showing up.
 */
const ESTIMATED_STAGED_BYTES_PER_RECORD = 1024;

const NO_HISTORY: Record<string, number> = {};

const hasSameAction = (settings: Partial<ObjectSettings> = {}, other: Partial<ObjectSettings> = {}) =>
  settings.writeMode === other.writeMode && JSON.stringify(settings.matchKeys) === JSON.stringify(other.matchKeys);

const isMatchedOnSameId = (settings: Partial<ObjectSettings> | undefined) => !!settings?.matchKeys?.some(({ kind }) => kind === 'sameId');

interface MigrationScopeProps {
  orgs: SalesforceOrgUi[];
  initialSourceOrg: SalesforceOrgUi | null;
  initialTargetOrg: SalesforceOrgUi | null;
  /** A saved recipe or an earlier migration to start from */
  initialRecipe: MigrationRecipe | null;
  /** Records selected in Query Results to start from */
  querySelection?: QuerySelection;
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
  querySelection,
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
  /** What the user selected. The required parents that come with it are added to `roots` below. */
  const [selectedRoots, setSelectedRoots] = useState<ScopeNode[]>(initialRecipe?.roots ?? querySelection?.roots ?? []);
  const [rootDrafts, setRootDrafts] = useState(() => {
    // A migration that is edited or a query says which org its record Ids are from. A saved recipe does not.
    const isOrgKnown = !!querySelection || !!initialTargetOrg;
    return getInitialRootDrafts(selectedRoots, (isOrgKnown && initialSourceOrg?.uniqueId) || null, !!querySelection);
  });
  /** Required parents the user removed, which are not added again. Kept in the recipe. */
  const [declinedParents, setDeclinedParents] = useState(initialRecipe?.setup?.declinedParents ?? []);
  /** What a recipe selected is opened as it was saved: its required parents are offered, not added */
  const [keptIds] = useState(() => new Set(flattenScope(initialRecipe?.roots ?? []).map(({ node }) => node.id)));
  /** Related objects that were removed, with their filters and what was nested in them, for when they are selected again */
  const [removedNodes, setRemovedNodes] = useState<Record<string, ScopeNode>>({});
  /** The reasons the user continued with although the required parents are not known. Others are asked about again. */
  const [acceptedUnknown, setAcceptedUnknown] = useState<string | null>(null);
  /** The picker for another starting object is open, and becomes a card once its object is chosen */
  const [addingRoot, setAddingRoot] = useState(false);
  /** What the recipe says itself. What was filled in for the orgs it was made with is worked out again for these. */
  const [initialObjects] = useState<MigrationRecipe['objects']>(() => (initialRecipe ? getOwnObjectSettings(initialRecipe) : {}));
  const [objects, setObjects] = useState(initialObjects);
  /** Fixed records of another org the migration was started without, that nothing was chosen for yet */
  const [leftOutConstants, setLeftOutConstants] = useState(initialRecipe?.setup?.droppedConstants ?? {});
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

  const isSameTarget = !!targetOrg && targetOrg.uniqueId === initialTargetOrg?.uniqueId;

  /** The records chosen by hand are in this target. A migration knows its target, and a saved recipe says which it had. */
  const isMadeForTarget = initialRecipe?.setup?.targetOrgId
    ? isSameOrgId(initialRecipe.setup.targetOrgId, targetOrg?.organizationId)
    : isSameTarget;

  const areInitialOrgs = isSameTarget && !!sourceOrg && sourceOrg.uniqueId === initialSourceOrg?.uniqueId;

  const lineage = useOrgLineage(sourceClient, targetClient);
  const relation = lineage?.relation ?? 'notProven';
  const isActionProposed = !actionChoice && relation === 'sandboxOfSource';
  const action = actionChoice ?? (isActionProposed ? 'refresh' : null);
  const orgsKey = `${sourceOrg?.uniqueId}|${targetOrg?.uniqueId}`;
  const useSameId = relation === 'sandboxOfSource' || (relation === 'sharedOrigin' && sameIdOrgs === orgsKey);
  const maskByDefault = isMaskedByDefault(sourceOrg, usableTargetOrg, lineage);
  const maskContactDetails = maskChoice ?? maskByDefault;

  // Every object on the page has its fields loaded by its card, also one that was added as a required parent
  const describedObjects = useMemo(
    () =>
      Array.from(
        new Set([...getScopeObjects({ roots: selectedRoots, references }), ...Object.keys(describes), ...Object.keys(describeErrors)]),
      ),
    [selectedRoots, references, describes, describeErrors],
  );
  const sourceFields = useDescribes(sourceClient, describedObjects);
  const targetFields = useDescribes(targetClient, describedObjects);
  const sourceDescribes = sourceFields.describes;
  const targetDescribes = targetFields.describes;

  // Nothing is suggested before both orgs say which objects they have
  const suggestionFacts = useMemo(
    () =>
      source.objects && target.objects
        ? { sourceDescribes: describes, targetDescribes, objects, references, declined: declinedParents, keptIds, getTargetReason }
        : null,
    [source.objects, target.objects, describes, targetDescribes, objects, references, declinedParents, keptIds, getTargetReason],
  );
  const roots = useMemo(
    () => (suggestionFacts ? addRequiredParents(selectedRoots, suggestionFacts) : selectedRoots),
    [selectedRoots, suggestionFacts],
  );
  const suggestions = useMemo(() => (suggestionFacts ? getScopeSuggestions(roots, suggestionFacts) : {}), [roots, suggestionFacts]);
  const parentNotes = useMemo(() => (suggestionFacts ? getParentNotes(roots, suggestionFacts) : {}), [roots, suggestionFacts]);
  // Says which parents come with a suggestion before it is selected
  const suggestedObjects = useMemo(
    () =>
      Array.from(
        new Set(
          Object.values(suggestions).flatMap((nodeSuggestions) =>
            nodeSuggestions.filter(({ isSelected }) => !isSelected).map(({ sobject }) => sobject),
          ),
        ),
      ),
    [suggestions],
  );
  const suggestedFields = useDescribes(sourceClient, suggestedObjects);
  const suggestedTargetFields = useDescribes(targetClient, suggestedObjects);
  const requiredParents = useMemo(() => getRequiredOnlyObjects(roots, suggestionFacts), [roots, suggestionFacts]);
  /** A required parent may still have to be added */
  const isFindingParents =
    source.loading ||
    target.loading ||
    (!!suggestionFacts &&
      flattenScope(roots).some(
        ({ node: { sobject } }) =>
          !describeErrors[sobject] && (!describes[sobject] || (!targetDescribes[sobject] && !targetFields.failed.includes(sobject))),
      ));
  const selectionProblem = getScopeProblem(roots);
  // The records are counted already, so the choice for all of them says how many that are
  const scopeProblem = selectionProblem ?? getAllRecordsProblem(roots, rootDrafts);
  const scopeObjects = useMemo(() => getScopeObjects({ roots, references }), [roots, references]);

  /** Why it is not certain that every required parent is suggested */
  const unknownParentReasons = [
    ...[source.error, target.error].flatMap((message) => (message ? [message] : [])),
    ...scopeObjects.flatMap((sobject) => {
      if (describeErrors[sobject]) {
        return [`${getObjectLabel(sobject)}: ${describeErrors[sobject]}`];
      }
      return targetFields.failed.includes(sobject) ? [`${getObjectLabel(sobject)}: the fields in the target org could not be read`] : [];
    }),
  ];
  const unknownParentsKey = unknownParentReasons.length
    ? JSON.stringify([sourceOrg?.uniqueId, targetOrg?.uniqueId, unknownParentReasons])
    : null;

  const targetFacts = useMemo(
    () => ({ useSameId, historyCounts: historyCounts ?? NO_HISTORY, sourceDescribes, targetDescribes }),
    [useSameId, historyCounts, sourceDescribes, targetDescribes],
  );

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
      objects: areInitialOrgs ? objects : withoutSameIdKeys(objects),
      references,
      options: { ...initialRecipe?.options, maskContactDetails, preserveAuditFields, maxRecords },
      setup: {
        ...(isActionProposed ? { isProposedAction: true } : {}),
        ...(maskChoice === null ? { isDefaultMasking: true } : {}),
        declinedParents,
        requiredParents,
        droppedConstants: leftOutConstants,
      },
    });
    // Records chosen by hand belong to the org they were chosen in
    return applyTargetAction(isMadeForTarget ? base : removeFixedTargets(base), action, targetFacts);
  }, [
    scopeProblem,
    sourceOrg,
    targetOrg,
    initialRecipe,
    isMadeForTarget,
    leftOutConstants,
    areInitialOrgs,
    name,
    roots,
    objects,
    references,
    maskContactDetails,
    preserveAuditFields,
    maxRecords,
    maskChoice,
    declinedParents,
    requiredParents,
    action,
    isActionProposed,
    targetFacts,
  ]);
  const recipe = draft?.recipe ?? null;
  const statuses = draft?.statuses ?? {};
  const presetObjects = scopeObjects.filter(
    (sobject) => !!initialObjects[sobject]?.writeMode && hasSameAction(initialObjects[sobject], objects[sobject]),
  );

  const initialActions = Object.fromEntries(Object.entries(initialObjects).map(([sobject, { writeMode }]) => [sobject, writeMode]));

  const counter = useMemo(() => (sourceClient ? new ScopeCounter(sourceClient) : null), [sourceClient]);
  const { counts, total, isCounting } = useScopeCounts(counter, selectionProblem ? null : roots, sourceOrg?.uniqueId ?? '', maxRecords);
  const targetCheck = useTargetCheck(
    recipe,
    sourceClient,
    targetClient,
    JSON.stringify([sourceOrg?.uniqueId, targetOrg?.uniqueId, version]),
  );
  const checkErrors = targetCheck?.status === 'done' ? targetCheck.problems.filter(({ severity }) => severity === 'error') : [];

  const isOverLimit = getLimitStatus(total, maxRecords) === 'over';
  // A selection that is too large already is not one to add to
  const canCountSuggestions = !scopeProblem && !isOverLimit;
  const relationsToCount = useMemo(
    () =>
      Object.entries(suggestions).flatMap(([nodeId, nodeSuggestions]) =>
        nodeSuggestions
          .filter(({ isSelected }) => !isSelected)
          .map((relation) => ({ path: getNodePath(roots, nodeId), relation, via: removedNodes[relation.id]?.via })),
      ),
    [suggestions, roots, removedNodes],
  );
  const relationCounts = useRelationCounts(counter, relationsToCount, canCountSuggestions && !isCounting);
  const estimatedBytes = (total?.minimum ?? 0) * ESTIMATED_STAGED_BYTES_PER_RECORD;
  const lowOnSpace = freeBytes !== null && estimatedBytes > 0 && estimatedBytes > freeBytes;

  const broughtAlong = Object.keys(references).filter((sobject) => references[sobject].mode === 'bringAlong');
  const droppedConstants = recipe ? (recipe.setup?.droppedConstants ?? {}) : leftOutConstants;
  const rules = Object.entries(objects).flatMap(([sobject, settings]) =>
    // Only what is applied: a fixed record of another org is listed on its own
    describeObjectRules({ ...settings, constants: recipe?.objects[sobject]?.constants ?? settings.constants }).map(
      ({ key, label, remove }) => ({ key: `${sobject}-${key}`, sobject, label, remove }),
    ),
  );

  const draftKey = JSON.stringify([
    sourceOrg?.uniqueId,
    targetOrg?.uniqueId,
    name,
    selectedRoots,
    declinedParents,
    objects,
    leftOutConstants,
    references,
    maskChoice,
    preserveAuditFields,
    actionChoice,
    sameIdOrgs,
  ]);
  const [initialDraftKey] = useState(draftKey);
  const hasUnsavedSelection = roots.length > 0 && (!!querySelection || draftKey !== initialDraftKey);

  function getObjectLabel(sobject: string) {
    return source.objects?.get(sobject)?.label ?? sobject;
  }

  /** With the filter and limit it has, or had when it was removed */
  function getRelationToCount(nodeId: string, relation: ScopeSuggestion) {
    const node = getNodePath(roots, relation.id).at(-1) ?? removedNodes[relation.id];
    return { path: getNodePath(roots, nodeId), relation, via: node?.via };
  }

  function describeSize(nodeId: string, suggestion: ScopeSuggestion, relationCount: ScopeNodeCount | undefined): string | null {
    if (suggestion.isSelected) {
      const count = counts[suggestion.id];
      // Counted before it was selected, so there is no need to wait for the whole selection
      const known = count && count !== 'loading' ? count : relationCount;
      return known ? describeNodeCount(known) : isCounting ? 'Counting…' : null;
    }
    if (!canCountSuggestions) {
      return null;
    }
    const above = getNodePath(roots, nodeId).at(-1);
    if (!relationCount || !above || !suggestionFacts) {
      return 'Counting…';
    }
    const restored = removedNodes[suggestion.id];
    const facts = {
      ...suggestionFacts,
      sourceDescribes: { ...suggestedFields.describes, ...describes },
      targetDescribes: { ...suggestedTargetFields.describes, ...targetDescribes },
    };
    const parents = getParentsAddedWith(above, suggestion, facts, restored);
    const related = restored ? new Set(flattenScope(restored.children).map(({ node }) => getObjectLabel(node.sobject))) : [];
    return describeAddition(relationCount, isCounting ? null : total, {
      maxRecords,
      overlaps: suggestion.isElsewhere,
      broughtAlong,
      parents: parents && parents.map(getObjectLabel),
      related: Array.from(related),
    });
  }

  function getSuggestionDetails(nodeId: string, suggestion: ScopeSuggestion): SuggestionDetails {
    const { sobject, isRequired, isSelected } = suggestion;
    const relationCount = relationCounts.getCount(getRelationToCount(nodeId, suggestion));
    const isSelectedParent = isRequired && isSelected && !!recipe;
    const isActionKnown = !!action || !!recipe?.objects[sobject]?.writeMode;
    const settings = isSelectedParent && isActionKnown ? getObjectSettings(recipe, sobject) : null;
    return {
      size: describeSize(nodeId, suggestion, relationCount),
      countFailed: canCountSuggestions && !isSelected && relationCount?.status === 'unknown' && !!relationCount.error,
      consequence: settings && describeParentAction(settings, statuses[sobject], targetOrg ? getOrgLabel(targetOrg) : 'the target org'),
      ...(isSelectedParent && requiredParents.includes(sobject) ? { action: settings?.writeMode ?? null } : {}),
    };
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
    const drafts = sourceOrg
      ? assignFoundIds(rootDrafts, sourceOrg.uniqueId, (rootId) => {
          const count = counts[rootId];
          return !!count && count !== 'loading' && count.status === 'counted' && count.count > 0;
        })
      : rootDrafts;
    const nextRoots = applyRecordIdsOfOrg(selectedRoots, drafts, org.uniqueId);
    const losesIds = selectedRoots.some((root, i) => hasRecordIds([root]) && !hasRecordIds([nextRoots[i]]));
    const confirmed =
      !roots.length ||
      (await ConfirmationModalPromise({
        header: 'Change source org?',
        content: `The selected objects and filters are kept and checked against ${getOrgLabel(org)}.${
          losesIds ? ` Record Ids are cleared${sourceOrg ? ` until ${getOrgLabel(sourceOrg)} is selected again` : ''}.` : ''
        }`,
        confirm: 'Change source org',
      }));
    if (!confirmed) {
      return;
    }
    resetDescribes();
    setSourceOrg(org);
    setSelectedRoots(nextRoots);
    // All records of an object are others in another org
    setRootDrafts(Object.fromEntries(Object.entries(drafts).map(([rootId, draft]) => [rootId, { ...draft, isAllConfirmed: false }])));
    setRemovedNodes({});
    if (targetOrg?.uniqueId === org.uniqueId) {
      setTargetOrg(null);
    }
  }

  function addRoot(sobject: string) {
    setAddingRoot(false);
    setSelectedRoots((current) => [...current, { id: getNewRootId(current, keptIds), sobject, via: { kind: 'root' }, children: [] }]);
  }

  async function changeRootObject(rootId: string, sobject: string) {
    const root = selectedRoots.find(({ id }) => id === rootId);
    if (!root || root.sobject === sobject) {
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
      setRemovedNodes({});
      forgetDeclinedParents(root.id);
      // A new id, so nothing typed for the previous object is carried over to this one
      const newRootId = getNewRootId(selectedRoots, keptIds);
      setSelectedRoots((current) =>
        current.map((currentRoot) =>
          currentRoot.id === root.id ? { id: newRootId, sobject, via: { kind: 'root' }, children: [] } : currentRoot,
        ),
      );
      setRootDrafts(({ [root.id]: previous, ...current }) => ({
        ...current,
        [newRootId]: { ...EMPTY_ROOT_DRAFT, hadIds: !!previous?.hadIds },
      }));
    }
  }

  /** Its id can be given to another starting object, for which nothing was removed yet */
  function forgetDeclinedParents(rootId: string) {
    setDeclinedParents((current) => current.filter((id) => !id.startsWith(`${rootId}>`)));
  }

  async function removeScopeNode(nodeId: string) {
    const root = selectedRoots.find(({ id }) => id === nodeId);
    const confirmed =
      !root?.children.length ||
      (await ConfirmationModalPromise({
        header: `Remove ${getObjectLabel(root.sobject)}?`,
        content: 'Its related objects and their filters are also removed.',
        confirm: 'Remove',
      }));
    if (confirmed) {
      const [node, above] = getNodePath(roots, nodeId).reverse();
      if (root) {
        setRemovedNodes({});
        forgetDeclinedParents(nodeId);
      } else if (node && above && node.via.kind !== 'root') {
        // The id a suggestion for it has, which can differ from the one it was given in a recipe
        const suggestionId = getScopeNodeId(above.id, node.via.kind, node.sobject, node.via.field);
        const removed = getNodePath(selectedRoots, nodeId).at(-1);
        setRemovedNodes(({ [suggestionId]: _previous, ...current }) => (removed ? { ...current, [suggestionId]: removed } : current));
        if (node.via.kind === 'parent') {
          setDeclinedParents((current) => [...current.filter((id) => id !== suggestionId), suggestionId]);
        }
      }
      setSelectedRoots((current) => current.filter(({ id }) => id !== nodeId).map((currentRoot) => removeNode(currentRoot, nodeId)));
      // Its id can be given to another starting object
      setRootDrafts(({ [nodeId]: _removed, ...current }) => current);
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

  function changeObjectAction(sobject: string, settings: Partial<Pick<ObjectSettings, 'writeMode' | 'matchKeys'>> | null) {
    setObjects((current) => {
      const { writeMode: _writeMode, matchKeys: _matchKeys, ...others } = current[sobject] ?? {};
      return { ...current, [sobject]: { ...others, ...settings } };
    });
  }

  function removeDroppedConstant(sobject: string, field: string) {
    setLeftOutConstants((current) => forgetDroppedConstant(current, sobject, field));
    setObjects((current) => {
      const { [field]: _removed, ...constants } = current[sobject]?.constants ?? {};
      return { ...current, [sobject]: { ...current[sobject], constants } };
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
    if (isFindingParents) {
      return 'Looking for required parents…';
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
    if (unknownParentsKey && acceptedUnknown !== unknownParentsKey) {
      return 'The required parents could not be determined';
    }
    return starting ? 'Starting…' : null;
  }
  const disabledReason = getDisabledReason();

  function changeNode(nodeId: string, change: (node: ScopeNode) => ScopeNode) {
    setSelectedRoots((current) => {
      // A required parent that is added to is part of what the user selected from then on
      const isSelected = getNodePath(current, nodeId).length > 0;
      const withNode = isSelected || !suggestionFacts ? current : addRequiredParents(current, suggestionFacts);
      return withNode.map((root) => updateNode(root, nodeId, change));
    });
  }

  function selectSuggestion(nodeId: string, { id, sobject, kind, field }: ScopeSuggestion) {
    const related = removedNodes[id] ?? { id, sobject, via: { kind, field }, children: [] };
    setDeclinedParents((current) => current.filter((declinedId) => declinedId !== id));
    changeNode(nodeId, (node) => ({ ...node, children: [...node.children, related] }));
  }

  const queryRoot = roots.find(({ id }) => rootDrafts[id]?.isFromQuery) ?? null;
  const tree: ScopeTreeProps | null = sourceOrg && {
    org: sourceOrg,
    describes,
    describeErrors,
    counts,
    getTargetReason,
    onLoadDescribe: loadDescribe,
    suggestions,
    targetLabel: targetOrg ? getOrgLabel(targetOrg) : 'the target org',
    getObjectLabel,
    parentNotes,
    getSuggestionDetails,
    onSelectSuggestion: selectSuggestion,
    onCountAgain: (nodeId, suggestion) => relationCounts.countAgain(getRelationToCount(nodeId, suggestion)),
    onParentActionChange: (sobject, writeMode) => recipe && changeObjectAction(sobject, getActionSettings(recipe, sobject, writeMode)),
    rootDrafts,
    onRootDraftChange: (rootId, change) =>
      setRootDrafts((current) => ({ ...current, [rootId]: { ...EMPTY_ROOT_DRAFT, ...current[rootId], ...change } })),
    onChange: changeNode,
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
            <p className="slds-text-color_error slds-m-top_xx-small slds-p-horizontal_small">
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
          {!targetOptions.length && (
            <p className="slds-text-color_weak slds-m-top_xx-small slds-p-horizontal_small">Connect another org to use as a target.</p>
          )}
          {/* The org field has a padding of its own in these columns */}
          {blockReason && <p className="slds-text-color_error slds-m-top_xx-small slds-p-horizontal_small">{blockReason}</p>}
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
          initialActions={initialActions}
          withoutSameId={scopeObjects.filter(
            (sobject) => isMatchedOnSameId(objects[sobject]) && !isMatchedOnSameId(recipe?.objects[sobject]),
          )}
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

      {querySelection &&
        sourceOrg?.uniqueId === querySelection.sourceOrgUniqueId &&
        (queryRoot || (!querySelection.roots.length && !roots.length)) && (
          <MigrationQueryNotice selection={querySelection} root={queryRoot} />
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
              onObjectChange={(sobject) => changeRootObject(root.id, sobject)}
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
          {roots.some((root) => rootDrafts[root.id]?.unverifiedIds !== undefined && hasRecordIds([root])) && (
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
          {Object.keys(droppedConstants).length > 0 && (
            <div data-testid="migration-dropped-constants">
              <ScopedNotification theme="warning" className="slds-m-top_small">
                <ul>
                  {Object.entries(droppedConstants).flatMap(([sobject, fields]) =>
                    Object.entries(fields).map(([field, value]) => (
                      <li key={`${sobject}-${field}`}>
                        {getObjectLabel(sobject)}: {field} was set to {value}, a record of another org. Remove it, or choose a record again
                        in the Match step.{' '}
                        <button
                          className="slds-button"
                          disabled={starting}
                          aria-label={`Remove the fixed value of ${field}`}
                          onClick={() => removeDroppedConstant(sobject, field)}
                        >
                          Remove
                        </button>
                      </li>
                    )),
                  )}
                </ul>
              </ScopedNotification>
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

          {unknownParentsKey && !isFindingParents && (
            <MigrationParentsUnknown
              reasons={unknownParentReasons}
              isAccepted={acceptedUnknown === unknownParentsKey}
              onAcceptedChange={(isAccepted) => setAcceptedUnknown(isAccepted ? unknownParentsKey : null)}
              onRetry={() => {
                retry();
                Object.keys(describeErrors).forEach(loadDescribe);
              }}
            />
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
