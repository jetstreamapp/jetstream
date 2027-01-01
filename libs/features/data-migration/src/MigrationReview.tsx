import type { LoadOptions, LoadPreview, OrgLimits, PreflightIssue, PreviewAction, RunOptions } from '@jetstream/data-migration-engine';
import { pausesAfterFirstBatch } from '@jetstream/data-migration-engine';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { Icon, ScopedNotification } from '@jetstream/ui';
import { ActiveOrgGroupState, selectedOrgIdState, useCanAccessTool } from '@jetstream/ui/app-state';
import { useSetAtom } from 'jotai';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { JetstreamOrgClient } from './data/jetstream-org-client';
import { findBlockingMigration, type BlockingMigration } from './data/migration-registry';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { describeBlockingMigration, getPreviewKey, getStartBlockedReason, PREVIEW_COLUMNS, sumPreview } from './migration-review-utils';
import { getOrgLabel } from './migration-ui-utils';
import { MigrationConfirmModal } from './MigrationConfirmModal';
import { MigrationDecisions } from './MigrationDecisions';
import { MigrationFieldFixModal, type FieldToFix } from './MigrationFieldFixModal';
import { MigrationOwnDecisions } from './MigrationOwnDecisions';
import { MigrationPreviewModal } from './MigrationPreviewModal';
import { MigrationReviewDrift } from './MigrationReviewDrift';
import { MigrationReviewOptions } from './MigrationReviewOptions';
import { MigrationSkippedBefore } from './MigrationSkippedBefore';
import { MigrationSummaryLine } from './MigrationSummaryLine';
import type { MigrationRunHandle } from './useMigrationRun';
import { useOwnDecisions } from './useOwnDecisions';
import { useStepFocus } from './useStepFocus';

/** How often a migration that is in the way is looked at again */
const BLOCKING_CHECK_INTERVAL_MS = 5000;
const ESTIMATED_BYTES_PER_RECORD = 2048;
/** Below this the number of API requests is not worth the user's attention, unless the org is nearly out */
const API_CALLS_WORTH_MENTIONING = 100;

const CHANGES_SECTION_ID = 'migration-review-changes';
const ISSUES_SECTION_ID = 'migration-review-issues';
const DECISIONS_SECTION_ID = 'migration-review-decisions';

interface MigrationReviewProps {
  migration: MigrationRunHandle;
  apiVersion: string;
  headerActions: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  /** Some records were written before, so this continues the migration */
  isContinuing: boolean;
  onBack: () => void;
  /** Opens the settings at an object or a lookup */
  onOpenSettings: (sobject?: string) => void;
  onStart: (options: LoadOptions) => void;
  onOpenMigration: (runId: string) => void;
}

interface PreviewResult {
  /** The settings it was made with. Settings with another key make it out of date. */
  key: string;
  rows: LoadPreview[];
  issues: PreflightIssue[];
}

/**
 * The last screen before anything is written: the totals, what needs the user, what happens to each object, and an
 * explicit confirmation of the target org.
 */
