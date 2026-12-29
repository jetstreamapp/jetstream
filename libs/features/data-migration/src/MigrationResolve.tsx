import type { HistoryGap, MigrationRecipe, ObjectSettings, ReferencePolicy, TargetFacts } from '@jetstream/data-migration-engine';
import { applyTargetAction, getReferencePolicy } from '@jetstream/data-migration-engine';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { UiTabSection } from '@jetstream/types';
import { fireToast, Icon, ScopedNotification, Tabs } from '@jetstream/ui';
import { useEffect, useMemo, useState } from 'react';
import { countIdMapByObject } from './data/migration-registry';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { countOpenReferences, countReferences, getAttentionItems, getReferenceLabel, type AttentionItem } from './migration-attention';
import { MigrationAttention } from './MigrationAttention';
import { MigrationObjectSettings } from './MigrationObjectSettings';
import { MigrationReferences } from './MigrationReferences';
import type { MigrationRunHandle } from './useMigrationRun';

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
  onContinue: () => void;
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
  onContinue,
}: MigrationResolveProps) => {
  const { controller, references, busy, savingSettings, revision, runStage, updateRecipe, refresh, targetOrg } = migration;
  const readOnlyReason = controller?.readOnlyReason;
  const disabled = !!busy || !!readOnlyReason;
  const getTabId = (sobject: string | undefined) =>
    sobject && !controller?.plan.order.includes(sobject) && references[sobject] ? getReferenceTabId(sobject) : OBJECTS_TAB_ID;
  const [activeTabId, setActiveTabId] = useState(() => getTabId(initialSobject));
  const [focusRequest, setFocusRequest] = useState(() => (initialSobject ? { sobject: initialSobject } : null));

  /** Null while it is looked for */
  const [historyGaps, setHistoryGaps] = useState<HistoryGap[] | null>(null);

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
    setHistoryGaps(null);
    controller
      .getHistoryGaps()
      .then((gaps) => !cancelled && setHistoryGaps(gaps))
      // The review looks again before it shows anything, and says what is wrong
      .catch(() => !cancelled && setHistoryGaps([]));
    return () => {
      cancelled = true;
    };
  }, [controller, busy, revision]);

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
  const { plan } = controller;
  const attentionItems = getAttentionItems({
    recipe,
    plan,
    references,
    runningUser: targetOrg?.username ?? 'you',
    historyGaps: historyGaps ?? [],
  });
  const errorCount = attentionItems.filter(({ severity }) => severity === 'error').length;

  /** The worst of what is listed for one tab */
  function getSeverity(isInTab: (item: AttentionItem) => boolean) {
    return attentionItems.find((item) => item.severity === 'error' && isInTab(item))?.severity ?? attentionItems.find(isInTab)?.severity;
  }

  function openSettings(sobject: string) {
    setActiveTabId(getTabId(sobject));
    setFocusRequest({ sobject });
  }

  // Changes are given as a function of the recipe they are applied to, so two made in quick succession both land
  function changeObject(sobject: string, settings: Partial<ObjectSettings>) {
    updateRecipe((current) => ({ ...current, objects: { ...current.objects, [sobject]: { ...current.objects[sobject], ...settings } } }));
  }

  /**
   * An object that is added follows the answer given for the whole migration, unless it has an action of its own. When
   * nobody was asked, it has nothing to match on until the user chooses, which has to be done before the review.
   */
  async function getActionForAdded(sobject: string) {
    const { source, target } = controller?.orgs ?? {};
    const historyCounts = source && target ? await countIdMapByObject(source.orgId, target.orgId).catch(() => ({})) : {};
    const describes = await controller?.describeReference(sobject).catch(() => null);
    return (current: MigrationRecipe): MigrationRecipe => {
      const facts: TargetFacts = {
        useSameId: !!current.setup?.useSameId,
        historyCounts,
        sourceDescribes: describes?.source ? { [sobject]: describes.source } : {},
        targetDescribes: describes?.target ? { [sobject]: describes.target } : {},
      };
      return applyTargetAction(current, current.setup?.action ?? null, facts, [sobject]).recipe;
    };
  }

  async function changePolicy(sobject: string, policy: Partial<ReferencePolicy>) {
    if (policy.mode === 'bringAlong') {
      try {
        // Before the setting is saved, because another tab may have started writing
        await controller?.assertCanRead();
      } catch (ex) {
        fireToast({ type: 'error', message: getErrorMessage(ex) });
        await refresh();
        return;
      }
    }
    const addAction = policy.mode === 'bringAlong' ? await getActionForAdded(sobject) : null;
    const saved = await updateRecipe((current) => {
      const changed = {
        ...current,
        references: {
          ...current.references,
          [sobject]: { ...getReferencePolicy(current, sobject), ...current.references[sobject], ...policy },
        },
      };
      // More records are read next, with the limit of the current plan
      return addAction ? addAction({ ...changed, options: { ...changed.options, maxRecords } }) : changed;
    });
    if (saved && policy.mode === 'bringAlong') {
      // The scope grew, so the new records are read and everything they point at is resolved in turn
      await runStage('Reading records', (activeController) => activeController.extractMore());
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
          severity={getSeverity(({ sobject }) => !!sobject && plan.order.includes(sobject))}
        />
      ),
      titleText: 'Migrated objects',
      content: (
        <div>
          <p className="slds-text-color_weak slds-m-bottom_x-small">
            Objects are written in this order. Circular lookups are set at the end.
          </p>
          {plan.order.map((sobject) => (
            <MigrationObjectSettings
              key={sobject}
              migration={migration}
              sobject={sobject}
              disabled={disabled}
              hasStartedWriting={hasStartedWriting}
              focusRequest={focusRequest?.sobject === sobject ? focusRequest : null}
              historyGap={historyGaps?.find((gap) => gap.sobject === sobject)}
              onInsertRest={(gap) => runStage('Saving', (activeController) => activeController.confirmInserts(gap))}
              onChange={changeObject}
            />
          ))}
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
            severity={getSeverity((item) => item.sobject === sobject && !plan.order.includes(sobject))}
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
            onPolicyChange={changePolicy}
            onUsersChange={changeUsers}
          />
        ),
      };
    }),
  ];

  return (
    <div className="slds-p-around_medium" data-testid="migration-resolve">
      {hasStartedWriting && (
        <ScopedNotification theme="info" className="slds-m-bottom_small">
          Some records have already been written. Changes only apply to the remaining records.
        </ScopedNotification>
      )}
      <MigrationAttention items={attentionItems} onOpen={openSettings} />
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
      <HeaderActionsPortal container={headerActions}>
        {hasStartedWriting && (
          <button className="slds-button slds-button_neutral" disabled={!!busy} onClick={onShowResults}>
            Back to results
          </button>
        )}
        <button
          className="slds-button slds-button_neutral"
          disabled={disabled}
          title={readOnlyReason ?? 'Search the target org again, for example after adding missing users or records'}
          onClick={() => runStage('Matching records', (activeController) => activeController.resolve())}
        >
          <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
          Refresh matches
        </button>
        <button
          className="slds-button slds-button_brand"
          disabled={disabled || savingSettings || errorCount > 0 || !historyGaps}
          title={
            readOnlyReason ??
            (errorCount > 0
              ? `Fix ${errorCount} ${errorCount === 1 ? 'error' : 'errors'} under Needs attention to continue`
              : savingSettings
                ? 'Saving changes'
                : !historyGaps
                  ? 'Looking for records that were migrated before'
                  : undefined)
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
