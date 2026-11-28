import { css } from '@emotion/react';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { DebugLevel, SalesforceOrgUi, TraceFlagRecord } from '@jetstream/types';
import {
  ConfirmationModalPromise,
  DisabledReasonButton,
  fireToast,
  Icon,
  Modal,
  RadioButton,
  RadioGroup,
  ScopedNotification,
  Spinner,
  Tabs,
} from '@jetstream/ui';
import { useOperationAccess } from '@jetstream/ui/app-state';
import { format } from 'date-fns/format';
import { parseISO } from 'date-fns/parseISO';
import { FunctionComponent, useState } from 'react';
import { DebugLevelEditor, DebugLevelEditorMode } from './DebugLevelEditor';
import { DebugLevelSummary } from './DebugLevelSummary';
import { DEFAULT_DURATION_MINUTES, formatDurationMinutes, formatTraceFlagExpiration, getTraceFlagLogTypeLabel } from './trace-flag.utils';
import { TraceFlagForm, TraceFlagSavedInfo } from './TraceFlagForm';
import { UseTraceFlagsResult } from './useTraceFlags';

export type { TraceFlagSavedInfo } from './TraceFlagForm';

export interface TraceFlagsModalProps {
  org: SalesforceOrgUi;
  /** Result of `useTraceFlags(org)` from the parent, so the header button count stays in sync with changes made here */
  traceFlagsState: UseTraceFlagsResult;
  onClose: () => void;
  /** Fired after a trace flag is created or edited from the form (a success toast has already been shown) */
  onTraceFlagSaved?: (info: TraceFlagSavedInfo) => void;
}

type TraceFlagFilter = 'ACTIVE' | 'ALL';

type TraceFlagFormState = { open: false } | { open: true; traceFlag: TraceFlagRecord | null };

type DebugLevelEditorState = { open: false } | { open: true; mode: DebugLevelEditorMode; debugLevel: DebugLevel | null };

const actionsCellCss = css`
  white-space: nowrap;
  text-align: right;
`;

const ICON_BUTTON_CLASS = 'slds-button slds-button_icon slds-button_icon-border-filled slds-m-left_xx-small';

function getTracedEntityName(traceFlag: TraceFlagRecord) {
  return traceFlag.TracedEntity?.Name || traceFlag.TracedEntityId;
}

export const TraceFlagsModal: FunctionComponent<TraceFlagsModalProps> = ({ org, traceFlagsState, onClose, onTraceFlagSaved }) => {
  const { traceFlags, debugLevels, loading, errorMessage, activeCount, refresh, saveDebugLevel, deleteDebugLevel } = traceFlagsState;

  return (
    <Modal
      header="Manage Trace Flags"
      size="lg"
      onClose={onClose}
      footer={
        <button className="slds-button slds-button_neutral" onClick={onClose}>
          Close
        </button>
      }
    >
      <div
        className="slds-is-relative"
        css={css`
          min-height: 20rem;
        `}
      >
        {loading && <Spinner />}
        {errorMessage && (
          <ScopedNotification theme="error" className="slds-m-bottom_small">
            {errorMessage}
          </ScopedNotification>
        )}
        <Tabs
          initialActiveId="trace-flags"
          tabs={[
            {
              id: 'trace-flags',
              title: `Active Trace Flags (${activeCount})`,
              content: <TraceFlagsTab org={org} traceFlagsState={traceFlagsState} onTraceFlagSaved={onTraceFlagSaved} />,
            },
            {
              id: 'debug-levels',
              title: `Debug Levels (${debugLevels.length})`,
              content: (
                <DebugLevelsTab
                  traceFlags={traceFlags}
                  debugLevels={debugLevels}
                  loading={loading}
                  refresh={refresh}
                  saveDebugLevel={saveDebugLevel}
                  deleteDebugLevel={deleteDebugLevel}
                />
              ),
            },
          ]}
        />
      </div>
    </Modal>
  );
};

interface TraceFlagsTabProps {
  org: SalesforceOrgUi;
  traceFlagsState: UseTraceFlagsResult;
  onTraceFlagSaved?: (info: TraceFlagSavedInfo) => void;
}

