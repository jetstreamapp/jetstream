import type {
  ErrorGroup,
  MigrationController,
  RecordDecision,
  RecordState,
  UndoPlan,
  VerifyResult,
} from '@jetstream/data-migration-engine';
import { isRestorableSkip } from '@jetstream/data-migration-engine';
import { Grid, Icon, ScopedNotification } from '@jetstream/ui';
import { ConfirmPageChange } from '@jetstream/ui-core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { describeSkippedOutcomes } from './migration-decision-utils';
import { prepareResultsDownload, prepareVerifyDownload } from './migration-downloads';
import { ERROR_STATES } from './migration-error-rows';
import { canContinueLoad, countLookupErrors, countRetryable, countWaiting, getRunActions, getRunHeading } from './migration-run-actions';
import { formatDuration, getOrgLabel, PROBLEM_STATES, RECORD_STATE_LABELS, RECORD_STATE_ORDER, sumCounts } from './migration-ui-utils';
import { DECISION_STATES, MigrationDecisions, UNDO_DECISION_STATES } from './MigrationDecisions';
import { MigrationFieldFixModal, type FieldToFix } from './MigrationFieldFixModal';
import { MigrationOwnDecisions, SKIPPED_OUTCOMES_SECTION_ID } from './MigrationOwnDecisions';
import { MigrationReviewDrift } from './MigrationReviewDrift';
import { MigrationRunErrors } from './MigrationRunErrors';
import { MigrationSkippedBefore } from './MigrationSkippedBefore';
import { goToSection, MigrationSummaryLine } from './MigrationSummaryLine';
import { MigrationUndoModal } from './MigrationUndoModal';
import { MigrationVerifyResult } from './MigrationVerifyResult';
import { useMigrationDownload } from './useMigrationDownload';
import type { MigrationRunHandle } from './useMigrationRun';
import { useOwnDecisions } from './useOwnDecisions';
import { useStepFocus } from './useStepFocus';

/** Above this, verifying reads back a part of the records unless the user asks for all of them */
const VERIFY_ALL_LIMIT = 20_000;
const VERIFY_SAMPLE_EVERY = 10;
/** A speed measured over less time than this says little */
const MIN_ESTIMATE_MS = 10_000;

const CHECKING_UNDO_LABEL = 'Checking what can be undone';

const OBJECTS_SECTION_ID = 'migration-run-objects';
const ERRORS_SECTION_ID = 'migration-run-errors';
const DECISIONS_SECTION_ID = 'migration-run-decisions';

const DECISION_NOTICES: Record<RecordDecision['kind'] | 'confirm', string> = {
  confirm: 'confirmed as created by the migration',
  create: 'will be inserted',
  skip: 'will be skipped',
  target: 'will update the existing record',
  link: 'will be linked to the existing record',
};

interface MigrationRunProps {
  migration: MigrationRunHandle;
  headerActions: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  canDelete: boolean;
  deleteDeniedReason?: string;
  /** Opens the settings, to change one before the rest is written */
  onChangeSettings: () => void;
  /** Opens the review, which has to be confirmed again after a change */
  onReview: () => void;
}

function getSectionId(state: RecordState, isUndo: boolean) {
  if ((isUndo ? UNDO_DECISION_STATES : DECISION_STATES).includes(state)) {
    return DECISIONS_SECTION_ID;
  }
  return !isUndo && ERROR_STATES.includes(state) ? ERRORS_SECTION_ID : OBJECTS_SECTION_ID;
}

/** What is left for the user to settle. Records that got no result are listed under another name than the rest. */
function describeUndecided({ needsDecision = 0, unknown = 0 }: Partial<Record<RecordState, number>>) {
  return [
    needsDecision ? `${needsDecision.toLocaleString()} ${needsDecision === 1 ? 'record needs' : 'records need'} a decision.` : '',
    unknown ? `For ${unknown.toLocaleString()} ${unknown === 1 ? 'record' : 'records'} the outcome is unknown.` : '',
  ].filter(Boolean);
}

