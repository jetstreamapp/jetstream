import type { MigrationRecipe } from '@jetstream/data-migration-engine';
import { getErrorMessage } from '@jetstream/shared/utils';
import { fireToast, Grid, Icon, NotSeeingRecentMetadataPopover, ScopedNotification, Spinner } from '@jetstream/ui';
import { ConfirmPageChange, OrgLabelBadge } from '@jetstream/ui-core';
import { applicationCookieState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useEffect, useRef, useState } from 'react';
import { saveRecipe } from './data/migration-registry';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { REFRESH_METADATA_MESSAGES } from './migration-ui-utils';
import { MigrationResolve } from './MigrationResolve';
import { MigrationReview } from './MigrationReview';
import { MigrationRun } from './MigrationRun';
import { MigrationStepIndicator } from './MigrationStepIndicator';
import { useMigrationRun } from './useMigrationRun';

type ProjectStep = 'read' | 'resolve' | 'review' | 'run';

/** These sit before the buttons of the step itself, whichever order React happens to mount the two groups in */
const LEADING_BUTTON_STYLE = { order: -1 };

interface MigrationProjectProps {
  runId: string;
  headerActions: HTMLElement | null;
  headerStatus: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  canDelete: boolean;
  deleteDeniedReason?: string;
  onClose: () => void;
  /** Opens step 1 again with the same choices, to make a new migration from them */
  onStartOver: (recipe: MigrationRecipe, targetOrgUniqueId: string) => void;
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
  onClose,
  onStartOver,
}: MigrationProjectProps) => {
  const migration = useMigrationRun(runId);
  const { defaultApiVersion } = useAtomValue(applicationCookieState);
  const { loading, openError, run, busy, progress, error, sourceOrg, targetOrg, controller, runStage, pause, reloadMetadata } = migration;
  const [requestedStep, setRequestedStep] = useState<ProjectStep | null>(null);
  // Saving again from the same migration updates the recipe it saved before instead of adding another
  const savedRecipeId = useRef<string | undefined>(undefined);
  const autoStarted = useRef(false);

  const hasStartedWriting = !!run && ['loading', 'loaded', 'undoing', 'undone'].includes(run.phase);
  const isRead = !!run && run.extract.done && run.phase !== 'extracting' && run.phase !== 'resolving' && run.phase !== 'new';
  const step: ProjectStep = hasStartedWriting
    ? 'run'
    : !isRead
      ? 'read'
      : requestedStep === 'review' || requestedStep === 'run'
        ? requestedStep
        : 'resolve';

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

  return (
    <>
      <MigrationStepIndicator
        container={headerStatus}
        step={step}
        reachableSteps={step === 'review' && !busy ? ['resolve'] : []}
        onStepChange={(nextStep) => nextStep === 'resolve' && setRequestedStep('resolve')}
        leading={
          // Fields and objects only matter while choosing what is copied and how it is matched
          step === 'resolve' && (
            <NotSeeingRecentMetadataPopover
              header="Missing objects or fields?"
              label="Not seeing recent objects or fields?"
              refreshButtonLabel="Reload objects and fields"
              org={targetOrg ?? undefined}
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
      {/* Every step can leave, start again from the same choices, or keep the choices as a recipe */}
      <HeaderActionsPortal container={headerActions}>
        {!busy && (
          <>
            <button
              className="slds-button slds-button_neutral collapsible-button collapsible-button-xl"
              style={LEADING_BUTTON_STYLE}
              title="Back to the list of migrations. This migration is kept and can be opened again."
              onClick={onClose}
            >
              <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
              <span>All migrations</span>
            </button>
            {sourceOrg && controller && (
              <button
                className="slds-button slds-button_neutral collapsible-button collapsible-button-xl"
                style={LEADING_BUTTON_STYLE}
                disabled={!canWrite}
                title={
                  canWrite
                    ? 'Go back to step 1 with the same choices and make a new migration from them. This migration is kept in the list.'
                    : writeDeniedReason
                }
                onClick={() => onStartOver(controller.recipe, targetOrg.uniqueId)}
              >
                <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
                <span>Start over</span>
              </button>
            )}
            {controller && (
              <button
                className="slds-button slds-button_neutral collapsible-button collapsible-button-xl"
                style={LEADING_BUTTON_STYLE}
                title="Save these choices to run the same migration again"
                onClick={saveAsRecipe}
              >
                <Icon type="utility" icon="save" className="slds-button__icon slds-button__icon_left" omitContainer />
                <span>Save as recipe</span>
              </button>
            )}
          </>
        )}
      </HeaderActionsPortal>
      <Grid className="slds-p-horizontal_medium slds-p-top_small" verticalAlign="center" wrap>
        <span className="slds-text-heading_small slds-m-right_small">{run.name}</span>
        {sourceOrg ? <OrgLabelBadge org={sourceOrg} /> : <span className="slds-badge">From a package</span>}
        <Icon
          type="utility"
          icon="forward"
          className="slds-icon slds-icon_xx-small slds-icon-text-default"
          description="to"
          omitContainer
        />
        <OrgLabelBadge org={targetOrg} />
      </Grid>

      {step === 'read' && (
        <div className="slds-p-around_medium" data-testid="migration-read">
          <ConfirmPageChange actionInProgress={!!busy} />
          {error && (
            <ScopedNotification theme="error" className="slds-m-bottom_small">
              {error}
            </ScopedNotification>
          )}
          <h3 className="slds-text-heading_small">{busy ?? 'Reading stopped'}</h3>
          <p className="slds-text-color_weak" aria-live="polite">
            {busy
              ? progress
                ? `${progress.step === 'resolve' ? 'Finding in the target org:' : 'Reading'} ${progress.sobject ?? ''} ${progress.done?.toLocaleString() ?? ''} ${progress.message ?? ''}`
                : 'Starting…'
              : 'Records read so far are kept on this device. Continue to read the rest.'}
          </p>
          <p className="slds-text-color_weak slds-m-top_small">
            Records are stored on this device only while you work on the migration. Nothing is written to the target org yet.
          </p>
          <HeaderActionsPortal container={headerActions}>
            {busy ? (
              <button className="slds-button slds-button_neutral" onClick={pause}>
                Pause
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
          <MigrationResolve migration={migration} headerActions={headerActions} onContinue={() => setRequestedStep('review')} />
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
            onBack={() => setRequestedStep('resolve')}
            onStart={() => {
              setRequestedStep('run');
              runStage('Writing records', (controller) => controller.load());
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
        />
      )}
    </>
  );
};
