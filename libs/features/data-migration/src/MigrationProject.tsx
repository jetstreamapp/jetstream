import type { MigrationRecipe } from '@jetstream/data-migration-engine';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { getErrorMessage } from '@jetstream/shared/utils';
import {
  ConfirmationModalPromise,
  fireToast,
  Grid,
  Icon,
  NotSeeingRecentMetadataPopover,
  ScopedNotification,
  Spinner,
} from '@jetstream/ui';
import { ConfirmPageChange, OrgLabelBadge } from '@jetstream/ui-core';
import { applicationCookieState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { saveRecipe } from './data/migration-registry';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { HeaderMoreMenu, type HeaderMoreMenuItem } from './HeaderMoreMenu';
import { preparePackageDownload, prepareResultsDownload } from './migration-downloads';
import { describeReadProgress, RECORD_STATE_LABELS, REFRESH_METADATA_MESSAGES, sumCounts } from './migration-ui-utils';
import { MigrationResolve } from './MigrationResolve';
import { MigrationReview } from './MigrationReview';
import { MigrationRun } from './MigrationRun';
import { MigrationStepIndicator, type MigrationStep } from './MigrationStepIndicator';
import { useMigrationDownload } from './useMigrationDownload';
import { useMigrationRun } from './useMigrationRun';

type ProjectStep = 'read' | 'resolve' | 'review' | 'run';

/** These sit before the buttons of the step itself, whichever order React happens to mount the two groups in */
const LEADING_BUTTON_STYLE = { order: -1 };

/** What step 1 is opened with, to read other records */
interface EditSelection {
  recipe: MigrationRecipe;
  sourceOrgUniqueId: string;
  targetOrgUniqueId: string;
  /** The migration to delete once the new one is created */
  replacesRunId?: string;
}

interface MigrationProjectProps {
  runId: string;
  headerActions: HTMLElement | null;
  headerStatus: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  canDelete: boolean;
  deleteDeniedReason?: string;
  /** The record limit after an upgrade. Null when the plan already has it. */
  upgradeMaxRecords: number | null;
  onClose: () => void;
  /** Opens step 1 with the choices of this migration */
  onEditSelection: (selection: EditSelection) => void;
}

/** One migration, from the moment its scope is fixed. Which screen shows follows from how far the run has got. */
export const MigrationProject = ({
  runId,
  headerActions,
  headerStatus,
  canWrite,
  writeDeniedReason,
  canDelete,
  deleteDeniedReason,
  upgradeMaxRecords,
  onClose,
  onEditSelection,
}: MigrationProjectProps) => {
  const migration = useMigrationRun(runId);
  const { defaultApiVersion } = useAtomValue(applicationCookieState);
  const {
    loading,
    openError,
    run,
    records,
    summary,
    busy,
    progress,
    error,
    sourceOrg,
    targetOrg,
    sourceDisconnected,
    controller,
    db,
    savingSettings,
    runStage,
    pause,
    reloadMetadata,
  } = migration;
  const { openDownload, preparing, downloadModal } = useMigrationDownload(targetOrg);
  const [requestedStep, setRequestedStep] = useState<ProjectStep | null>(null);
  /** The object whose settings step 3 opens at */
  const [settingsSobject, setSettingsSobject] = useState<string | undefined>(undefined);
  // Saving again from the same migration updates the recipe it saved before instead of adding another
  const savedRecipeId = useRef<string | undefined>(undefined);
  const autoStarted = useRef(false);

  const hasStartedWriting = !!run && ['loading', 'loaded', 'undoing', 'undone'].includes(run.phase);
  const isRead = !!run && run.extract.done && run.phase !== 'extracting' && run.phase !== 'resolving' && run.phase !== 'new';
  const isUndone = run?.phase === 'undoing' || run?.phase === 'undone';
  // Settings can be changed again after writing started, so a failure can be fixed and retried. Undoing ends that.
  const step: ProjectStep = hasStartedWriting
    ? isUndone
      ? 'run'
      : (requestedStep ?? 'run')
    : !isRead
      ? 'read'
      : (requestedStep ?? 'resolve');
  // The records of a package are fixed, and nothing can be read from an org that is not connected
  const canEditSelection = !hasStartedWriting && !!sourceOrg && !!controller;
  const earlierSteps: MigrationStep[] =
    step === 'review' ? ['resolve'] : step === 'run' && hasStartedWriting && !isUndone ? ['resolve', 'review'] : [];
  const reachableSteps: MigrationStep[] = busy
    ? []
    : [...(canEditSelection && canWrite && !savingSettings ? (['scope'] as const) : []), ...earlierSteps];

  const read = () => runStage('Reading records', (controller) => controller.extract());

  // A new migration starts reading on its own; one that stopped part way waits for the user
  useEffect(() => {
    if (!loading && run?.phase === 'new' && run.status === 'idle' && sourceOrg && !autoStarted.current) {
      autoStarted.current = true;
      read();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, run?.phase, run?.status, sourceOrg]);

  if (loading) {
    return <Spinner />;
  }
  if (openError || !run || !targetOrg) {
    return (
      <div className="slds-p-around_medium">
        <ScopedNotification theme="error">{openError ?? 'This migration could not be opened.'}</ScopedNotification>
        <button className="slds-button slds-button_neutral slds-m-top_small" onClick={onClose}>
          All migrations
        </button>
      </div>
    );
  }

  function openSettings(sobject?: string) {
    setSettingsSobject(sobject);
    setRequestedStep('resolve');
  }

  /** Target records the user selected for lookups, and decisions made for records. Both belong to what was read. */
  async function countManualMatches() {
    let count = 0;
    await db?.iterateReferences({}, async (references) => {
      count += references.filter(({ method }) => method === 'override').length;
    });
    await db?.iterateRecords({ states: ['pending', 'skipped'] }, async (rows) => {
      count += rows.filter(({ decision }) => !!decision).length;
    });
    return count;
  }

  /** Nothing was written yet, so the new selection takes the place of this migration */
  async function editSelection() {
    if (!controller || !sourceOrg || !targetOrg) {
      return;
    }
    const manualMatches = await countManualMatches();
    const confirmed =
      manualMatches === 0 ||
      (await ConfirmationModalPromise({
        header: 'Edit selection?',
        content: `Records are read again. ${manualMatches.toLocaleString()} ${manualMatches === 1 ? 'match or decision' : 'matches and decisions'} you made by hand will be lost.`,
        confirm: 'Edit selection',
      }));
    if (confirmed) {
      onEditSelection({
        recipe: controller.recipe,
        sourceOrgUniqueId: sourceOrg.uniqueId,
        targetOrgUniqueId: targetOrg.uniqueId,
        replacesRunId: runId,
      });
    }
  }

  /** The records this migration created stay where they are, so a new one could create them a second time */
  async function duplicateMigration() {
    if (!controller || !sourceOrg || !targetOrg) {
      return;
    }
    const written = Object.values(records).reduce((total, counts) => total + sumCounts(counts, ['created', 'updated']), 0);
    const confirmed =
      isUndone ||
      written === 0 ||
      (await ConfirmationModalPromise({
        header: 'Duplicate migration?',
        content: `${written.toLocaleString()} records written by this migration stay in the target org. To avoid duplicates, undo this migration first or match on previously migrated records.`,
        confirm: 'Duplicate',
      }));
    if (confirmed) {
      onEditSelection({ recipe: controller.recipe, sourceOrgUniqueId: sourceOrg.uniqueId, targetOrgUniqueId: targetOrg.uniqueId });
    }
  }

  async function saveAsRecipe() {
    if (!controller) {
      return;
    }
    try {
      const isUpdate = !!savedRecipeId.current;
      const { id, name } = await saveRecipe(controller.recipe, savedRecipeId.current);
      savedRecipeId.current = id;
      fireToast({ type: 'success', message: isUpdate ? `Recipe "${name}" updated.` : `Recipe "${name}" saved.` });
    } catch (ex) {
      fireToast({ type: 'error', message: getErrorMessage(ex) });
    }
  }

  // Reading on would stop at the same point again
  const mustEditSelection =
    step === 'read' &&
    canEditSelection &&
    (run.messageCode === 'RECORD_LIMIT' || !!controller?.plan.problems.some(({ severity }) => severity === 'error'));
  // The error of this visit, or the one a stopped read left behind
  const readError = error ?? (run.status === 'failed' ? run.message : null);
  const readNextStep = mustEditSelection
    ? 'Edit the selection to continue.'
    : sourceOrg
      ? 'Records read so far are saved.'
      : sourceDisconnected
        ? `Reconnect ${summary?.sourceOrgLabel ?? 'the source org'} to continue.`
        : 'The package was not loaded completely. Load it again from the list of migrations.';

  // An export made while a setting is being saved would still follow the old one
  const exportState = {
    disabled: savingSettings || preparing,
    title: savingSettings ? 'Saving changes' : preparing ? 'Preparing the download' : undefined,
  };
  const moreItems: HeaderMoreMenuItem[] = [
    ...(hasStartedWriting && sourceOrg && controller
      ? [
          {
            id: 'duplicate',
            label: 'Duplicate migration',
            icon: 'copy' as const,
            disabled: !canWrite || savingSettings,
            title: canWrite ? 'New migration with the same selection and settings' : writeDeniedReason,
            onClick: duplicateMigration,
          },
        ]
      : []),
    ...(controller
      ? [
          {
            id: 'recipe',
            label: 'Save as recipe',
            icon: 'save' as const,
            disabled: savingSettings,
            title: savingSettings ? 'Saving changes' : 'Selection and settings, without records',
            onClick: saveAsRecipe,
          },
        ]
      : []),
    ...(controller && step !== 'read'
      ? [
          {
            id: 'package',
            label: 'Download package',
            icon: 'download' as const,
            ...exportState,
            title: exportState.title ?? 'Records and settings as CSV files you can edit and load into any org',
            onClick: () => openDownload(() => preparePackageDownload(controller, run.name)),
          },
        ]
      : []),
    ...(controller && hasStartedWriting
      ? [
          {
            id: 'results',
            label: 'Download results',
            icon: 'download' as const,
            ...exportState,
            title: exportState.title ?? 'The status of every record',
            onClick: () => {
              const total = Object.values(records).reduce((sum, counts) => sum + sumCounts(counts), 0);
              return openDownload(() => prepareResultsDownload(controller, run.name, total, RECORD_STATE_LABELS));
            },
          },
        ]
      : []),
  ];

  return (
    <>
      <MigrationStepIndicator
        container={headerStatus}
        step={step}
        reachableSteps={reachableSteps}
        onStepChange={(nextStep) => {
          if (nextStep === 'scope') {
            editSelection();
          } else if (nextStep === 'resolve') {
            openSettings();
          } else if (nextStep === 'review') {
            setRequestedStep('review');
          }
        }}
        leading={
          // Fields and objects only matter while choosing what is copied and how it is matched
          step === 'resolve' && (
            <NotSeeingRecentMetadataPopover
              header="Missing objects or fields?"
              label="Not seeing recent objects or fields?"
              refreshButtonLabel="Reload objects and fields"
              org={targetOrg}
              viewInSalesforceSetup={{
                label: 'View objects in the target org',
                title: 'View objects in the target org',
                link: '/lightning/setup/ObjectManager/home',
              }}
              disabled={!!busy}
              messages={REFRESH_METADATA_MESSAGES}
              onReload={reloadMetadata}
            />
          )
        }
      />
      {/* What every step offers. The steps add their own actions after these. */}
      <HeaderActionsPortal container={headerActions}>
        {!busy && (
          <>
            <button
              className="slds-button slds-button_neutral collapsible-button collapsible-button-xl"
              style={LEADING_BUTTON_STYLE}
              title="Back to the list of migrations"
              onClick={onClose}
            >
              <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
              <span>All migrations</span>
            </button>
            {canEditSelection && !mustEditSelection && (
              <button
                className="slds-button slds-button_neutral"
                style={LEADING_BUTTON_STYLE}
                disabled={!canWrite || savingSettings}
                title={canWrite ? 'Change what is read. Records are read again.' : writeDeniedReason}
                onClick={editSelection}
              >
                Edit selection
              </button>
            )}
            <span style={LEADING_BUTTON_STYLE}>
              <HeaderMoreMenu items={moreItems} />
            </span>
          </>
        )}
      </HeaderActionsPortal>
      {downloadModal}
      <Grid className="slds-p-horizontal_medium slds-p-top_small" verticalAlign="center" wrap>
        <span className="slds-text-heading_small slds-m-right_small">{run.name}</span>
        {sourceOrg ? (
          <OrgLabelBadge org={sourceOrg} />
        ) : (
          <span className="slds-badge">{summary?.sourceOrgLabel ? `${summary.sourceOrgLabel} (not connected)` : 'From a package'}</span>
        )}
        <Icon
          type="utility"
          icon="forward"
          className="slds-icon slds-icon_xx-small slds-icon-text-default"
          description="to"
          omitContainer
        />
        <OrgLabelBadge org={targetOrg} />
      </Grid>

      {sourceDisconnected && step !== 'read' && (
        <ScopedNotification theme="info" className="slds-m-horizontal_medium slds-m-top_small">
          The source org is not connected. The records already read can still be migrated.
        </ScopedNotification>
      )}

      {(step === 'resolve' || step === 'review') && <ConfirmPageChange actionInProgress={!!busy} />}
      {(step === 'resolve' || step === 'review') && busy && (
        <>
          <p className="slds-text-color_weak slds-p-horizontal_medium slds-m-top_x-small" aria-live="polite">
            {[
              busy,
              progress?.sobject ? (controller?.plan.objects[progress.sobject]?.label ?? progress.sobject) : '',
              progress?.done ? progress.done.toLocaleString() : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <HeaderActionsPortal container={headerActions}>
            <button className="slds-button slds-button_neutral" style={LEADING_BUTTON_STYLE} onClick={pause}>
              Stop
            </button>
          </HeaderActionsPortal>
        </>
      )}
      {step === 'read' && (
        <div className="slds-p-around_medium" data-testid="migration-read">
          <ConfirmPageChange actionInProgress={!!busy} />
          {!busy && readError && (
            <ScopedNotification theme="error" className="slds-m-bottom_small">
              {readError}
              {run.messageCode === 'RECORD_LIMIT' && upgradeMaxRecords && (
                <>
                  {' '}
                  <Link to={APP_ROUTES.BILLING.ROUTE}>Upgrade</Link> for up to {upgradeMaxRecords.toLocaleString()} records.
                </>
              )}
            </ScopedNotification>
          )}
          <h3 className="slds-text-heading_small">{busy ? 'Reading records' : readError ? 'Reading stopped' : 'Reading paused'}</h3>
          <p className="slds-text-color_weak" aria-live="polite">
            {busy ? describeReadProgress(progress, (sobject) => controller?.plan.objects[sobject]?.label ?? sobject) : readNextStep}
          </p>
          {Object.keys(records).length > 0 && (
            <table
              className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_small"
              style={{ maxWidth: '32rem' }}
              data-testid="migration-read-table"
            >
              <thead>
                <tr>
                  <th scope="col">Object</th>
                  <th scope="col" className="slds-text-align_right">
                    Records read
                  </th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(records).map(([sobject, counts]) => (
                  <tr key={sobject}>
                    <th scope="row">{controller?.plan.objects[sobject]?.label ?? sobject}</th>
                    <td className="slds-text-align_right">{sumCounts(counts).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="slds-text-color_weak slds-m-top_small">
            Records are stored on this device. Nothing has been written to the target org.
          </p>
          <HeaderActionsPortal container={headerActions}>
            {busy ? (
              <button className="slds-button slds-button_neutral" onClick={pause}>
                Pause
              </button>
            ) : mustEditSelection ? (
              <button
                className="slds-button slds-button_brand"
                disabled={!canWrite}
                title={canWrite ? undefined : writeDeniedReason}
                onClick={editSelection}
              >
                Edit selection
              </button>
            ) : (
              sourceOrg && (
                <button className="slds-button slds-button_brand" onClick={read}>
                  Continue reading
                </button>
              )
            )}
          </HeaderActionsPortal>
        </div>
      )}
      {step === 'resolve' && (
        <>
          {busy && <Spinner />}
          {error && (
            <ScopedNotification theme="error" className="slds-m-around_medium">
              {error}
            </ScopedNotification>
          )}
          <MigrationResolve
            migration={migration}
            headerActions={headerActions}
            hasStartedWriting={hasStartedWriting}
            initialSobject={settingsSobject}
            onShowResults={() => setRequestedStep('run')}
            onContinue={() => setRequestedStep('review')}
          />
        </>
      )}
      {step === 'review' && (
        <>
          {busy && <Spinner />}
          {error && (
            <ScopedNotification theme="error" className="slds-m-around_medium">
              {error}
            </ScopedNotification>
          )}
          <MigrationReview
            migration={migration}
            apiVersion={defaultApiVersion}
            headerActions={headerActions}
            canWrite={canWrite}
            writeDeniedReason={writeDeniedReason}
            isContinuing={hasStartedWriting}
            onBack={() => openSettings()}
            onOpenSettings={openSettings}
            onStart={(options) => {
              // The review counts records that failed before as part of the run, so they are put back in line. The
              // screen only moves on once this tab may write, otherwise the reason it may not would be lost.
              runStage(
                'Writing records',
                (activeController) => activeController.retry(undefined, options),
                () => setRequestedStep('run'),
              );
            }}
          />
        </>
      )}
      {step === 'run' && (
        <MigrationRun
          migration={migration}
          headerActions={headerActions}
          canWrite={canWrite}
          writeDeniedReason={writeDeniedReason}
          canDelete={canDelete}
          deleteDeniedReason={deleteDeniedReason}
          onChangeSettings={() => openSettings()}
          onReview={() => setRequestedStep('review')}
        />
      )}
    </>
  );
};