export const MigrationReview = ({
  migration,
  apiVersion,
  headerActions,
  canWrite,
  writeDeniedReason,
  isContinuing,
  onBack,
  onOpenSettings,
  onStart,
  onOpenMigration,
}: MigrationReviewProps) => {
  const { controller, db, error, run, targetOrg, busy, savingSettings, runStage, updateRecipe } = migration;
  const navigate = useNavigate();
  const setSelectedOrgId = useSetAtom(selectedOrgIdState);
  const setActiveOrgGroup = useSetAtom(ActiveOrgGroupState);
  const canOpenAutomationControl = useCanAccessTool('automation-control');
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [limits, setLimits] = useState<OrgLimits | null>(null);
  const [previewRequested, setPreviewRequested] = useState(0);
  const [samplesOf, setSamplesOf] = useState<{ row: LoadPreview; action: PreviewAction } | null>(null);
  const [fieldToFix, setFieldToFix] = useState<FieldToFix | null>(null);
  const [confirming, setConfirming] = useState(false);
  /** The request the numbers on screen answer. A refresh that was asked for but failed leaves them out of date. */
  const [answeredRequest, setAnsweredRequest] = useState(0);
  /** Undefined until it was looked for */
  const [blocking, setBlocking] = useState<BlockingMigration | null | undefined>(undefined);
  const [lookedAgain, setLookedAgain] = useState(0);
  const ownDecisions = useOwnDecisions(migration);
  const { headingRef, focusWhenLost } = useStepFocus();
  const attempted = useRef<{ key: string; request: number } | null>(null);

  const previewKey = controller ? getPreviewKey(controller.recipe) : null;
  const isCurrent = !!result && result.key === previewKey && answeredRequest === previewRequested;

  // Runs when the screen opens, when it is asked for, and when a setting that changes the outcome changed. Each
  // combination is tried once, so one that fails shows its error instead of being repeated.
  useEffect(() => {
    if (!previewKey || busy || savingSettings || controller?.readOnlyReason) {
      return;
    }
    if (attempted.current?.key === previewKey && attempted.current.request === previewRequested) {
      return;
    }
    attempted.current = { key: previewKey, request: previewRequested };
    runStage('Comparing with the target org', async (activeController) => {
      const rows = await activeController.preview();
      const issues = await activeController.preflight(rows);
      // Comparing can change the settings of a package, and the result is already for those
      const key = getPreviewKey(activeController.recipe);
      attempted.current = { key, request: previewRequested };
      setResult({ key, rows, issues });
      setAnsweredRequest(previewRequested);
    });
  }, [previewKey, busy, savingSettings, previewRequested, runStage, controller?.readOnlyReason]);

  // Another migration can start or stop at any time. This only shows it early: a start looks again before it writes,
  // and leaves an error when it was held back.
  useEffect(() => {
    if (!db) {
      return;
    }
    let cancelled = false;
    db.getRun()
      .then(findBlockingMigration)
      .then((found) => !cancelled && setBlocking(found))
      .catch(() => !cancelled && setBlocking(undefined));
    return () => {
      cancelled = true;
    };
  }, [db, previewRequested, error, lookedAgain]);

  // Until the other one is out of the way. Every answer is a new object, so this repeats itself.
  useEffect(() => {
    if (!blocking) {
      return;
    }
    const timeout = setTimeout(() => setLookedAgain((value) => value + 1), BLOCKING_CHECK_INTERVAL_MS);
    return () => clearTimeout(timeout);
  }, [blocking]);

  useEffect(() => {
    if (!targetOrg) {
      return;
    }
    let cancelled = false;
    new JetstreamOrgClient(targetOrg, apiVersion)
      .limits()
      .then((orgLimits) => !cancelled && setLimits(orgLimits))
      .catch(() => !cancelled && setLimits(null));
    return () => {
      cancelled = true;
    };
  }, [targetOrg, apiVersion]);

  if (!controller || !targetOrg) {
    return null;
  }
  const { recipe, plan, readOnlyReason } = controller;
  // An org that did not say what it is counts as production
  const isProduction = !controller.orgs.target.isSandbox;
  const { options } = recipe;
  const targetLabel = getOrgLabel(targetOrg);
  // The previous numbers stay on screen while they are worked out again
  const preview = result?.rows ?? null;
  const issues = result?.issues ?? [];
  const rows = preview ?? [];
  const inserts = sumPreview(rows, 'insert');
  const updates = sumPreview(rows, 'update');
  const writes = inserts + updates;
  /** Lookups that are set in a second step, on records of this start or of an earlier one */
  const lookupUpdates = sumPreview(rows, 'lookupUpdates');
  const needsDecision = sumPreview(rows, 'needsDecision');
  const done = sumPreview(rows, 'done');
  const ownersReplaced = sumPreview(rows, 'ownersReplaced');
  const lookupsEmpty = sumPreview(rows, 'lookupsEmpty');
  const parentsKept = sumPreview(rows, 'parentsKept');
  const apiCalls = preview ? controller.estimateApiCalls(preview) : 0;
  const storageNeededMb = (inserts * ESTIMATED_BYTES_PER_RECORD) / (1024 * 1024);
  const storageShort = !!limits?.dataStorageMb && storageNeededMb > limits.dataStorageMb.remaining;
  const apiShort = !!limits?.dailyApiRequests && apiCalls > limits.dailyApiRequests.remaining;
  const warnings = plan.problems.filter(({ severity }) => severity === 'warning');
  const visibleColumns = PREVIEW_COLUMNS.filter(({ key }) => sumPreview(rows, key) > 0);
  // Links are kept for later migrations, and a load that stopped before its last step still has lookups to set
  const canFinish =
    sumPreview(rows, 'link') > 0 || sumPreview(rows, 'unchanged') > 0 || run?.phase === 'loading' || (isContinuing && !!run?.needsReview);
  const isRefreshing = !!busy || savingSettings;
  const settingsIncomplete = getStartBlockedReason(issues);
  const startBlockedReason = !canWrite
    ? writeDeniedReason
    : !isCurrent
      ? 'Compare with the target org first'
      : blocking === undefined
        ? 'Other migrations could not be checked yet. Select Refresh to try again.'
        : blocking
          ? describeBlockingMigration(blocking)
          : (settingsIncomplete ?? (writes || lookupUpdates || canFinish ? undefined : 'No records to write'));

  function setOption(change: Partial<RunOptions>) {
    updateRecipe((current) => ({ ...current, options: { ...current.options, ...change } }));
  }

  /** Automation Control works on the org selected in the header, which is usually the source here */
  function openAutomationControl() {
    if (!targetOrg) {
      return;
    }
    setActiveOrgGroup(targetOrg.jetstreamOrganizationId ?? null);
    setSelectedOrgId(targetOrg.uniqueId);
    navigate(APP_ROUTES.AUTOMATION_CONTROL.ROUTE);
  }

  return (
    <div className="slds-p-around_medium" data-testid="migration-review">
      {isProduction && !readOnlyReason && (
        <ScopedNotification theme="warning" className="slds-m-bottom_small">
          The target is a <strong>production</strong> org.
        </ScopedNotification>
      )}

      {blocking && (
        <div data-testid="migration-blocked">
          <ScopedNotification theme="warning" className="slds-m-bottom_small">
            <p>{describeBlockingMigration(blocking)}</p>
            <button className="slds-button" onClick={() => onOpenMigration(blocking.id)}>
              Open {blocking.name}
            </button>
          </ScopedNotification>
        </div>
      )}

      {run?.reviewDrift && (
        <MigrationReviewDrift drift={run.reviewDrift} plan={plan} sourceOrg={migration.sourceOrg} targetOrg={targetOrg} />
      )}

      <h2 ref={headingRef} tabIndex={-1} className="slds-text-heading_small">
        Changes to {targetLabel}
      </h2>
      <p className="slds-text-color_weak" aria-live="polite">
        {isRefreshing
          ? 'Comparing with the target org…'
          : !isCurrent && !readOnlyReason
            ? `${preview ? 'These numbers are out of date.' : 'The comparison did not finish.'} Select Refresh to try again.`
            : ''}
      </p>
      {preview && (
        <MigrationSummaryLine
          testId="migration-review-summary"
          items={[
            ...PREVIEW_COLUMNS.map(({ key, summary }) => ({
              key,
              count: sumPreview(preview, key),
              label: summary,
              sectionId: key === 'needsDecision' ? DECISIONS_SECTION_ID : CHANGES_SECTION_ID,
              isProblem: key === 'needsDecision' || key === 'blocked',
            })),
            {
              key: 'issues',
              count: issues.length,
              label: issues.length === 1 ? 'issue to fix' : 'issues to fix',
              sectionId: ISSUES_SECTION_ID,
              isProblem: true,
            },
          ]}
        />
      )}
      {preview && isCurrent && writes === 0 && lookupUpdates > 0 && (
        <ScopedNotification theme="info" className="slds-m-bottom_small">
          Lookups will be set on {lookupUpdates.toLocaleString()} records that were already written. No other records will be written.
        </ScopedNotification>
      )}
      {preview && isCurrent && writes === 0 && lookupUpdates === 0 && (
        <ScopedNotification theme="info" className="slds-m-bottom_small">
          <p>
            {needsDecision > 0
              ? `No records will be inserted or updated until you choose what to do with the ${needsDecision.toLocaleString()} ${needsDecision === 1 ? 'record' : 'records'} under Needs decision.`
              : 'No records will be inserted or updated.'}
            {canFinish && ' You can finish without writing, or change the settings.'}
            {!canFinish && !needsDecision && ' Change the settings to write records.'}
          </p>
        </ScopedNotification>
      )}

      <div id={DECISIONS_SECTION_ID} tabIndex={-1}>
        <MigrationSkippedBefore
          migration={migration}
          canWrite={canWrite}
          writeDeniedReason={writeDeniedReason}
          onAsked={() => {
            setPreviewRequested((value) => value + 1);
            focusWhenLost();
          }}
        />
        <MigrationDecisions
          migration={migration}
          canWrite={canWrite}
          writeDeniedReason={writeDeniedReason}
          onDecided={() => {
            setPreviewRequested((value) => value + 1);
            focusWhenLost();
          }}
        />
        <MigrationOwnDecisions
          migration={migration}
          decisions={ownDecisions}
          canWrite={canWrite}
          writeDeniedReason={writeDeniedReason}
          onChooseAgain={() => {
            setPreviewRequested((value) => value + 1);
            focusWhenLost();
          }}
        />
      </div>

      {issues.length > 0 && (
        <div id={ISSUES_SECTION_ID} tabIndex={-1}>
          <h3 className="slds-text-heading_small slds-m-top_medium">Issues to fix</h3>
          <table
            className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_x-small"
            data-testid="migration-preflight-table"
          >
            <thead>
              <tr>
                <th scope="col">Object</th>
                <th scope="col">Field</th>
                <th scope="col">Problem</th>
                <th scope="col" className="slds-text-align_right">
                  Records
                </th>
                <th scope="col">
                  <span className="slds-assistive-text">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {issues.map(({ kind, sobject, field, label, message, count, values }) => (
                <tr key={`${kind}-${sobject}-${field}`}>
                  <th scope="row">{plan.objects[sobject]?.label ?? sobject}</th>
                  <td>{field ? label : ''}</td>
                  <td className="slds-cell-wrap">{message}</td>
                  <td className="slds-text-align_right">{count === undefined ? '' : count.toLocaleString()}</td>
                  <td className="slds-text-align_right">
                    <button
                      className="slds-button"
                      aria-label={field ? `Fix ${sobject} ${label}` : `Open settings for ${label}`}
                      disabled={isRefreshing}
                      onClick={() => (field ? setFieldToFix({ sobject, field, rejectedValues: values }) : onOpenSettings(sobject))}
                    >
                      {field ? 'Fix' : 'Open settings'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {preview && (
        <div id={CHANGES_SECTION_ID} tabIndex={-1} aria-busy={isRefreshing} style={isCurrent ? undefined : { opacity: 0.6 }}>
          <h3 className="slds-text-heading_small slds-m-top_medium">Records</h3>
          <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_x-small" data-testid="migration-preview-table">
            <thead>
              <tr>
                <th scope="col">Object</th>
                {done > 0 && (
                  <th scope="col" className="slds-text-align_right">
                    Already processed
                  </th>
                )}
                {visibleColumns.map(({ key, label }) => (
                  <th scope="col" key={key} className="slds-text-align_right">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {preview.map((row) => {
                const objectLabel = plan.objects[row.sobject]?.label ?? row.sobject;
                return (
                  <tr key={row.sobject}>
                    <th scope="row">{objectLabel}</th>
                    {done > 0 && <td className="slds-text-align_right">{row.done.toLocaleString()}</td>}
                    {visibleColumns.map(({ key, label }) => (
                      <td key={key} className="slds-text-align_right">
                        {row[key] ? (
                          <button
                            className={`slds-button ${key === 'blocked' || key === 'needsDecision' ? 'slds-button_text-destructive' : ''}`}
                            aria-label={`${objectLabel}, ${label}: show ${row[key].toLocaleString()} records`}
                            onClick={() => setSamplesOf({ row, action: key })}
                          >
                            {row[key].toLocaleString()}
                          </button>
                        ) : (
                          '0'
                        )}
                      </td>
                    ))}
                  </tr>
                );
              })}
              {preview.length > 1 && (
                <tr className="slds-text-title_bold">
                  <th scope="row">Total</th>
                  {done > 0 && <td className="slds-text-align_right">{done.toLocaleString()}</td>}
                  {visibleColumns.map(({ key }) => (
                    <td key={key} className="slds-text-align_right">
                      {sumPreview(preview, key).toLocaleString()}
                    </td>
                  ))}
                </tr>
              )}
            </tbody>
          </table>
          <p className="slds-text-color_weak slds-m-top_xx-small">
            Select a number to see the records. Triggers, flows and validation rules are not checked until records are saved.
          </p>
        </div>
      )}

      <h3 className="slds-text-heading_small slds-m-top_medium">Before you start</h3>
      <ul className="slds-list_dotted slds-m-top_xx-small">
        <li>
          Triggers, flows and email alerts will run in {targetLabel}.{' '}
          {canOpenAutomationControl && (
            <button className="slds-button" title={`Selects ${targetLabel} in the header`} onClick={openAutomationControl}>
              Open Automation Control for {targetLabel}
            </button>
          )}
        </li>
        {writes > 0 && lookupUpdates > 0 && (
          <li>{lookupUpdates.toLocaleString()} records are updated again to set lookups, once the records they point at exist.</li>
        )}
        {ownersReplaced > 0 && (
          <li>
            {ownersReplaced.toLocaleString()} new {ownersReplaced === 1 ? 'record gets' : 'records get'} a different owner. The original
            owner was not found or is inactive.
          </li>
        )}
        {lookupsEmpty > 0 && (
          <li>
            {lookupsEmpty.toLocaleString()} {lookupsEmpty === 1 ? 'record has' : 'records have'} a lookup to a record that was not found, or
            to an inactive user. It is blank on new records and unchanged on existing records.
          </li>
        )}
        {parentsKept > 0 && (
          <li>
            {parentsKept.toLocaleString()} existing records stay under another parent than in the source, because their parent cannot be
            changed.
          </li>
        )}
        {apiCalls > API_CALLS_WORTH_MENTIONING && (
          <li>
            About {apiCalls.toLocaleString()} API requests to {targetLabel}
            {limits?.dailyApiRequests ? ` (${limits.dailyApiRequests.remaining.toLocaleString()} left today)` : ''}.
          </li>
        )}
        {warnings.map(({ message, sobject }) => (
          <li key={`${sobject}-${message}`}>
            {sobject ? `${plan.objects[sobject]?.label ?? sobject}: ` : ''}
            {message}
          </li>
        ))}
      </ul>
      {(storageShort || apiShort) && (
        <ScopedNotification theme="error" className="slds-m-top_x-small">
          {storageShort ? 'The target org may not have enough free data storage for these records. ' : ''}
          {apiShort ? 'The target org does not have enough API requests left today. ' : ''}
          The migration would stop partway.
        </ScopedNotification>
      )}

      <MigrationReviewOptions
        recipe={recipe}
        sobjects={plan.order}
        preview={preview}
        firstBatchDone={!!run?.canaryDone}
        disabled={!!busy || !!readOnlyReason}
        onChange={setOption}
      />

      {samplesOf && (
        <MigrationPreviewModal
          objectLabel={plan.objects[samplesOf.row.sobject]?.label ?? samplesOf.row.sobject}
          actionLabel={PREVIEW_COLUMNS.find(({ key }) => key === samplesOf.action)?.label ?? ''}
          action={samplesOf.action}
          preview={samplesOf.row}
          sourceOrg={migration.sourceOrg}
          targetOrg={targetOrg}
          onClose={() => setSamplesOf(null)}
        />
      )}
      {fieldToFix && <MigrationFieldFixModal {...fieldToFix} migration={migration} onClose={() => setFieldToFix(null)} />}
      {confirming && preview && isCurrent && (
        <MigrationConfirmModal
          targetOrg={targetOrg}
          isProduction={isProduction}
          inserts={inserts}
          updates={updates}
          lookupUpdates={lookupUpdates}
          needsDecision={needsDecision}
          pausesAfterFirstBatch={pausesAfterFirstBatch(options, writes) && !run?.canaryDone}
          writesOrphans={options.writeOrphans}
          isContinuing={isContinuing}
          mayHaveLookupsToSet={run?.phase === 'loading'}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            onStart({ approvedReview: preview[0]?.reviewId, requireReview: true });
          }}
        />
      )}

      <HeaderActionsPortal container={headerActions}>
        <button className="slds-button slds-button_neutral" disabled={!!busy} onClick={onBack}>
          <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
          Back
        </button>
        <button
          className="slds-button slds-button_neutral"
          disabled={isRefreshing || !!readOnlyReason}
          title={readOnlyReason ?? 'Compare with the target org again'}
          onClick={() => setPreviewRequested((value) => value + 1)}
        >
          <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
          Refresh
        </button>
        <button
          className="slds-button slds-button_brand"
          disabled={isRefreshing || !!startBlockedReason || !canWrite}
          title={startBlockedReason}
          onClick={() => setConfirming(true)}
        >
          {preview && !writes && !lookupUpdates && canFinish
            ? 'Finish without writing'
            : isContinuing
              ? 'Continue migration'
              : 'Start migration'}
          <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" omitContainer />
        </button>
      </HeaderActionsPortal>
    </div>
  );
};
