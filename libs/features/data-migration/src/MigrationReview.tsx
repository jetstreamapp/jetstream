import type { LoadPreview, OrgLimits, RunOptions } from '@jetstream/data-migration-engine';
import { Checkbox, Icon, ScopedNotification } from '@jetstream/ui';
import { OrgLabelBadge } from '@jetstream/ui-core';
import { useEffect, useState } from 'react';
import { JetstreamOrgClient } from './data/jetstream-org-client';
import { HeaderActionsPortal } from './HeaderActionsPortal';
import { getOrgLabel } from './migration-ui-utils';
import { MigrationDecisions } from './MigrationDecisions';
import type { MigrationRunHandle } from './useMigrationRun';

const ESTIMATED_BYTES_PER_RECORD = 2048;
/** Below this the number of API requests is not worth the user's attention, unless the org is nearly out */
const API_CALLS_WORTH_MENTIONING = 100;

interface MigrationReviewProps {
  migration: MigrationRunHandle;
  apiVersion: string;
  headerActions: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  onBack: () => void;
  onStart: () => void;
}

const PREVIEW_COLUMNS: { key: keyof Omit<LoadPreview, 'sobject'>; label: string }[] = [
  { key: 'insert', label: 'Create' },
  { key: 'update', label: 'Update' },
  { key: 'unchanged', label: 'Already up to date' },
  { key: 'link', label: 'Use existing' },
  { key: 'skip', label: 'Skip' },
  { key: 'blocked', label: 'Blocked' },
  { key: 'needsDecision', label: 'Need your decision' },
];

/**
 * Stage 3: the last screen before anything is written. Shows what the run will do to each object, collects the
 * decisions the engine will not make on its own, and asks for an explicit confirmation of the target org.
 */