const TraceFlagsTab: FunctionComponent<TraceFlagsTabProps> = ({ org, traceFlagsState, onTraceFlagSaved }) => {
  const {
    traceFlags,
    activeTraceFlags,
    now,
    debugLevels,
    loading,
    refresh,
    saveTraceFlag,
    renewTraceFlag,
    deleteTraceFlag,
    saveDebugLevel,
  } = traceFlagsState;
  const writeAccess = useOperationAccess('records.write');
  const deleteAccess = useOperationAccess('records.delete');
  const [filter, setFilter] = useState<TraceFlagFilter>('ACTIVE');
  const [formState, setFormState] = useState<TraceFlagFormState>({ open: false });
  const [busyTraceFlagId, setBusyTraceFlagId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const activeTraceFlagIds = new Set(activeTraceFlags.map(({ Id }) => Id));
  const visibleTraceFlags = filter === 'ACTIVE' ? activeTraceFlags : traceFlags;
  const expiredCount = traceFlags.length - activeTraceFlags.length;

  function handleSaved(info: TraceFlagSavedInfo) {
    setFormState({ open: false });
    fireToast({
      type: 'success',
      message: `Trace flag enabled for ${info.tracedEntityName} for ${formatDurationMinutes(info.durationMinutes)}.`,
    });
    onTraceFlagSaved?.(info);
  }

  async function handleRenew(traceFlag: TraceFlagRecord, additionalMinutes: number) {
    try {
      setBusyTraceFlagId(traceFlag.Id);
      setActionError(null);
      const { expirationDate } = await renewTraceFlag(traceFlag, additionalMinutes);
      fireToast({
        type: 'success',
        message: `Trace flag for ${getTracedEntityName(traceFlag)} now expires at ${format(expirationDate, 'p')}.`,
      });
    } catch (ex) {
      setActionError(getErrorMessage(ex));
    } finally {
      setBusyTraceFlagId(null);
    }
  }

  async function handleDelete(traceFlag: TraceFlagRecord) {
    const confirmed = await ConfirmationModalPromise({
      header: 'Delete trace flag',
      content: `Stop tracing ${getTracedEntityName(traceFlag)} and delete this trace flag? Existing logs are not deleted.`,
      confirm: 'Delete',
    });
    if (!confirmed) {
      return;
    }
    try {
      setBusyTraceFlagId(traceFlag.Id);
      setActionError(null);
      await deleteTraceFlag(traceFlag.Id);
      if (formState.open && formState.traceFlag?.Id === traceFlag.Id) {
        setFormState({ open: false });
      }
    } catch (ex) {
      setActionError(getErrorMessage(ex));
    } finally {
      setBusyTraceFlagId(null);
    }
  }

  return (
    <div>
      <div className="slds-grid slds-grid_vertical-align-end slds-wrap slds-m-bottom_small">
        <DisabledReasonButton
          className="slds-button slds-button_brand"
          tooltipClassName="slds-m-right_medium"
          disabled={(formState.open && !formState.traceFlag) || !writeAccess.allowed}
          disabledReason={writeAccess.deniedReason}
          onClick={() => setFormState({ open: true, traceFlag: null })}
        >
          <Icon type="utility" icon="add" className="slds-button__icon slds-button__icon_left" omitContainer />
          Add Trace Flag
        </DisabledReasonButton>
        <RadioGroup label="Filter" hideLabel isButtonGroup>
          <RadioButton
            name="trace-flag-filter"
            label="Active only"
            value="ACTIVE"
            checked={filter === 'ACTIVE'}
            onChange={(value) => setFilter(value as TraceFlagFilter)}
          />
          <RadioButton
            name="trace-flag-filter"
            label={`Include expired (${expiredCount})`}
            value="ALL"
            checked={filter === 'ALL'}
            onChange={(value) => setFilter(value as TraceFlagFilter)}
          />
        </RadioGroup>
        <button
          type="button"
          className={`${ICON_BUTTON_CLASS} slds-col_bump-left`}
          title="Refresh"
          disabled={loading}
          onClick={() => refresh()}
        >
          <Icon type="utility" icon="refresh" className="slds-button__icon" omitContainer description="Refresh" />
        </button>
      </div>

      {actionError && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {actionError}
        </ScopedNotification>
      )}

      {formState.open && (
        <TraceFlagForm
          // Remount when switching between add and editing different rows so the form resets
          key={formState.traceFlag?.Id ?? 'new'}
          org={org}
          traceFlag={formState.traceFlag}
          traceFlags={traceFlags}
          debugLevels={debugLevels}
          saveTraceFlag={saveTraceFlag}
          saveDebugLevel={saveDebugLevel}
          onSaved={handleSaved}
          onCancel={() => setFormState({ open: false })}
        />
      )}

      <table className="slds-table slds-table_cell-buffer slds-table_bordered" aria-label="Trace flags">
        <thead>
          <tr className="slds-line-height_reset">
            <th scope="col">Entity</th>
            <th scope="col">Type</th>
            <th scope="col">Debug Level</th>
            <th scope="col">Expires</th>
            <th scope="col">
              <span className="slds-assistive-text">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {!visibleTraceFlags.length && (
            <tr>
              <td colSpan={5} className="slds-text-align_center slds-text-color_weak slds-p-vertical_medium">
                {filter === 'ACTIVE' ? 'No active trace flags.' : 'No trace flags.'}
              </td>
            </tr>
          )}
          {visibleTraceFlags.map((traceFlag) => {
            const isActive = activeTraceFlagIds.has(traceFlag.Id);
            const isBusy = busyTraceFlagId === traceFlag.Id;
            const entityName = getTracedEntityName(traceFlag);
            return (
              <tr key={traceFlag.Id} className="slds-hint-parent">
                <th scope="row">
                  <div className="slds-truncate" title={entityName}>
                    {entityName}
                    {traceFlag.TracedEntityId === org.userId && <span className="slds-text-color_weak"> (Me)</span>}
                  </div>
                </th>
                <td>{getTraceFlagLogTypeLabel(traceFlag.LogType)}</td>
                <td>
                  <div className="slds-truncate" title={traceFlag.DebugLevel?.DeveloperName}>
                    {traceFlag.DebugLevel?.DeveloperName || traceFlag.DebugLevelId}
                  </div>
                </td>
                <td title={format(parseISO(traceFlag.ExpirationDate), 'PPpp')}>
                  <span className={isActive ? undefined : 'slds-text-color_weak'}>
                    {formatTraceFlagExpiration(traceFlag.ExpirationDate, now)}
                  </span>
                </td>
                <td css={actionsCellCss}>
                  {isBusy && <Spinner size="x-small" inline />}
                  {isActive ? (
                    <>
                      <DisabledReasonButton
                        className="slds-button slds-button_neutral slds-m-left_xx-small"
                        disabled={isBusy || !writeAccess.allowed}
                        disabledReason={writeAccess.deniedReason}
                        aria-label={`Extend trace flag for ${entityName} by 1 hour`}
                        onClick={() => handleRenew(traceFlag, 60)}
                      >
                        +1h
                      </DisabledReasonButton>
                      <DisabledReasonButton
                        className="slds-button slds-button_neutral slds-m-left_xx-small"
                        disabled={isBusy || !writeAccess.allowed}
                        disabledReason={writeAccess.deniedReason}
                        aria-label={`Extend trace flag for ${entityName} by 3 hours`}
                        onClick={() => handleRenew(traceFlag, 180)}
                      >
                        +3h
                      </DisabledReasonButton>
                    </>
                  ) : (
                    <DisabledReasonButton
                      className="slds-button slds-button_neutral slds-m-left_xx-small"
                      disabled={isBusy || !writeAccess.allowed}
                      disabledReason={writeAccess.deniedReason}
                      aria-label={`Renew trace flag for ${entityName} for ${formatDurationMinutes(DEFAULT_DURATION_MINUTES)}`}
                      onClick={() => handleRenew(traceFlag, DEFAULT_DURATION_MINUTES)}
                    >
                      Renew
                    </DisabledReasonButton>
                  )}
                  <DisabledReasonButton
                    className={ICON_BUTTON_CLASS}
                    tooltip="Edit"
                    disabled={isBusy || !writeAccess.allowed}
                    disabledReason={writeAccess.deniedReason}
                    onClick={() => setFormState({ open: true, traceFlag })}
                  >
                    <Icon
                      type="utility"
                      icon="edit"
                      className="slds-button__icon"
                      omitContainer
                      description={`Edit trace flag for ${entityName}`}
                    />
                  </DisabledReasonButton>
                  <DisabledReasonButton
                    className={ICON_BUTTON_CLASS}
                    tooltip="Delete"
                    disabled={isBusy || !deleteAccess.allowed}
                    disabledReason={deleteAccess.deniedReason}
                    onClick={() => handleDelete(traceFlag)}
                  >
                    <Icon
                      type="utility"
                      icon="delete"
                      className="slds-button__icon"
                      omitContainer
                      description={`Delete trace flag for ${entityName}`}
                    />
                  </DisabledReasonButton>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

interface DebugLevelsTabProps {
  traceFlags: TraceFlagRecord[];
  debugLevels: DebugLevel[];
  loading: boolean;
  refresh: UseTraceFlagsResult['refresh'];
  saveDebugLevel: UseTraceFlagsResult['saveDebugLevel'];
  deleteDebugLevel: UseTraceFlagsResult['deleteDebugLevel'];
}

const DebugLevelsTab: FunctionComponent<DebugLevelsTabProps> = ({
  traceFlags,
  debugLevels,
  loading,
  refresh,
  saveDebugLevel,
  deleteDebugLevel,
}) => {
  const writeAccess = useOperationAccess('records.write');
  const deleteAccess = useOperationAccess('records.delete');
  const [editorState, setEditorState] = useState<DebugLevelEditorState>({ open: false });
  const [busyDebugLevelId, setBusyDebugLevelId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function handleDelete(debugLevel: DebugLevel) {
    const referencingTraceFlagCount = traceFlags.filter(({ DebugLevelId }) => DebugLevelId === debugLevel.Id).length;
    const confirmed = await ConfirmationModalPromise({
      header: 'Delete debug level',
      content: (
        <div>
          <p>
            Are you sure you want to delete <strong>{debugLevel.DeveloperName}</strong>?
          </p>
          {referencingTraceFlagCount > 0 && (
            <ScopedNotification theme="warning" className="slds-m-top_small">
              Salesforce will also delete {referencingTraceFlagCount} trace{' '}
              {referencingTraceFlagCount === 1 ? 'flag that uses' : 'flags that use'} this debug level.
            </ScopedNotification>
          )}
        </div>
      ),
      confirm: 'Delete',
    });
    if (!confirmed) {
      return;
    }
    try {
      setBusyDebugLevelId(debugLevel.Id);
      setActionError(null);
      await deleteDebugLevel(debugLevel.Id);
      if (editorState.open && editorState.debugLevel?.Id === debugLevel.Id) {
        setEditorState({ open: false });
      }
    } catch (ex) {
      setActionError(getErrorMessage(ex));
    } finally {
      setBusyDebugLevelId(null);
    }
  }

  return (
    <div>
      <div className="slds-grid slds-grid_vertical-align-end slds-m-bottom_small">
        <DisabledReasonButton
          className="slds-button slds-button_brand"
          disabled={(editorState.open && editorState.mode === 'create') || !writeAccess.allowed}
          disabledReason={writeAccess.deniedReason}
          onClick={() => setEditorState({ open: true, mode: 'create', debugLevel: null })}
        >
          <Icon type="utility" icon="add" className="slds-button__icon slds-button__icon_left" omitContainer />
          New Debug Level
        </DisabledReasonButton>
        <button
          type="button"
          className={`${ICON_BUTTON_CLASS} slds-col_bump-left`}
          title="Refresh"
          disabled={loading}
          onClick={() => refresh()}
        >
          <Icon type="utility" icon="refresh" className="slds-button__icon" omitContainer description="Refresh" />
        </button>
      </div>

      {actionError && (
        <ScopedNotification theme="error" className="slds-m-bottom_small">
          {actionError}
        </ScopedNotification>
      )}

      {editorState.open && (
        <div className="slds-m-bottom_small">
          <DebugLevelEditor
            key={`${editorState.mode}-${editorState.debugLevel?.Id ?? 'new'}`}
            mode={editorState.mode}
            debugLevel={editorState.debugLevel}
            existingDeveloperNames={debugLevels.map(({ DeveloperName }) => DeveloperName)}
            onSave={async (input) => {
              await saveDebugLevel(input);
              setEditorState({ open: false });
            }}
            onCancel={() => setEditorState({ open: false })}
          />
        </div>
      )}

      <table className="slds-table slds-table_cell-buffer slds-table_bordered slds-table_fixed-layout" aria-label="Debug levels">
        <thead>
          <tr className="slds-line-height_reset">
            <th scope="col" style={{ width: '14rem' }}>
              Name
            </th>
            <th scope="col">Levels</th>
            <th scope="col" style={{ width: '7rem' }}>
              Trace Flags
            </th>
            <th scope="col" style={{ width: '8rem' }}>
              <span className="slds-assistive-text">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {!debugLevels.length && (
            <tr>
              <td colSpan={4} className="slds-text-align_center slds-text-color_weak slds-p-vertical_medium">
                No debug levels exist in this org.
              </td>
            </tr>
          )}
          {debugLevels.map((debugLevel) => {
            const isBusy = busyDebugLevelId === debugLevel.Id;
            const traceFlagCount = traceFlags.filter(({ DebugLevelId }) => DebugLevelId === debugLevel.Id).length;
            return (
              <tr key={debugLevel.Id} className="slds-hint-parent">
                <th scope="row">
                  <div className="slds-truncate" title={debugLevel.DeveloperName}>
                    {debugLevel.DeveloperName}
                  </div>
                  {debugLevel.MasterLabel && debugLevel.MasterLabel !== debugLevel.DeveloperName && (
                    <div className="slds-truncate slds-text-body_small slds-text-color_weak" title={debugLevel.MasterLabel}>
                      {debugLevel.MasterLabel}
                    </div>
                  )}
                </th>
                <td>
                  <div className="slds-cell-wrap slds-text-body_small">
                    <DebugLevelSummary debugLevel={debugLevel} />
                  </div>
                </td>
                <td>{traceFlagCount}</td>
                <td css={actionsCellCss}>
                  {isBusy && <Spinner size="x-small" inline />}
                  <DisabledReasonButton
                    className={ICON_BUTTON_CLASS}
                    tooltip="Edit"
                    disabled={isBusy || !writeAccess.allowed}
                    disabledReason={writeAccess.deniedReason}
                    onClick={() => setEditorState({ open: true, mode: 'edit', debugLevel })}
                  >
                    <Icon
                      type="utility"
                      icon="edit"
                      className="slds-button__icon"
                      omitContainer
                      description={`Edit ${debugLevel.DeveloperName}`}
                    />
                  </DisabledReasonButton>
                  <DisabledReasonButton
                    className={ICON_BUTTON_CLASS}
                    tooltip="Clone"
                    disabled={isBusy || !writeAccess.allowed}
                    disabledReason={writeAccess.deniedReason}
                    onClick={() => setEditorState({ open: true, mode: 'clone', debugLevel })}
                  >
                    <Icon
                      type="utility"
                      icon="copy"
                      className="slds-button__icon"
                      omitContainer
                      description={`Clone ${debugLevel.DeveloperName}`}
                    />
                  </DisabledReasonButton>
                  <DisabledReasonButton
                    className={ICON_BUTTON_CLASS}
                    tooltip="Delete"
                    disabled={isBusy || !deleteAccess.allowed}
                    disabledReason={deleteAccess.deniedReason}
                    onClick={() => handleDelete(debugLevel)}
                  >
                    <Icon
                      type="utility"
                      icon="delete"
                      className="slds-button__icon"
                      omitContainer
                      description={`Delete ${debugLevel.DeveloperName}`}
                    />
                  </DisabledReasonButton>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

export default TraceFlagsModal;
