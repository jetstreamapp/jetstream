import type { HistoryGap, MigrationRecipe, ObjectSettings, ReferencePolicy, TargetFacts } from '@jetstream/data-migration-engine';
import {
  applyTargetAction,
  forgetDroppedConstant,
  getObjectSettings,
  getReferencePolicy,
  getStoredMatchProblems,
  getUnreadObjects,
} from '@jetstream/data-migration-engine';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { UiTabSection } from '@jetstream/types';
import { fireToast, Icon, ScopedNotification, Tabs } from '@jetstream/ui';
import { useEffect, useMemo, useState } from 'react';
import { countIdMapByObject } from './data/migration-registry';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import {
  countOpenReferences,
  countReferences,
  getAddedProblems,
  getAttentionItems,
  getContinueState,
  getReferenceLabel,
  type AttentionItem,
} from './migration-attention';
import { countBlockedLookups, getNeededReferences } from './migration-object-row';
import { describeAddedAction, getNotUniqueMessage } from './migration-target-action';
import { sumCounts } from './migration-ui-utils';
import { MigrationAttention } from './MigrationAttention';
import { MigrationFieldFixModal, type FieldToFix } from './MigrationFieldFixModal';
import { MigrationObjectTable } from './MigrationObjectTable';
import { MigrationReferences } from './MigrationReferences';
import { useLookupUses } from './useLookupUses';
import type { MigrationRunHandle } from './useMigrationRun';
import { useStepFocus } from './useStepFocus';

const OBJECTS_TAB_ID = 'objects';
const getReferenceTabId = (sobject: string) => `reference-${sobject}`;

interface MigrationResolveProps {
  migration: MigrationRunHandle;
  headerActions: HTMLElement | null;
  /** Some records were written, so what was read is fixed and only the rest follows a change of settings */
  hasStartedWriting: boolean;
  /** The record limit of the current plan, for the records of an object that is added */
  maxRecords: number;
  /** Opens at the settings of this object, or at the tab of a lookup object */
  initialSobject?: string;
  onShowResults: () => void;
  /** Left out when the selection cannot be edited */
  onEditSelection?: () => void;
  onContinue: () => void;
}

const withPolicy = (recipe: MigrationRecipe, sobject: string, policy: Partial<ReferencePolicy>): MigrationRecipe => ({
  ...recipe,
  references: { ...recipe.references, [sobject]: { ...getReferencePolicy(recipe, sobject), ...recipe.references[sobject], ...policy } },
});

interface FocusRequest {
  sobject: string;
  opens: NonNullable<AttentionItem['opens']>;
}

interface CheckedHistory {
  controller: MigrationRunHandle['controller'];
  revision: number;
  attempt: number;
  gaps: HistoryGap[];
  /** Why the history could not be looked at, so nothing is known about gaps */
  error: string | null;
}

interface TabTitleProps {
  title: string;
  status: string;
  severity?: AttentionItem['severity'];
}

const TabTitle = ({ title, status, severity }: TabTitleProps) => (
  <span>
    {title}
    {severity && (
      <Icon
        type="utility"
        icon={severity}
        description={severity === 'error' ? 'Error' : 'Needs attention'}
        className={`slds-icon slds-icon_xx-small slds-m-left_xx-small slds-icon-text-${severity}`}
        omitContainer
      />
    )}
    <span className="slds-text-color_weak slds-text-body_small slds-show">{status}</span>
  </span>
);

/**
 * Step 3, after the records are read. The user decides how each object is written and what happens to every lookup
 * that points outside the migration. Nothing here writes to the target org.
 */
