import type { LedgerRecord, RecordState, VerifyResult } from '@jetstream/data-migration-engine';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { FileExtAllTypes } from '@jetstream/types';
import { ButtonGroupContainer, Checkbox, FileDownloadModal, Grid, Icon, ScopedNotification } from '@jetstream/ui';
import { ConfirmPageChange } from '@jetstream/ui-core';
import { useEffect, useMemo, useState } from 'react';
import { ExpandablePanel } from './ExpandablePanel';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { preparePackageDownload, prepareResultsDownload, type MigrationDownload } from './migration-downloads';
import { PROBLEM_STATES, RECORD_STATE_LABELS, RECORD_STATE_ORDER, getOrgLabel, sumCounts } from './migration-ui-utils';
import { DECISION_STATES, MigrationDecisions } from './MigrationDecisions';
import { MigrationGrid, type MigrationGridColumn, type MigrationGridRow } from './MigrationGrid';
import type { MigrationRunHandle } from './useMigrationRun';

const MAX_PROBLEM_ROWS = 5000;
const ROW_DOWNLOAD_TYPES: FileExtAllTypes[] = ['xlsx', 'csv', 'json'];
const ZIP_DOWNLOAD_TYPES: FileExtAllTypes[] = ['zip'];
const UNFINISHED_STATES: RecordState[] = ['pending'];
const WRITTEN_STATES: RecordState[] = ['created', 'updated'];

interface MigrationRunProps {
  migration: MigrationRunHandle;
  headerActions: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  canDelete: boolean;
  deleteDeniedReason?: string;
}

/** Records the user can act on by fixing the cause and retrying. Records waiting for a decision have their own list. */
const NOT_WRITTEN_STATES: RecordState[] = PROBLEM_STATES.filter((state) => !DECISION_STATES.includes(state));

const PROBLEM_COLUMNS: MigrationGridColumn[] = [
  { key: 'sobject', label: 'Object', width: 150 },
  { key: 'name', label: 'Record', width: 240 },
  { key: 'state', label: 'What happened', width: 170 },
  { key: 'error', label: 'Reason', width: 560 },
  { key: 'sourceId', label: 'Source Id', width: 180, recordIn: 'source' },
];

function toProblemRow(row: LedgerRecord): MigrationGridRow {
  return {
    _key: row.sourceId,
    sobject: row.sobject,
    name: row.name,
    state: RECORD_STATE_LABELS[row.state],
    error: row.error ? `${row.error.message} (${row.error.code})` : '',
    sourceId: row.sourceId,
  };
}

/** A record that was written, but whose lookup to a record written later was rejected when it was filled in */
function toLookupFailureRow(row: LedgerRecord): MigrationGridRow {
  return {
    ...toProblemRow(row),
    _key: `lookup-${row.sourceId}`,
    state: `${RECORD_STATE_LABELS[row.state]}, lookup not filled in`,
    error: row.patchError ? `${(row.pendingPatch ?? []).join(', ')}: ${row.patchError.message} (${row.patchError.code})` : '',
  };
}

/**
 * Stage 4: the run itself and everything after it. Shows progress per object, lets the user pause and continue,
 * lists every record that was not written with the reason, and offers retry, verify, undo and downloads.
 */
