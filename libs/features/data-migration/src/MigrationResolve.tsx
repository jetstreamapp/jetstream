import type { MigrationRecipe, ObjectSettings, ReferencePolicy } from '@jetstream/data-migration-engine';
import { getReferencePolicy } from '@jetstream/data-migration-engine';
import type { UiTabSection } from '@jetstream/types';
import { Icon, ScopedNotification, Tabs } from '@jetstream/ui';
import { useMemo, useState } from 'react';
import { countIdMap } from './data/migration-registry';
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
  initialSobject,
  onShowResults,
  onContinue,
}: MigrationResolveProps) => {
  const { controller, references, busy, savingSettings, runStage, updateRecipe, targetOrg } = migration;
  const disabled = !!busy;
  const getTabId = (sobject: string | undefined) =>
    sobject && !controller?.plan.order.includes(sobject) && references[sobject] ? getReferenceTabId(sobject) : OBJECTS_TAB_ID;
  const [activeTabId, setActiveTabId] = useState(() => getTabId(initialSobject));
  const [focusRequest, setFocusRequest] = useState(() => (initialSobject ? { sobject: initialSobject } : null));

  const recipe = controller?.recipe;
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
  const attentionItems = getAttentionItems({ recipe, plan, references, runningUser: targetOrg?.username ?? 'you' });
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

  async function changePolicy(sobject: string, policy: Partial<ReferencePolicy>) {
    // Creating records that an earlier migration already brought over would make duplicates
    const { source, target } = controller?.orgs ?? {};
    const remembered = policy.mode === 'bringAlong' && source && target ? await countIdMap(source.orgId, target.orgId).catch(() => 0) : 0;
    const saved = await updateRecipe((current) => ({
      ...current,
      ...(remembered && !current.objects[sobject]?.writeMode
        ? {
            objects: {
              ...current.objects,
              [sobject]: { ...current.objects[sobject], writeMode: 'upsert' as const, matchKeys: [{ kind: 'previousRun' as const }] },
            },
          }
        : {}),
      references: {
        ...current.references,
        [sobject]: { ...getReferencePolicy(current, sobject), ...current.references[sobject], ...policy },
      },
    }));
    if (saved && policy.mode === 'bringAlong') {
      // The scope grew, so the new records are read and everything they point at is resolved in turn
      await runStage('Reading records', (activeController) => activeController.extractMore());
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
              focusRequest={focusRequest?.sobject === sobject ? focusRequest : null}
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
          <button className="slds-button slds-button_neutral" disabled={disabled} onClick={onShowResults}>
            Back to results
          </button>
        )}
        <button
          className="slds-button slds-button_neutral"
          disabled={disabled}
          title="Search the target org again, for example after adding missing users or records"
          onClick={() => runStage('Matching records', (activeController) => activeController.resolve())}
        >
          <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
          Refresh matches
        </button>
        <button
          className="slds-button slds-button_brand"
          disabled={disabled || savingSettings || errorCount > 0}
          title={
            errorCount > 0
              ? `Fix ${errorCount} ${errorCount === 1 ? 'error' : 'errors'} under Needs attention to continue`
              : savingSettings
                ? 'Saving changes'
                : undefined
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