export const MigrationResolve = ({
  migration,
  headerActions,
  hasStartedWriting,
  maxRecords,
  initialSobject,
  onShowResults,
  onEditSelection,
  onContinue,
}: MigrationResolveProps) => {
  const { controller, run, references, busy, savingSettings, revision, runStage, updateRecipe, refresh, sourceOrg, targetOrg } = migration;
  const readOnlyReason = controller?.readOnlyReason;
  const disabled = !!busy || !!readOnlyReason;
  const { headingRef } = useStepFocus();
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(() => {
    if (!initialSobject) {
      return null;
    }
    const isLookupOnly = !controller?.plan.order.includes(initialSobject) && !!references[initialSobject];
    return { sobject: initialSobject, opens: isLookupOnly ? 'lookups' : 'object' };
  });
  const [activeTabId, setActiveTabId] = useState(() =>
    focusRequest?.opens === 'lookups' ? getReferenceTabId(focusRequest.sobject) : OBJECTS_TAB_ID,
  );
  // Kept here, so that rows stay open when their data is read again or another tab is shown
  const [expandedObjects, setExpandedObjects] = useState<Set<string>>(() => {
    const order = controller?.plan.order ?? [];
    return new Set([...(order.length === 1 ? order : []), ...(focusRequest?.opens === 'object' ? [focusRequest.sobject] : [])]);
  });

  const [fieldToFix, setFieldToFix] = useState<FieldToFix | null>(null);
  const [checkedHistory, setCheckedHistory] = useState<CheckedHistory | null>(null);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const { uses: lookupUses, isCurrent: areUsesCurrent } = useLookupUses(migration);
  // What was found before stays in view while it is looked for again
  const isCheckingHistory =
    checkedHistory?.controller !== controller || checkedHistory?.revision !== revision || checkedHistory?.attempt !== historyAttempt;
  const historyGaps = (checkedHistory?.gaps ?? []).filter(({ sobject }) => controller?.plan.objects[sobject]);

  const recipe = controller?.recipe;

  // Values of a field that was excluded or masked do not wait for the next step. Also continues where that was cut off.
  useEffect(() => {
    if (!controller || busy) {
      return;
    }
    let cancelled = false;
    controller
      .hasStoredFieldChanges()
      .then((hasChanges) => {
        if (hasChanges && !cancelled) {
          runStage('Updating stored records', (activeController) => activeController.applyStoredFieldChanges());
        }
      })
      // Every later step starts with the same work and reports what is wrong
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // Only when the settings change: after a failure the user decides when to try again
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller]);

  // Read again after every change of the settings and of the records
  useEffect(() => {
    if (!controller || busy) {
      return;
    }
    let cancelled = false;
    controller
      .getHistoryGaps()
      .then((gaps) => ({ gaps, error: null }))
      .catch((ex) => ({ gaps: [], error: getErrorMessage(ex) }))
      .then((result) => !cancelled && setCheckedHistory({ controller, revision, attempt: historyAttempt, ...result }));
    return () => {
      cancelled = true;
    };
  }, [controller, busy, revision, historyAttempt]);

  const referenceObjects = useMemo(() => {
    if (!recipe) {
      return [];
    }
    const needsAttention = (sobject: string) => Number(countOpenReferences(recipe, sobject, references[sobject]) > 0);
    return Object.keys(references).sort(
      (objectA, objectB) =>
        needsAttention(objectB) - needsAttention(objectA) ||
        Number(objectB === 'User') - Number(objectA === 'User') ||
        objectA.localeCompare(objectB),
    );
  }, [recipe, references]);

  if (!controller || !recipe) {
    return null;
  }
  const { plan, describes } = controller;
  const storedProblems = run ? getStoredMatchProblems(plan, run) : [];
  const notUnique = Object.fromEntries(
    plan.order.flatMap((sobject) => {
      const message = getNotUniqueMessage(plan.objects[sobject].settings, describes.target[sobject]);
      return message ? [[sobject, message]] : [];
    }),
  );
  const neededReferences = areUsesCurrent ? getNeededReferences(recipe, plan.objects, lookupUses) : null;
  const blockedLookups = areUsesCurrent
    ? Object.fromEntries(
        Object.keys(references).map((sobject) => [sobject, countBlockedLookups(recipe, plan.objects, lookupUses, sobject)]),
      )
    : {};
  // Nothing is read any more once records were written
  const unreadObjects = run && !hasStartedWriting ? getUnreadObjects(recipe, run, references) : [];
  // The same ones that stop the engine from reading. How records are matched can still be chosen afterwards.
  const hasReadErrors = plan.problems.some(({ severity, code }) => severity === 'error' && code !== 'MATCH_KEY_MISSING');
  const attentionItems = getAttentionItems({
    recipe,
    plan,
    references,
    runningUser: targetOrg?.username ?? 'you',
    historyGaps,
    missingIds: run?.extract?.missingIds,
    historyError: checkedHistory?.error ?? null,
    storedProblems,
    notUnique,
    neededReferences,
    blockedLookups,
    unreadObjects,
    canRead: !!sourceOrg,
  });
  const continueState = getContinueState({ items: attentionItems, readOnlyReason, busy, isSaving: savingSettings, isCheckingHistory });
  const { errors, waitingFor, canContinue } = continueState;

  /** The worst of what is listed for one tab */
  function getSeverity(isInTab: (item: AttentionItem) => boolean) {
    return attentionItems.find((item) => item.severity === 'error' && isInTab(item))?.severity ?? attentionItems.find(isInTab)?.severity;
  }

  function open(request: FocusRequest) {
    setActiveTabId(request.opens === 'lookups' ? getReferenceTabId(request.sobject) : OBJECTS_TAB_ID);
    if (request.opens === 'object') {
      setExpandedObjects((current) => new Set(current).add(request.sobject));
    }
    setFocusRequest(request);
  }

  function toggleObject(sobject: string) {
    setExpandedObjects((current) => {
      const next = new Set(current);
      if (!next.delete(sobject)) {
        next.add(sobject);
      }
      return next;
    });
  }

  // Changes are given as a function of the recipe they are applied to, so two made in quick succession both land
  function changeObject(sobject: string, settings: Partial<ObjectSettings>) {
    updateRecipe((current) => ({ ...current, objects: { ...current.objects, [sobject]: { ...current.objects[sobject], ...settings } } }));
  }

  /**
   * An object that is added follows the answer given for the whole migration, unless it has an action of its own. When
   * nobody was asked, it has nothing to match on until the user chooses, which has to be done before the review.
   */
  async function getAppliedToAdded(sobject: string) {
    const { source, target } = controller?.orgs ?? {};
    const historyCounts = source && target ? await countIdMapByObject(source.orgId, target.orgId).catch(() => ({})) : {};
    const describes = await controller?.describeReference(sobject).catch(() => null);
    return (current: MigrationRecipe) => {
      const facts: TargetFacts = {
        useSameId: !!current.setup?.useSameId,
        historyCounts,
        sourceDescribes: describes?.source ? { [sobject]: describes.source } : {},
        targetDescribes: describes?.target ? { [sobject]: describes.target } : {},
      };
      return applyTargetAction(current, current.setup?.action ?? null, facts, [sobject]);
    };
  }

  /** What would be done with the records of an object that is not added yet */
  async function describeAdding(sobject: string, found: number) {
    const applyAction = await getAppliedToAdded(sobject);
    const { recipe: changed, statuses } = applyAction(withPolicy(recipe as MigrationRecipe, sobject, { mode: 'bringAlong' }));
    return describeAddedAction(getObjectSettings(changed, sobject), statuses[sobject], found);
  }

  /** Checks that the records can be read with an object added, because a setting that is saved is not taken back */
  async function getChangeForAdded(change: (current: MigrationRecipe) => MigrationRecipe, sobject: string, current: MigrationRecipe) {
    try {
      // Another tab may have started writing
      await controller?.assertCanRead();
      const applyAction = await getAppliedToAdded(sobject);
      const addObject = (before: MigrationRecipe) => {
        const changed = change(before);
        // More records are read next, with the limit of the current plan
        return applyAction({ ...changed, options: { ...changed.options, maxRecords } }).recipe;
      };
      const problems = (await controller?.getReadProblems(addObject(current))) ?? [];
      if (problems.length) {
        throw new Error(`${getReferenceLabel(sobject)} was not added, because the records could not be read. ${problems[0].message}`);
      }
      return addObject;
    } catch (ex) {
      fireToast({ type: 'error', message: getErrorMessage(ex) });
      await refresh();
      return null;
    }
  }

  /** Why the records of one more object cannot be added right now */
  function getAddDisabledReason(toAdd: number) {
    if (hasReadErrors) {
      return 'Fix the other errors first. Until then no records can be read.';
    }
    const selected = Object.values(migration.records).reduce((total, counts) => total + sumCounts(counts), 0);
    return selected + toAdd > maxRecords
      ? `${selected.toLocaleString()} records are selected already, and ${toAdd.toLocaleString()} more is over the limit of ${maxRecords.toLocaleString()} records per migration.`
      : null;
  }

  function removeDroppedConstant({ sobject, field }: { sobject: string; field: string }) {
    updateRecipe((current) => ({
      ...current,
      setup: { ...current.setup, droppedConstants: forgetDroppedConstant(current.setup?.droppedConstants, sobject, field) },
    }));
  }

  /** The scope grew, so the new records are read and everything they point at is resolved in turn */
  const readAdded = () => runStage('Reading records', (activeController) => activeController.extractMore());

  async function changePolicy(sobject: string, policy: Partial<ReferencePolicy>) {
    const setPolicy = (current: MigrationRecipe) => withPolicy(current, sobject, policy);
    const change = policy.mode === 'bringAlong' && recipe ? await getChangeForAdded(setPolicy, sobject, recipe) : setPolicy;
    if (!change) {
      return;
    }
    const saved = await updateRecipe(change);
    if (saved && policy.mode === 'bringAlong') {
      if (!(await readAdded())) {
        fireToast({ type: 'error', message: `${getReferenceLabel(sobject)} was added to the migration, but its records were not read.` });
      }
    } else if (saved && policy.matchFields) {
      await runStage('Matching records', (activeController) => activeController.resolve([sobject]));
    }
  }

  function changeUsers(users: Partial<MigrationRecipe['users']>) {
    updateRecipe((current) => ({ ...current, users: { ...current.users, ...users } }));
  }

  const tabs: UiTabSection[] = [
    {
      id: OBJECTS_TAB_ID,
      title: (
        <TabTitle
          title="Migrated objects"
          status={`${plan.order.length} ${plan.order.length === 1 ? 'object' : 'objects'}`}
          severity={getSeverity(({ opens }) => opens === 'object')}
        />
      ),
      titleText: 'Migrated objects',
      content: (
        <div>
          <p className="slds-text-color_weak slds-m-bottom_x-small">
            Objects are written in this order. Circular lookups are set at the end.
          </p>
          <MigrationObjectTable
            migration={migration}
            disabled={disabled}
            hasStartedWriting={hasStartedWriting}
            expandedObjects={expandedObjects}
            focusRequest={focusRequest?.opens === 'object' ? focusRequest : null}
            historyGaps={historyGaps}
            problems={[...getAddedProblems(plan.problems, storedProblems), ...plan.problems]}
            notUnique={notUnique}
            lookupUses={lookupUses}
            onToggle={toggleObject}
            onChange={changeObject}
            onOpenLookups={(sobject) => open({ sobject, opens: 'lookups' })}
          />
        </div>
      ),
    },
    ...referenceObjects.map((sobject): UiTabSection => {
      const open = countOpenReferences(recipe, sobject, references[sobject]);
      const total = countReferences(references[sobject]);
      const title = `${getReferenceLabel(sobject)} lookups`;
      return {
        id: getReferenceTabId(sobject),
        title: (
          <TabTitle
            title={title}
            status={open ? `${open.toLocaleString()} of ${total.toLocaleString()} not found` : `${total.toLocaleString()} found`}
            severity={getSeverity((item) => item.sobject === sobject && item.opens === 'lookups')}
          />
        ),
        titleText: title,
        content: (
          <MigrationReferences
            // The tabs render in one place, so without a key the selected rows and chosen record carry over between objects
            key={sobject}
            migration={migration}
            sobject={sobject}
            disabled={disabled}
            hasStartedWriting={hasStartedWriting}
            focusRequest={focusRequest?.opens === 'lookups' && focusRequest.sobject === sobject ? focusRequest : null}
            neededReferences={neededReferences}
            addDisabledReason={getAddDisabledReason(total)}
            onDescribeAdding={(found) => describeAdding(sobject, found)}
            onPolicyChange={changePolicy}
            onUsersChange={changeUsers}
          />
        ),
      };
    }),
  ];

  return (
    <div className="slds-p-around_medium" data-testid="migration-resolve">
      <h2 ref={headingRef} tabIndex={-1} className="slds-assistive-text">
        Match and configure
      </h2>
      {hasStartedWriting && (
        <ScopedNotification theme="info" className="slds-m-bottom_small">
          Some records have already been written. Changes only apply to the remaining records.
        </ScopedNotification>
      )}
      <MigrationAttention
        state={continueState}
        disabled={disabled}
        onOpen={({ sobject, opens, droppedConstant }) => {
          if (droppedConstant) {
            setFieldToFix(droppedConstant);
          } else if (sobject && opens) {
            open({ sobject, opens });
          }
        }}
        onInsertRest={(gap) => runStage('Saving', (activeController) => activeController.confirmInserts(gap))}
        onMatchSameId={(sobject) => changeObject(sobject, { matchKeys: [{ kind: 'sameId' }] })}
        onRemoveConstant={removeDroppedConstant}
        onEditSelection={onEditSelection}
        onReadNow={sourceOrg ? readAdded : undefined}
        onRetryHistory={() => setHistoryAttempt((attempt) => attempt + 1)}
      />
      <Tabs
        position="vertical"
        tabs={tabs}
        // A tab goes away when its object is added to the migration, which would leave an empty panel behind
        initialActiveId={tabs.some(({ id }) => id === activeTabId) ? activeTabId : OBJECTS_TAB_ID}
        onChange={(tabId) => {
          setActiveTabId(tabId);
          setFocusRequest(null);
        }}
      />
      {fieldToFix && <MigrationFieldFixModal {...fieldToFix} migration={migration} onClose={() => setFieldToFix(null)} />}
      <HeaderActionsPortal container={headerActions}>
        {hasStartedWriting && (
          <button className="slds-button slds-button_neutral" disabled={!!busy} onClick={onShowResults}>
            Back to results
          </button>
        )}
        <button
          className="slds-button slds-button_neutral"
          // Started while a setting is saved, it would keep what comes after that from starting
          disabled={disabled || savingSettings}
          title={readOnlyReason ?? 'Search the target org again, for example after adding missing users or records'}
          onClick={() => runStage('Matching records', (activeController) => activeController.resolve())}
        >
          <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
          Refresh matches
        </button>
        <button
          className="slds-button slds-button_brand"
          disabled={!canContinue}
          title={
            readOnlyReason ??
            (errors.length
              ? `Fix ${errors.length} ${errors.length === 1 ? 'error' : 'errors'} listed under Fix to continue`
              : (waitingFor ?? undefined))
          }
          onClick={onContinue}
        >
          Continue to review
          <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" omitContainer />
        </button>
      </HeaderActionsPortal>
    </div>
  );
};