export const MigrationReview = ({
  migration,
  apiVersion,
  headerActions,
  canWrite,
  writeDeniedReason,
  onBack,
  onStart,
}: MigrationReviewProps) => {
  const { controller, targetOrg, busy, runStage, updateRecipe } = migration;
  const [preview, setPreview] = useState<LoadPreview[] | null>(null);
  const [limits, setLimits] = useState<OrgLimits | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [previewRequested, setPreviewRequested] = useState(0);

  useEffect(() => {
    let cancelled = false;
    runStage('Working out what will happen', async (activeController) => {
      const result = await activeController.preview();
      if (!cancelled) {
        setPreview(result);
      }
    });
    return () => {
      cancelled = true;
    };
    // The preview is re-run on request, not whenever the handle changes identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewRequested]);

  useEffect(() => {
    if (!targetOrg) {
      return;
    }
    new JetstreamOrgClient(targetOrg, apiVersion)
      .limits()
      .then(setLimits)
      .catch(() => setLimits(null));
  }, [targetOrg, apiVersion]);

  if (!controller || !targetOrg) {
    return null;
  }
  const { recipe, plan } = controller;
  const options = recipe.options;
  const targetLabel = getOrgLabel(targetOrg);
  const totals = (preview ?? []).reduce(
    (sum, row) => ({
      insert: sum.insert + row.insert,
      update: sum.update + row.update,
      needsDecision: sum.needsDecision + row.needsDecision,
      blocked: sum.blocked + row.blocked,
    }),
    { insert: 0, update: 0, needsDecision: 0, blocked: 0 },
  );
  const writes = totals.insert + totals.update;
  // Objects large enough for the Bulk API use far fewer requests than one per 200 records
  const apiCalls = (preview ?? []).reduce((calls, { insert, update }) => {
    const objectWrites = insert + update;
    const usesBulk = options.bulkThreshold > 0 && objectWrites >= options.bulkThreshold;
    return calls + (usesBulk ? Math.ceil(objectWrites / options.bulkBatchSize) * 6 : Math.ceil(objectWrites / options.batchSize)) + 2;
  }, 0);
  const storageNeededMb = (totals.insert * ESTIMATED_BYTES_PER_RECORD) / (1024 * 1024);
  const storageShort = !!limits?.dataStorageMb && storageNeededMb > limits.dataStorageMb.remaining;
  const apiShort = !!limits?.dailyApiRequests && apiCalls > limits.dailyApiRequests.remaining;
  // Typing the name is kept for production, where writing to the wrong org cannot be shrugged off
  const isProduction = !targetOrg.orgIsSandbox;
  const confirmed = isProduction ? confirmation.trim().toLowerCase() === targetLabel.trim().toLowerCase() : acknowledged;
  const warnings = plan.problems.filter(({ severity }) => severity === 'warning');

  function setOption(change: Partial<RunOptions>) {
    updateRecipe((current) => ({ ...current, options: { ...current.options, ...change } }));
  }

  return (
    <div className="slds-p-around_medium" data-testid="migration-review">
      {!targetOrg.orgIsSandbox && (
        <ScopedNotification theme="warning" className="slds-m-bottom_small">
          The target is a <strong>production</strong> org. Check every number and warning on this page before you start.
        </ScopedNotification>
      )}

      <h3 className="slds-text-heading_small">What will happen in {targetLabel}</h3>
      {!preview && <p className="slds-text-color_weak">Comparing with the target org…</p>}
      {preview && (
        <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-m-top_x-small" data-testid="migration-preview-table">
          <thead>
            <tr>
              <th scope="col">Object (in the order written)</th>
              {PREVIEW_COLUMNS.map(({ key, label }) => (
                <th scope="col" key={key} className="slds-text-align_right">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.map((row) => (
              <tr key={row.sobject}>
                <th scope="row">{plan.objects[row.sobject]?.label ?? row.sobject}</th>
                {PREVIEW_COLUMNS.map(({ key }) => (
                  <td
                    key={key}
                    className={`slds-text-align_right ${(key === 'blocked' || key === 'needsDecision') && row[key] ? 'slds-text-color_error' : ''}`}
                  >
                    {row[key].toLocaleString()}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="slds-text-color_weak slds-m-top_xx-small">
        Salesforce has no way to test triggers, flows and validation rules without saving, so some records can still be rejected when they
        are written. Those are listed with the reason and can be retried.
      </p>

      <MigrationDecisions migration={migration} canWrite={canWrite} onDecided={() => setPreviewRequested((value) => value + 1)} />

      {(apiCalls > API_CALLS_WORTH_MENTIONING || warnings.length > 0) && (
        <>
          <h3 className="slds-text-heading_small slds-m-top_medium">Before you start</h3>
          <ul className="slds-list_dotted slds-m-top_xx-small">
            {apiCalls > API_CALLS_WORTH_MENTIONING && (
              <li>
                About {apiCalls.toLocaleString()} API requests to {targetLabel}
                {limits?.dailyApiRequests ? ` (${limits.dailyApiRequests.remaining.toLocaleString()} left today)` : ''}.
              </li>
            )}
            {warnings.map(({ message, sobject }) => (
              <li key={`${sobject}-${message}`}>
                {sobject ? `${sobject}: ` : ''}
                {message}
              </li>
            ))}
          </ul>
        </>
      )}
      {(storageShort || apiShort) && (
        <ScopedNotification theme="error" className="slds-m-top_x-small">
          {storageShort ? 'The target org does not have enough free data storage for these records. ' : ''}
          {apiShort ? 'The target org does not have enough API requests left today. ' : ''}
          The run would stop part way. It can be continued later from where it stopped.
        </ScopedNotification>
      )}

      <h3 className="slds-text-heading_small slds-m-top_medium">Options</h3>
      <Checkbox
        id="migration-option-canary"
        label="Stop after the first batch so I can check the result in the target org before the rest is written"
        checked={options.canary}
        disabled={!!busy}
        onChange={(canary) => setOption({ canary })}
      />
      <Checkbox
        id="migration-option-duplicates"
        label="Save records even when a duplicate rule would warn about them"
        checked={options.allowDuplicates}
        disabled={!!busy}
        onChange={(allowDuplicates) => setOption({ allowDuplicates })}
      />
      <Checkbox
        id="migration-option-assignment"
        label="Run lead and case assignment rules (owners are otherwise kept as they are in the source)"
        checked={options.runAssignmentRules}
        disabled={!!busy}
        onChange={(runAssignmentRules) => setOption({ runAssignmentRules })}
      />
      <Checkbox
        id="migration-option-serial"
        label="Write large objects one batch at a time (slower, avoids record lock errors)"
        checked={options.bulkSerial}
        disabled={!!busy}
        onChange={(bulkSerial) => setOption({ bulkSerial })}
      />

      <div className="slds-box slds-m-top_medium" style={{ maxWidth: '40rem' }}>
        <div className="slds-m-bottom_x-small">
          <Icon
            type="utility"
            icon="warning"
            className="slds-icon slds-icon_x-small slds-icon-text-warning slds-m-right_xx-small"
            omitContainer
          />
          This writes <strong>{writes.toLocaleString()} records</strong> to <OrgLabelBadge org={targetOrg} />
        </div>
        {isProduction ? (
          <>
            <label className="slds-form-element__label" htmlFor="migration-confirm">
              This is a production org. Type its name, <strong>{targetLabel}</strong>, to confirm.
            </label>
            <input
              id="migration-confirm"
              className="slds-input"
              placeholder={targetLabel}
              value={confirmation}
              autoComplete="off"
              onChange={(event) => setConfirmation(event.target.value)}
            />
          </>
        ) : (
          <Checkbox
            id="migration-confirm"
            label={`I understand that this creates and updates records in ${targetLabel}`}
            checked={acknowledged}
            onChange={setAcknowledged}
          />
        )}
      </div>

      <HeaderActionsPortal container={headerActions}>
        <button className="slds-button slds-button_neutral" disabled={!!busy} onClick={onBack}>
          <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
          Back
        </button>
        <button
          className="slds-button slds-button_neutral"
          disabled={!!busy}
          title="Compare with the target org again, for example after changing something there"
          onClick={() => setPreviewRequested((value) => value + 1)}
        >
          <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
          Check again
        </button>
        <button
          className="slds-button slds-button_brand"
          disabled={!canWrite || !confirmed || !!busy || !preview}
          title={!canWrite ? writeDeniedReason : !confirmed ? 'Confirm the target org at the bottom of the page first' : undefined}
          onClick={onStart}
        >
          Start migration
          <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" omitContainer />
        </button>
      </HeaderActionsPortal>
    </div>
  );
};