/** The migration while it writes and everything after it: progress, what happened, what went wrong and what is next */
export const MigrationRun = ({
  migration,
  headerActions,
  canWrite,
  writeDeniedReason,
  canDelete,
  deleteDeniedReason,
  onChangeSettings,
  onReview,
}: MigrationRunProps) => {
  const {
    controller,
    run,
    records,
    inFlight = 0,
    busy,
    progress,
    error,
    revision,
    sourceOrg,
    targetOrg,
    savingSettings,
    runStage,
    pause,
  } = migration;
  const [verifyResult, setVerifyResult] = useState<VerifyResult | null>(null);
  const [undoPlan, setUndoPlan] = useState<UndoPlan | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorGroups, setErrorGroups] = useState<ErrorGroup[] | null>(null);
  const [hasTraces, setHasTraces] = useState(false);
  const [canStillWrite, setCanStillWrite] = useState<boolean | undefined>(undefined);
  const [fieldToFix, setFieldToFix] = useState<FieldToFix | null>(null);
  /** The stage that is running only reads, so it has no progress of its own to show */
  const [isChecking, setIsChecking] = useState(false);
  const [estimate, setEstimate] = useState<{ perMinute: number; msLeft: number } | null>(null);
  const measuredFrom = useRef<{ at: number; handled: number } | null>(null);
  const { openDownload, preparing: preparingDownload, downloadModal } = useMigrationDownload(targetOrg);

  const ownDecisions = useOwnDecisions(migration);
  const { headingRef, focusWhenLost } = useStepFocus();
  const undoButtonRef = useRef<HTMLButtonElement>(null);

  // Grouping reads every failed record, which is only worth it once the run stands still
  useEffect(() => {
    if (!controller || busy) {
      return;
    }
    let cancelled = false;
    controller
      .errorGroups()
      .then((groups) => !cancelled && setErrorGroups(groups))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [controller, busy, revision]);

  const needsReview = !!run?.needsReview;
  // Settling the last lost records asks for a review as well, also when that leaves nothing to write
  useEffect(() => {
    if (!controller || busy || !needsReview) {
      return;
    }
    let cancelled = false;
    controller
      .canStillWrite()
      .then((found) => !cancelled && setCanStillWrite(found))
      .catch(() => !cancelled && setCanStillWrite(undefined));
    return () => {
      cancelled = true;
    };
  }, [controller, busy, needsReview, revision]);

  const totals = useMemo(() => {
    const all: Partial<Record<RecordState, number>> = {};
    Object.values(records).forEach((byState) => {
      (Object.entries(byState) as [RecordState, number][]).forEach(([state, count]) => {
        all[state] = (all[state] ?? 0) + count;
      });
    });
    return all;
  }, [records]);

  const total = sumCounts(totals);
  const isWritten = sumCounts(totals, ['created', 'updated', 'unknown', 'undoFailed']) > 0 || inFlight > 0;

  // An update that got no result can leave something to undo that no count shows
  useEffect(() => {
    if (!controller || busy || isWritten) {
      return;
    }
    let cancelled = false;
    controller
      .mayHaveWritten()
      .then((found) => !cancelled && setHasTraces(found))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [controller, busy, isWritten, revision]);
  const pending = totals.pending ?? 0;
  const handled = total - pending;

  useEffect(() => {
    if (!busy) {
      measuredFrom.current = null;
      setEstimate(null);
      return;
    }
    measuredFrom.current ??= { at: Date.now(), handled };
    const elapsed = Date.now() - measuredFrom.current.at;
    const progressed = handled - measuredFrom.current.handled;
    if (elapsed >= MIN_ESTIMATE_MS && progressed > 0) {
      setEstimate({ perMinute: Math.round((progressed / elapsed) * 60_000), msLeft: (pending / progressed) * elapsed });
    }
  }, [busy, handled, pending]);

  if (!controller || !run || !targetOrg) {
    return null;
  }
  const { plan, readOnlyReason } = controller;
  const targetLabel = getOrgLabel(targetOrg);
  const isUndo = run.phase === 'undone' || run.phase === 'undoing';
  // A lookup Salesforce refused leaves its record created or updated, so the states alone miss it
  const lookupErrors = errorGroups
    ? countLookupErrors(errorGroups)
    : { total: (run.lookupFailures ?? 0) + (run.outcome?.lookupConflicts ?? 0), retryable: run.lookupFailures ?? 0 };
  const lookupErrorCount = isUndo ? 0 : lookupErrors.total;
  const waiting = countWaiting(errorGroups ?? []);
  const retryable = countRetryable(totals, waiting);
  const situation = { run, totals, retryableLookups: lookupErrors.retryable, waiting, canStillWrite };
  const { primary: nextAction, alsoRetry } = getRunActions(situation);
  // An undo that stopped early can have skipped updates left to restore, which the counts do not show
  const restorable = isUndo && !!ownDecisions?.lost.rows.some(isRestorableSkip);
  const primary = nextAction === 'finishUndo' && restorable ? 'continueUndo' : nextAction;
  const canContinue = canContinueLoad(situation);

  const written = sumCounts(totals, ['created', 'updated']);
  const notUndone = totals.undoFailed ?? 0;
  const undone = totals.undone ?? 0;
  const unknown = totals.unknown ?? 0;
  const undecided = sumCounts(totals, DECISION_STATES);
  const problems = sumCounts(totals, PROBLEM_STATES);
  const errorRecordCount = sumCounts(totals, ERROR_STATES);
  // Until the records are looked at, the count of the last decision has to do
  const skippedOutcomes = ownDecisions?.lost.count ?? run.skippedOutcomes ?? 0;
  const skippedOutcomesText = describeSkippedOutcomes(skippedOutcomes, ownDecisions?.lost.updates ?? 0, targetLabel);
  const isFinished = !busy && run.phase === 'loaded' && !pending;
  // Undo deletes what the run created and edits what it updated, and each needs its own permission. The plan that is
  // shown before undoing says which of the two there is; without either there is nothing to open.
  const undoDeniedReason = !canDelete && !canWrite ? (deleteDeniedReason ?? 'You do not have permission to delete records.') : null;

  const visibleStates = RECORD_STATE_ORDER.filter((state) => totals[state]);
  const isWorking = !!busy && !isChecking;
  const showProgress = isWorking || (!busy && !isFinished && run.phase !== 'undone');
  // While it is being undone, progress is what was undone rather than what was written
  const progressTotal = isUndo ? written + undone + notUndone : total;
  const progressDone = isUndo ? undone : handled;
  const percent = progressTotal ? Math.floor((progressDone / progressTotal) * 100) : 0;
  const { ownersReplaced = 0, lookupsEmpty = 0 } = run.outcome ?? {};
  const stopMessage = !busy && run.message && run.message !== error ? run.message : null;

  /** Anything that writes makes an earlier check of the target out of date */
  function runWrite(writes: 'load' | 'undo', stage: (activeController: MigrationController) => Promise<unknown>) {
    setVerifyResult(null);
    setNotice(null);
    focusWhenLost();
    return runStage(writes === 'load' ? 'Writing records' : 'Undoing the migration', stage, { writes });
  }

  async function runCheck(label: string, stage: (activeController: MigrationController) => Promise<unknown>) {
    setNotice(null);
    setIsChecking(true);
    await runStage(label, stage);
    setIsChecking(false);
  }

  const verify = (sampleEvery: number) =>
    runCheck('Checking the target org', async (activeController) => setVerifyResult(await activeController.verify(sampleEvery)));
  const load = () => runWrite('load', (activeController) => activeController.load({ requireReview: true }));
  const retry = () => runWrite('load', (activeController) => activeController.retry(undefined, { requireReview: true }));
  const openUndo = () => runCheck(CHECKING_UNDO_LABEL, async (activeController) => setUndoPlan(await activeController.previewUndo()));

  const primaryAction = {
    review: { label: 'Review changes', onClick: onReview, deniedReason: canWrite ? null : writeDeniedReason },
    continue: { label: 'Continue', onClick: load, deniedReason: canWrite ? null : writeDeniedReason },
    retry: {
      label: `Retry ${retryable.toLocaleString()} ${retryable === 1 ? 'record' : 'records'}`,
      onClick: retry,
      deniedReason: canWrite ? null : writeDeniedReason,
    },
    retryLookups: {
      label: `Retry ${lookupErrors.retryable.toLocaleString()} ${lookupErrors.retryable === 1 ? 'lookup' : 'lookups'}`,
      onClick: load,
      deniedReason: canWrite ? null : writeDeniedReason,
    },
    decide: {
      label: `Decide ${undecided.toLocaleString()} ${undecided === 1 ? 'record' : 'records'}`,
      onClick: () => goToSection(DECISIONS_SECTION_ID),
      deniedReason: null,
    },
    continueUndo: { label: 'Continue undo', onClick: openUndo, deniedReason: undoDeniedReason },
    finishUndo: {
      label: 'Finish undo',
      onClick: () => runWrite('undo', (activeController) => activeController.undo()),
      deniedReason: undoDeniedReason,
    },
  };
  const primaryButton = primary ? primaryAction[primary] : null;
  const skippedOutcomesNotice = skippedOutcomes > 0 && (
    <p>
      {skippedOutcomesText}{' '}
      <button className="slds-button" onClick={() => goToSection(SKIPPED_OUTCOMES_SECTION_ID)}>
        Show {skippedOutcomes === 1 ? 'it' : 'them'}
      </button>
    </p>
  );
  const isDenied = (deniedReason: string | null | undefined) => deniedReason !== null;

  return (
    <div className="slds-p-around_medium" data-testid="migration-run">
      <ConfirmPageChange actionInProgress={!!busy} />
      {error && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {error}
        </ScopedNotification>
      )}
      {stopMessage && (
        <ScopedNotification theme={run.status === 'failed' ? 'error' : 'info'} className="slds-m-bottom_small">
          {stopMessage}
        </ScopedNotification>
      )}
      {!busy && run.status === 'running' && (
        <ScopedNotification theme="info" className="slds-m-bottom_small">
          This migration was interrupted, or it is still running in another tab.
          {isUndo ? '' : ' The last request is checked first to avoid duplicates.'}
        </ScopedNotification>
      )}
      {notice && (
        <ScopedNotification theme="success" className="slds-m-bottom_small">
          {notice}
        </ScopedNotification>
      )}
      {!busy && primary === 'review' && !stopMessage && (
        <ScopedNotification theme="info" className="slds-m-bottom_small">
          Review the changes before more records are written.
        </ScopedNotification>
      )}
      {!busy && !isUndo && run.reviewDrift && (
        <MigrationReviewDrift drift={run.reviewDrift} plan={plan} sourceOrg={sourceOrg} targetOrg={targetOrg} />
      )}
      {isFinished && (
        <ScopedNotification theme={problems || lookupErrorCount || skippedOutcomes ? 'warning' : 'success'} className="slds-m-bottom_small">
          <p>
            {errorRecordCount || lookupErrorCount
              ? 'Finished with errors.'
              : problems
                ? ['Finished.', ...describeUndecided(totals)].join(' ')
                : `Finished. ${total.toLocaleString()} records processed.`}
          </p>
          {skippedOutcomesNotice}
          {unknown > 0 && (
            <button className="slds-button" onClick={() => goToSection(DECISIONS_SECTION_ID)}>
              Show {unknown.toLocaleString()} outcome unknown
            </button>
          )}
          {(lookupErrorCount > 0 || ownersReplaced > 0 || lookupsEmpty > 0) && (
            <ul className="slds-list_dotted" data-testid="migration-outcome">
              {lookupErrorCount > 0 && <li>{lookupErrorCount.toLocaleString()} records were written, but a lookup could not be set</li>}
              {ownersReplaced > 0 && (
                <li>
                  {ownersReplaced.toLocaleString()} new {ownersReplaced === 1 ? 'record has' : 'records have'} a different owner because the
                  original owner was not found or is inactive
                </li>
              )}
              {lookupsEmpty > 0 && (
                <li>
                  {lookupsEmpty.toLocaleString()} {lookupsEmpty === 1 ? 'record has' : 'records have'} a lookup that was not set because the
                  related record was not found, or the user is inactive. Existing records keep the value they had
                </li>
              )}
            </ul>
          )}
        </ScopedNotification>
      )}
      {run.phase === 'undone' && !busy && (
        <ScopedNotification theme={skippedOutcomes ? 'warning' : 'success'} className="slds-m-bottom_small">
          Undo finished. {undone.toLocaleString()} {undone === 1 ? 'record was' : 'records were'} deleted or restored.
          {skippedOutcomesNotice}
        </ScopedNotification>
      )}
      {run.phase === 'undoing' && !busy && (
        <ScopedNotification theme="warning" className="slds-m-bottom_small">
          {[
            notUndone ? `${notUndone.toLocaleString()} ${notUndone === 1 ? 'record' : 'records'} could not be undone.` : '',
            written ? `${written.toLocaleString()} ${written === 1 ? 'record is' : 'records are'} not undone yet.` : '',
            unknown
              ? `${unknown.toLocaleString()} ${unknown === 1 ? 'record may exist in the target org and needs' : 'records may exist in the target org and need'} a decision.`
              : '',
            restorable ? 'Skipped updates are not restored yet.' : '',
            restorable && !nextAction ? 'To continue the undo, decide about the records with an unknown outcome first.' : '',
          ]
            .filter(Boolean)
            .join(' ') || 'All records are settled. Finish the undo to close this migration.'}
        </ScopedNotification>
      )}

      <Grid align="spread" verticalAlign="end">
        <div>
          <h2 ref={headingRef} tabIndex={-1} className="slds-text-heading_small">
            {busy ?? getRunHeading(situation)}
          </h2>
          {(showProgress || isChecking) && (
            <p className="slds-text-color_weak" aria-live="polite">
              {busy && progress
                ? [
                    progress.sobject ? (plan.objects[progress.sobject]?.label ?? progress.sobject) : '',
                    progress.done !== undefined
                      ? `${progress.done.toLocaleString()}${progress.total ? ` of ${progress.total.toLocaleString()}` : ''}`
                      : '',
                    progress.message ?? (progress.step === 'patch' ? 'Setting lookups' : ''),
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : showProgress
                  ? `${progressDone.toLocaleString()} of ${progressTotal.toLocaleString()} records ${isUndo ? 'undone' : 'processed'}${inFlight ? `, ${inFlight.toLocaleString()} sent and waiting for a result` : ''}`
                  : ''}
            </p>
          )}
          {isWorking && (
            <p className="slds-text-color_weak">
              {estimate && !isUndo && pending > 0
                ? `${estimate.perMinute.toLocaleString()} records a minute, ${formatDuration(estimate.msLeft)} left. `
                : ''}
              Keep this page open. Leaving pauses the migration.
            </p>
          )}
        </div>
        {showProgress && <div className="slds-text-heading_medium">{percent}%</div>}
      </Grid>
      {showProgress && (
        <div
          className="slds-progress-bar slds-progress-bar_large slds-m-top_xx-small"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-label="Migration progress"
        >
          <span
            className={`slds-progress-bar__value ${problems ? '' : 'slds-progress-bar__value_success'}`}
            style={{ width: `${percent}%` }}
          />
        </div>
      )}

      <MigrationSummaryLine
        testId="migration-run-summary"
        items={[
          ...visibleStates.map((state) => ({
            key: state,
            count: totals[state] ?? 0,
            label: RECORD_STATE_LABELS[state].toLowerCase(),
            sectionId: getSectionId(state, isUndo),
            isProblem: PROBLEM_STATES.includes(state),
          })),
          {
            key: 'lookups',
            count: lookupErrorCount,
            label: lookupErrorCount === 1 ? 'lookup error' : 'lookup errors',
            sectionId: ERRORS_SECTION_ID,
            isProblem: true,
          },
        ]}
      />

      {!busy && (
        <div className="slds-m-top_x-small" role="group" aria-label="Migration tools">
          {written > 0 && !isUndo && (
            <button
              className="slds-button slds-button_neutral"
              disabled={!!readOnlyReason}
              title={readOnlyReason ?? 'Compare the records in the target org with what was written'}
              onClick={() => verify(written > VERIFY_ALL_LIMIT ? VERIFY_SAMPLE_EVERY : 1)}
            >
              <Icon type="utility" icon="check" className="slds-button__icon slds-button__icon_left" omitContainer />
              Verify
            </button>
          )}
          <button
            className="slds-button slds-button_neutral"
            title="Download the status of every record"
            disabled={preparingDownload}
            onClick={() => openDownload(() => prepareResultsDownload(controller, run.name, total, RECORD_STATE_LABELS))}
          >
            <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
            Download results
          </button>
          {(isWritten || hasTraces) && !isUndo && (
            <button
              ref={undoButtonRef}
              className="slds-button slds-button_text-destructive"
              disabled={!!undoDeniedReason}
              title={undoDeniedReason ?? 'Delete inserted records and restore updated records'}
              onClick={openUndo}
            >
              <Icon type="utility" icon="undo" className="slds-button__icon slds-button__icon_left" omitContainer />
              Undo
            </button>
          )}
        </div>
      )}

      {verifyResult && busy !== CHECKING_UNDO_LABEL && (
        <MigrationVerifyResult
          result={verifyResult}
          plan={plan}
          sourceOrg={sourceOrg}
          targetOrg={targetOrg}
          busy={!!busy}
          preparingDownload={preparingDownload}
          onVerifyAll={() => verify(1)}
          onDownload={() => openDownload(() => prepareVerifyDownload(verifyResult, run.name))}
        />
      )}

      <div id={OBJECTS_SECTION_ID} tabIndex={-1}>
        <h3 className="slds-text-heading_small slds-m-top_medium">Objects</h3>
        <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_x-small" data-testid="migration-run-table">
          <thead>
            <tr>
              <th scope="col">Object</th>
              {visibleStates.map((state) => (
                <th scope="col" key={state} className="slds-text-align_right">
                  {RECORD_STATE_LABELS[state]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {plan.order.map((sobject) => (
              <tr key={sobject}>
                <th scope="row">{plan.objects[sobject]?.label ?? sobject}</th>
                {visibleStates.map((state) => (
                  <td
                    key={state}
                    className={`slds-text-align_right ${PROBLEM_STATES.includes(state) && records[sobject]?.[state] ? 'slds-text-color_error' : ''}`}
                  >
                    {(records[sobject]?.[state] ?? 0).toLocaleString()}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div id={DECISIONS_SECTION_ID} tabIndex={-1}>
        <MigrationSkippedBefore
          migration={migration}
          canWrite={canWrite}
          writeDeniedReason={writeDeniedReason}
          onAsked={() => focusWhenLost()}
        />
        <MigrationDecisions
          migration={migration}
          // Leaving a record as it is writes nothing, so whoever may undo may also settle what is left of it
          canWrite={isUndo ? !undoDeniedReason : canWrite}
          writeDeniedReason={isUndo ? (undoDeniedReason ?? undefined) : writeDeniedReason}
          onDecided={(kind, count) => {
            setNotice(
              `${count.toLocaleString()} ${count === 1 ? 'record' : 'records'} ${isUndo && kind === 'skip' ? 'left as is' : DECISION_NOTICES[kind]}.`,
            );
            focusWhenLost();
          }}
        />
        <MigrationOwnDecisions
          migration={migration}
          decisions={ownDecisions}
          canWrite={isUndo ? !undoDeniedReason : canWrite}
          writeDeniedReason={isUndo ? (undoDeniedReason ?? undefined) : writeDeniedReason}
          onChooseAgain={(count) => {
            setNotice(`You can decide about ${count.toLocaleString()} ${count === 1 ? 'record' : 'records'} again.`);
            focusWhenLost();
          }}
        />
      </div>

      {!isUndo && (
        <div id={ERRORS_SECTION_ID} tabIndex={-1}>
          <MigrationRunErrors
            migration={migration}
            groups={busy ? [] : (errorGroups ?? [])}
            recordCount={errorRecordCount}
            lookupErrorCount={lookupErrorCount}
            canFix={canWrite && !busy}
            fixDeniedReason={writeDeniedReason}
            onFixField={setFieldToFix}
          />
        </div>
      )}

      {fieldToFix && (
        <MigrationFieldFixModal
          {...fieldToFix}
          migration={migration}
          onClose={() => setFieldToFix(null)}
          onSaved={() => setNotice('Setting saved.')}
        />
      )}
      {undoPlan && (
        <MigrationUndoModal
          plan={undoPlan}
          targetLabel={targetLabel}
          isUndoing={isUndo}
          canWrite={canWrite}
          writeDeniedReason={writeDeniedReason}
          canDelete={canDelete}
          deleteDeniedReason={deleteDeniedReason}
          onCancel={() => {
            setUndoPlan(null);
            focusWhenLost(undoButtonRef);
          }}
          onConfirm={(overwriteChanges) => {
            setUndoPlan(null);
            runWrite('undo', (activeController) => activeController.undo({ overwriteChanges, confirmed: undoPlan }));
          }}
        />
      )}
      {downloadModal}

      <HeaderActionsPortal container={headerActions}>
        {busy ? (
          <button className="slds-button slds-button_neutral" onClick={pause}>
            Pause
          </button>
        ) : (
          <>
            {!isUndo && (problems > 0 || lookupErrorCount > 0 || canContinue) && (
              <button
                className="slds-button slds-button_neutral"
                disabled={!!readOnlyReason}
                title={readOnlyReason ?? 'Change the settings for the records that have not been written'}
                onClick={onChangeSettings}
              >
                Change settings
              </button>
            )}
            {alsoRetry && (
              <button
                className="slds-button slds-button_neutral"
                disabled={!canWrite || savingSettings}
                title={canWrite ? undefined : writeDeniedReason}
                onClick={retry}
              >
                Retry {retryable.toLocaleString()} and continue
              </button>
            )}
            {primaryButton && (
              <button
                className="slds-button slds-button_brand"
                disabled={isDenied(primaryButton.deniedReason) || savingSettings}
                title={primaryButton.deniedReason ?? undefined}
                onClick={primaryButton.onClick}
              >
                {primaryButton.label}
              </button>
            )}
          </>
        )}
      </HeaderActionsPortal>
    </div>
  );
};
