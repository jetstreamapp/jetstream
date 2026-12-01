import type { LoadMultiObjectRequestWithResult } from '@jetstream/feature/load-records-multi-object';
import { MIME_TYPES } from '@jetstream/shared/constants';
import { saveFile } from '@jetstream/shared/ui-utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { Icon, ScopedNotification } from '@jetstream/ui';
import { ConfirmPageChange } from '@jetstream/ui-core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { buildIdMap, idMapToCsv, type MigrationPlan } from './data-migration-datasets';
import { runMigrationRequests } from './data-migration-runner';
import { getOrgLabel } from './data-migration-utils';
import { HeaderActionsPortal } from './HeaderActionsPortal';

const MAX_FAILURES_SHOWN = 20;

interface DataMigrationRunProps {
  plan: MigrationPlan;
  rootSobject: string;
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  apiVersion: string;
  headerActions: HTMLElement | null;
  canWrite: boolean;
  writeDeniedReason?: string;
  onBack: () => void;
  onStartOver: () => void;
}

/** The user must retype the target org's name, so a migration can never be started against the wrong org by accident */
export const DataMigrationRun = ({
  plan,
  rootSobject,
  sourceOrg,
  targetOrg,
  apiVersion,
  headerActions,
  canWrite,
  writeDeniedReason,
  onBack,
  onStartOver,
}: DataMigrationRunProps) => {
  const targetName = getOrgLabel(targetOrg);
  const [confirmation, setConfirmation] = useState('');
  const [requests, setRequests] = useState<LoadMultiObjectRequestWithResult[]>(plan.graph.requests);
  const [status, setStatus] = useState<'ready' | 'running' | 'finished' | 'cancelled'>('ready');
  const [runError, setRunError] = useState<string | null>(null);
  const cancelRef = useRef(false);
  const startedRef = useRef(false);

  // Leaving the page must not leave a migration writing records that nobody can see
  useEffect(() => {
    return () => {
      cancelRef.current = true;
    };
  }, []);

  const idMap = useMemo(() => buildIdMap(requests, plan), [requests, plan]);
  const sentRows = idMap.filter(({ action }) => action !== 'useExisting');
  const succeeded = sentRows.filter(({ success }) => success).length;
  const failedRows = sentRows.filter(({ success }) => !success);
  const finishedRequests = requests.filter(({ finished }) => !!finished).length;
  const createCount = plan.recordPlans.filter(({ action }) => action === 'create').length;
  const updateCount = plan.recordPlans.filter(({ action }) => action === 'update').length;

  async function start() {
    if (startedRef.current || !canWrite) {
      return;
    }
    startedRef.current = true;
    cancelRef.current = false;
    setStatus('running');
    try {
      const result = await runMigrationRequests(plan.graph.requests, {
        sourceOrg,
        targetOrg,
        apiVersion,
        isCancelled: () => cancelRef.current,
        onRequestUpdate: setRequests,
      });
      setRequests(result.requests);
      setStatus(result.cancelled ? 'cancelled' : 'finished');
    } catch (ex) {
      // Only reached when the run was refused before anything was sent
      setRunError(ex instanceof Error ? ex.message : 'The migration could not be started.');
      setStatus('cancelled');
    }
  }

  return (
    <div className="slds-p-around_small" style={{ maxWidth: '60rem' }}>
      {/* Warns before the tab is closed and locks the org switcher, since leaving loses the Id map of what was written */}
      <ConfirmPageChange actionInProgress={status === 'running'} />
      {runError && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {runError}
        </ScopedNotification>
      )}
      {status === 'ready' && (
        <>
          <ScopedNotification theme={targetOrg.orgIsSandbox ? 'warning' : 'error'} className="slds-m-bottom_small">
            {!targetOrg.orgIsSandbox && (
              <>
                <strong>{targetName} is a production org.</strong>{' '}
              </>
            )}
            This will create {createCount.toLocaleString()} and update {updateCount.toLocaleString()} records in{' '}
            <strong>{targetName}</strong>. It cannot be undone automatically. Triggers, flows and validation rules in the target org will
            run.
          </ScopedNotification>
          <div className="slds-form-element">
            <label className="slds-form-element__label" htmlFor="migration-confirm">
              Type <strong>{targetName}</strong> to confirm
            </label>
            <input
              id="migration-confirm"
              className="slds-input"
              value={confirmation}
              autoComplete="off"
              onChange={(event) => setConfirmation(event.target.value)}
            />
          </div>
          <HeaderActionsPortal container={headerActions}>
            <button className="slds-button slds-button_neutral" onClick={onBack}>
              <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
              Go Back
            </button>
            <button
              className="slds-button slds-button_brand"
              disabled={!canWrite || confirmation.trim() !== targetName}
              title={canWrite ? undefined : writeDeniedReason}
              onClick={start}
            >
              Start migration
            </button>
          </HeaderActionsPortal>
        </>
      )}

      {status !== 'ready' && (
        <>
          <progress className="slds-m-bottom_small" style={{ width: '100%' }} value={finishedRequests} max={requests.length || 1} />
          <p>
            {status === 'running' && `Processing request ${Math.min(finishedRequests + 1, requests.length)} of ${requests.length}…`}
            {status === 'finished' && 'Migration finished.'}
            {status === 'cancelled' && 'Migration stopped. Records that were already written were kept.'}
          </p>
          <p>
            <strong>{succeeded.toLocaleString()}</strong> succeeded, <strong>{failedRows.length.toLocaleString()}</strong>{' '}
            {status === 'running' ? 'pending or failed' : 'failed or not processed'}
          </p>
          <HeaderActionsPortal container={headerActions}>
            {status === 'running' && (
              <button className="slds-button slds-button_neutral" onClick={() => (cancelRef.current = true)}>
                Cancel after current request
              </button>
            )}
            {status !== 'running' && (
              <>
                <button className="slds-button slds-button_neutral" onClick={onStartOver}>
                  Start over
                </button>
                <button
                  className="slds-button slds-button_brand"
                  onClick={() => saveFile(idMapToCsv(idMap), `${rootSobject}-migration-id-map.csv`, MIME_TYPES.CSV)}
                >
                  Download Id map
                </button>
              </>
            )}
          </HeaderActionsPortal>
          {status !== 'running' && failedRows.length > 0 && (
            <>
              <h3 className="slds-text-heading_small slds-m-top_medium">Records that were not written</h3>
              <ul className="slds-list_dotted slds-m-top_x-small">
                {failedRows.slice(0, MAX_FAILURES_SHOWN).map(({ sobject, name, sourceId, error }) => (
                  <li key={sourceId}>
                    {sobject} {name} ({sourceId}): {error}
                  </li>
                ))}
              </ul>
              {failedRows.length > MAX_FAILURES_SHOWN && (
                <p className="slds-text-color_weak">
                  Showing the first {MAX_FAILURES_SHOWN}. Download the Id map for the full list, including every error.
                </p>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
};