export const MigrationRun = ({
  migration,
  headerActions,
  canWrite,
  writeDeniedReason,
  canDelete,
  deleteDeniedReason,
}: MigrationRunProps) => {
  const { controller, run, records, busy, progress, error, db, revision, targetOrg, runStage, pause } = migration;
  const [problemRows, setProblemRows] = useState<MigrationGridRow[]>([]);
  const [verifyResult, setVerifyResult] = useState<VerifyResult | null>(null);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [undoOverwritesChanges, setUndoOverwritesChanges] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [download, setDownload] = useState<MigrationDownload | null>(null);
  const [preparingDownload, setPreparingDownload] = useState(false);

  const lookupFailures = run?.lookupFailures ?? 0;
  const objectOrder = controller?.plan.order;

  useEffect(() => {
    if (!db) {
      return;
    }
    let cancelled = false;
    (async () => {
      const rows = (await db.getRecordPage({ states: NOT_WRITTEN_STATES }, 0, MAX_PROBLEM_ROWS)).map(toProblemRow);
      if (lookupFailures) {
        // These records are in a written state, so they are found by the lookup that is still waiting
        for (const sobject of objectOrder ?? []) {
          const waiting = await db.getRecordPage({ sobject, hasPendingPatch: true }, 0, MAX_PROBLEM_ROWS);
          rows.push(...waiting.filter(({ patchError }) => patchError).map(toLookupFailureRow));
        }
      }
      if (!cancelled) {
        setProblemRows(rows.slice(0, MAX_PROBLEM_ROWS));
      }
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [db, revision, lookupFailures, objectOrder]);

  const totals = useMemo(() => {
    const all: Partial<Record<RecordState, number>> = {};
    Object.values(records).forEach((byState) => {
      (Object.entries(byState) as [RecordState, number][]).forEach(([state, count]) => {
        all[state] = (all[state] ?? 0) + count;
      });
    });
    return all;
  }, [records]);

  if (!controller || !run || !targetOrg) {
    return null;
  }
  const total = sumCounts(totals);
  const unfinished = sumCounts(totals, UNFINISHED_STATES);
  // A lookup Salesforce refused to fill in leaves its record created or updated, so the states alone miss it
  const problems = sumCounts(totals, PROBLEM_STATES) + lookupFailures;
  const notWrittenCount = sumCounts(totals, PROBLEM_STATES);
  const notWritten = sumCounts(totals, NOT_WRITTEN_STATES);
  const retryable = sumCounts(totals, ['failed', 'blocked']);
  const written = sumCounts(totals, WRITTEN_STATES);
  const visibleStates = RECORD_STATE_ORDER.filter((state) => totals[state]);
  const isUndone = run.phase === 'undone' || run.phase === 'undoing';
  const notUndone = totals.undoFailed ?? 0;
  // A load that stopped before its last step (filling in lookups) has no waiting records, yet is not finished
  const canContinue = unfinished > 0 || run.phase === 'loading';
  // Starting the load again with nothing left to write only fills in the lookups that were rejected
  const canRetryLookups = !canContinue && lookupFailures > 0 && run.phase === 'loaded';
  // Undo deletes what the run created and edits what it updated, and each needs its own permission. Records a
  // previous undo could not take back may be either.
  const undoDeletes = (totals.created ?? 0) > 0 || notUndone > 0;
  const undoUpdates = (totals.updated ?? 0) > 0 || notUndone > 0;
  const undoDeniedReason =
    undoDeletes && !canDelete
      ? (deleteDeniedReason ?? 'You do not have permission to delete records.')
      : undoUpdates && !canWrite
        ? (writeDeniedReason ?? 'You do not have permission to edit records.')
        : null;
  const isFinished = !busy && run.phase === 'loaded' && !unfinished;
  const percent = total ? Math.round(((total - unfinished) / total) * 100) : 0;
  const pendingPatch = progress?.step === 'patch';

  async function runAction(action: () => Promise<unknown>) {
    setActionError(null);
    setNotice(null);
    try {
      await action();
    } catch (ex) {
      setActionError(getErrorMessage(ex));
    }
  }

  async function openDownload(prepare: () => Promise<MigrationDownload>) {
    setPreparingDownload(true);
    await runAction(async () => setDownload(await prepare()));
    setPreparingDownload(false);
  }

  const start = () => runStage('Writing records', (activeController) => activeController.load());

  return (
    <div className="slds-p-around_medium" data-testid="migration-run">
      <ConfirmPageChange actionInProgress={!!busy} />
      {(error || actionError) && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {error || actionError}
        </ScopedNotification>
      )}
      {notice && (
        <ScopedNotification theme="success" className="slds-m-bottom_small">
          {notice}
        </ScopedNotification>
      )}
      {!busy && run.status === 'paused' && (
        <ScopedNotification theme="info" className="slds-m-bottom_small">
          {run.message || 'The migration is paused.'} Continue to pick up where it stopped.
        </ScopedNotification>
      )}
      {!busy && run.status === 'running' && unfinished > 0 && (
        <ScopedNotification theme="info" className="slds-m-bottom_small">
          This migration was interrupted, most likely because the page was closed. Continue to pick up where it stopped. Jetstream first
          checks what happened to the request that was in progress, so no record is written twice.
        </ScopedNotification>
      )}
      {isFinished && !isUndone && (
        <ScopedNotification theme={problems ? 'warning' : 'success'} className="slds-m-bottom_small">
          {notWrittenCount
            ? `Finished. ${written.toLocaleString()} records were written and ${notWrittenCount.toLocaleString()} were not, listed below.`
            : `Finished. Every record is in ${getOrgLabel(targetOrg)}.`}
          {lookupFailures > 0 &&
            ` ${lookupFailures.toLocaleString()} of the written records have a lookup that could not be filled in, listed below with the reason. Fix the cause in the target org, then retry the lookups.`}
        </ScopedNotification>
      )}
      {run.phase === 'undone' && !busy && (
        <ScopedNotification theme="info" className="slds-m-bottom_small">
          The migration was undone. Records it created were deleted and records it updated have their previous values back.
        </ScopedNotification>
      )}
      {run.phase === 'undoing' && !busy && notUndone > 0 && (
        <ScopedNotification theme="warning" className="slds-m-bottom_small">
          The migration was only partly undone. {notUndone.toLocaleString()} records could not be undone and are listed below with the
          reason. Fix the cause in the target org, then choose Undo again.
        </ScopedNotification>
      )}

      <Grid align="spread" verticalAlign="end">
        <div>
          <h3 className="slds-text-heading_small">
            {busy ??
              (isUndone ? (notUndone ? 'Partly undone' : 'Undone') : isFinished ? 'Results' : run.status === 'paused' ? 'Paused' : 'Ready')}
          </h3>
          <p className="slds-text-color_weak" aria-live="polite">
            {busy && progress
              ? `${progress.sobject ?? ''} ${progress.done !== undefined ? progress.done.toLocaleString() : ''}${progress.total ? ` of ${progress.total.toLocaleString()}` : ''} ${progress.message ?? (pendingPatch ? 'filling in lookups' : '')}`
              : `${(total - unfinished).toLocaleString()} of ${total.toLocaleString()} records handled`}
          </p>
        </div>
        <div className="slds-text-heading_medium">{percent}%</div>
      </Grid>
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

      <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_small" data-testid="migration-run-table">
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
          {controller.plan.order.map((sobject) => (
            <tr key={sobject}>
              <th scope="row">{controller.plan.objects[sobject]?.label ?? sobject}</th>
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

      {verifyResult && (
        <ScopedNotification
          theme={verifyResult.missing || verifyResult.mismatches.length ? 'warning' : 'success'}
          className="slds-m-top_small"
        >
          Checked {verifyResult.checked.toLocaleString()} records in the target org. {verifyResult.missing.toLocaleString()} no longer exist
          and {verifyResult.mismatches.length.toLocaleString()} values differ from what was written
          {verifyResult.mismatches.length ? ', usually because automation in the target org changed them after the save' : ''}.
          {verifyResult.mismatches.slice(0, 5).map(({ sobject, field, sourceId }) => (
            <div key={`${sourceId}-${field}`}>
              {sobject}.{field} on {sourceId}
            </div>
          ))}
        </ScopedNotification>
      )}

      {!busy && (
        <MigrationDecisions
          migration={migration}
          canWrite={canWrite}
          writeDeniedReason={writeDeniedReason}
          onDecided={(decision, count) =>
            setNotice(
              decision.kind === 'skip'
                ? `${count.toLocaleString()} records will not be migrated.`
                : `Saved for ${count.toLocaleString()} records. Choose Continue at the top of the page to write them.`,
            )
          }
        />
      )}

      {problemRows.length > 0 && (
        <ExpandablePanel
          title={`Records that were not written${lookupFailures ? ' or are missing a lookup' : ''} (${(notWritten + lookupFailures).toLocaleString()})`}
          description="Fix the cause in the target org or change the settings, then retry. Records blocked by these are retried too."
        >
          {(expanded) => (
            <MigrationGrid
              columns={PROBLEM_COLUMNS}
              rows={problemRows}
              sourceOrg={migration.sourceOrg}
              targetOrg={targetOrg}
              height={expanded ? '70vh' : 'max(22rem, 45vh)'}
            />
          )}
        </ExpandablePanel>
      )}

      {confirmUndo && (
        <div className="slds-box slds-theme_shade slds-m-top_medium" role="alertdialog" aria-label="Undo this migration">
          <p>
            Undo deletes the {(totals.created ?? 0).toLocaleString()} records this migration created in {getOrgLabel(targetOrg)} and
            restores the previous values of the {(totals.updated ?? 0).toLocaleString()} records it updated. A created record another user
            has changed since is not deleted, and an updated record is not restored when a value the migration wrote has been changed since,
            by anyone. Those are listed with the reason. Emails, notifications and anything automation did in response cannot be taken back.
          </p>
          <Checkbox
            id="migration-undo-overwrite-changes"
            className="slds-m-top_x-small"
            checked={undoOverwritesChanges}
            label="Also undo records that were changed after the migration. Those changes are lost."
            onChange={setUndoOverwritesChanges}
          />
          <div className="slds-m-top_x-small">
            <button
              className="slds-button slds-button_destructive"
              disabled={!!undoDeniedReason}
              title={undoDeniedReason ?? undefined}
              onClick={() => {
                setConfirmUndo(false);
                setVerifyResult(null);
                runStage('Undoing the migration', (activeController) => activeController.undo({ overwriteChanges: undoOverwritesChanges }));
              }}
            >
              Undo the migration
            </button>
            <button className="slds-button slds-button_neutral" onClick={() => setConfirmUndo(false)}>
              Keep everything
            </button>
          </div>
        </div>
      )}

      {download && (
        <FileDownloadModal
          org={targetOrg}
          googleIntegrationEnabled={false}
          googleShowUpgradeToPro={false}
          modalHeader={download.title}
          data={download.kind === 'rows' ? download.rows : download.blob}
          header={download.kind === 'rows' ? download.header : undefined}
          allowedTypes={download.kind === 'rows' ? ROW_DOWNLOAD_TYPES : ZIP_DOWNLOAD_TYPES}
          fileNameParts={download.fileNameParts}
          escapeCsvFormulas
          onModalClose={() => setDownload(null)}
        />
      )}

      <HeaderActionsPortal container={headerActions}>
        {!busy && (
          <ButtonGroupContainer>
            <button
              className="slds-button slds-button_neutral collapsible-button collapsible-button-xl"
              title="One row per record with what happened to it"
              disabled={preparingDownload}
              onClick={() => openDownload(() => prepareResultsDownload(controller, run.name, total, RECORD_STATE_LABELS))}
            >
              <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
              <span>Results</span>
            </button>
            <button
              className="slds-button slds-button_neutral collapsible-button collapsible-button-xl"
              title="Everything that was read, as files you can edit and load into any org"
              disabled={preparingDownload}
              onClick={() => openDownload(() => preparePackageDownload(controller, run.name))}
            >
              <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
              <span>Package</span>
            </button>
          </ButtonGroupContainer>
        )}
        {!busy && written > 0 && !isUndone && (
          <button
            className="slds-button slds-button_neutral collapsible-button collapsible-button-xl"
            title="Read the records back from the target org and compare them with what was written"
            onClick={() =>
              runStage('Checking the target org', async (activeController) =>
                setVerifyResult(await activeController.verify(written > 20_000 ? 10 : 1)),
              )
            }
          >
            <Icon type="utility" icon="check" className="slds-button__icon slds-button__icon_left" omitContainer />
            <span>Verify</span>
          </button>
        )}
        {!busy && (written > 0 || notUndone > 0) && run.phase !== 'undone' && (
          <button
            className="slds-button slds-button_text-destructive collapsible-button collapsible-button-xl"
            disabled={!!undoDeniedReason}
            title={undoDeniedReason ?? 'Delete what this migration created and restore what it updated'}
            onClick={() => {
              setUndoOverwritesChanges(false);
              setConfirmUndo(true);
            }}
          >
            <Icon type="utility" icon="undo" className="slds-button__icon slds-button__icon_left" omitContainer />
            <span>Undo</span>
          </button>
        )}
        {!busy && retryable > 0 && !isUndone && (
          <button
            className="slds-button slds-button_brand"
            disabled={!canWrite}
            title={canWrite ? undefined : writeDeniedReason}
            onClick={() => runStage('Retrying', (activeController) => activeController.retry())}
          >
            Retry {retryable.toLocaleString()} records
          </button>
        )}
        {!busy && canContinue && !isUndone && (
          <button
            className="slds-button slds-button_brand"
            disabled={!canWrite}
            title={canWrite ? undefined : writeDeniedReason}
            onClick={start}
          >
            Continue
          </button>
        )}
        {!busy && canRetryLookups && !isUndone && (
          <button
            className="slds-button slds-button_brand"
            disabled={!canWrite}
            title={canWrite ? undefined : writeDeniedReason}
            onClick={() => runStage('Filling in lookups', (activeController) => activeController.load())}
          >
            Retry {lookupFailures.toLocaleString()} lookups
          </button>
        )}
        {busy && (
          <button className="slds-button slds-button_neutral" onClick={pause}>
            Pause
          </button>
        )}
      </HeaderActionsPortal>
    </div>
  );
};
