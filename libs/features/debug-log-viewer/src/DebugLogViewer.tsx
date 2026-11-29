import { css } from '@emotion/react';
import {
  ApexLogInspector,
  ApexLogInspectorMode,
  ApexLogUploadModal,
  ApexLogUploadModalTab,
  LOCAL_LOG_ACCEPT,
  LocalApexLogInput,
  MAX_LOCAL_LOG_SIZE_MB,
} from '@jetstream/feature/apex-log-analyzer';
import { MIME_TYPES, TITLES } from '@jetstream/shared/constants';
import { decodeTextFile, fetchActiveLog, saveFile, useNonInitialEffect, useObservable, useTitle } from '@jetstream/shared/ui-utils';
import { SplitWrapper as Split } from '@jetstream/splitjs';
import { InputReadFileContent, ListItem, SalesforceOrgUi } from '@jetstream/types';
import {
  AutoFullHeightContainer,
  Card,
  CopyToClipboard,
  dataTableFileSizeFormatter,
  FileDropTarget,
  Grid,
  Icon,
  Picklist,
  SalesforceLogin,
  ScopedNotification,
  Spinner,
  Tooltip,
  useAnnouncer,
  ViewDocsLink,
} from '@jetstream/ui';
import { fromJetstreamEvents, isAsyncJob, RequireMetadataApiBanner } from '@jetstream/ui-core';
import {
  applicationCookieState,
  selectedOrgStateWithoutPlaceholder,
  selectSkipFrontdoorAuth,
  useCanPerformOperation,
} from '@jetstream/ui/app-state';
import classNames from 'classnames';
import { formatDate } from 'date-fns/format';
import { useAtomValue } from 'jotai';
import { Fragment, FunctionComponent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { filter } from 'rxjs/operators';
import DebugLogViewerAutoTrace from './DebugLogViewerAutoTrace';
import DebugLogViewerTable, { DebugLogRow, LocalDebugLogRow } from './DebugLogViewerTable';
import DebugLogViewerTraceButton from './DebugLogViewerTraceButton';
import PurgeLogsModal from './PurgeLogsModal';
import TraceFlagsModal from './TraceFlagsModal';
import { useDebugLogs } from './useDebugLogs';
import { useTraceFlags } from './useTraceFlags';

const SPLIT_SIZES_STORAGE_KEY = 'jetstream:debug-log-viewer:split-sizes';
const DEFAULT_SPLIT_SIZES = [38, 62];
const MAX_LOCAL_LOGS = 10;
const LOCAL_LOG_ID_PREFIX = 'local-';
const INSPECTOR_HEIGHT = 'calc(100vh - 16.5rem)';

const USER_FILTER_MINE = 'mine';
const USER_FILTER_ALL = 'all';
const USER_FILTER_PREFIX = 'user:';

interface LocalApexLog extends LocalApexLogInput {
  id: string;
  size: number;
  addedAt: string;
}

/**
 * The log list pane can be dragged narrower than its header buttons. The card title has a zero flex-basis, so the
 * header never considers it too wide to share a line with the buttons and they end up drawn on top of it. Sizing the
 * title from its content makes the buttons wrap below it instead.
 */
const LOG_LIST_CARD_STYLES = css`
  > .slds-card > .slds-card__header .slds-media__body {
    flex-basis: auto;
  }
`;

function readSplitSizes(): number[] {
  try {
    const sizes = JSON.parse(localStorage.getItem(SPLIT_SIZES_STORAGE_KEY) || 'null');
    if (Array.isArray(sizes) && sizes.length === 2 && sizes.every((size) => typeof size === 'number' && size > 5 && size < 95)) {
      return sizes;
    }
  } catch {
    // ignore unavailable or malformed storage
  }
  return DEFAULT_SPLIT_SIZES;
}

function saveSplitSizes(sizes: number[]) {
  try {
    localStorage.setItem(SPLIT_SIZES_STORAGE_KEY, JSON.stringify(sizes.map((size) => Math.round(size * 10) / 10)));
  } catch {
    // ignore unavailable storage
  }
}

function toLocalLogRow({ id, name, source, size, addedAt }: LocalApexLog): LocalDebugLogRow {
  return {
    Id: id,
    isLocal: true,
    'LogUser.Name': source === 'file' ? 'Local File' : 'Pasted Log',
    Application: 'Local',
    Operation: name,
    LogLength: dataTableFileSizeFormatter(size),
    LastModifiedDate: addedAt,
  };
}

export interface DebugLogViewerProps {}

export const DebugLogViewer: FunctionComponent<DebugLogViewerProps> = () => {
  useTitle(TITLES.DEBUG_LOGS);
  const isMounted = useRef(true);
  const logCache = useRef<Record<string, string>>({});
  const localLogCounter = useRef(0);
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);
  const selectedOrgOrUndefined = useAtomValue(selectedOrgStateWithoutPlaceholder);
  // An org with a connection problem cannot fetch logs - treat it as no org so local analysis still works
  const selectedOrg: SalesforceOrgUi | null =
    selectedOrgOrUndefined && !selectedOrgOrUndefined.connectionError ? selectedOrgOrUndefined : null;
  const hasOrgConnectionError = !!selectedOrgOrUndefined?.connectionError;
  const canDeleteRecords = useCanPerformOperation('records.delete');

  const [userFilter, setUserFilter] = useState(USER_FILTER_MINE);
  /** Users seen in loaded logs, offered as specific-user filter options */
  const [knownUsers, setKnownUsers] = useState<Record<string, string>>({});
  const [loadingLog, setLoadingLog] = useState(false);
  const [logLoadError, setLogLoadError] = useState<string | null>(null);
  const [activeLogId, setActiveLogId] = useState<string | null>(null);
  /** Log text tagged with the log it belongs to, so a previous log is never shown (or analyzed) while the next one loads */
  const [loadedLog, setLoadedLog] = useState<{ logId: string; text: string } | null>(null);
  const activeLog = loadedLog && loadedLog.logId === activeLogId ? loadedLog.text : '';
  /** The log id `loadActiveLog` is currently loading, so a superseded request never updates the pane */
  const requestedLogId = useRef<string | null>(null);
  const [localLogs, setLocalLogs] = useState<LocalApexLog[]>([]);
  const activeLocalLog = activeLogId ? localLogs.find(({ id }) => id === activeLogId) : undefined;
  const [inspectorMode, setInspectorMode] = useState<ApexLogInspectorMode>('raw');
  const [splitSizes, setSplitSizes] = useState<number[]>(readSplitSizes);
  const [isInspectorMaximized, setIsInspectorMaximized] = useState(false);
  const [uploadModalTab, setUploadModalTab] = useState<ApexLogUploadModalTab | null>(null);
  const [purgeModalOpen, setPurgeModalOpen] = useState(false);
  const [traceFlagsModalOpen, setTraceFlagsModalOpen] = useState(false);
  const traceFlagsState = useTraceFlags(selectedOrg);

  // Activating a log row loads it into the pane on the right with no visible focus change —
  // announce each load (the live region clears then re-sets, so a repeat message is still spoken)
  const { announce, announcer } = useAnnouncer();
  const activeOrgId = useRef(selectedOrg?.uniqueId);
  const bulkDeleteJob = useObservable(
    fromJetstreamEvents.getObservable('jobFinished').pipe(filter((ev) => isAsyncJob(ev) && ev.type === 'BulkDelete')),
  );

  const userIdFilter =
    userFilter === USER_FILTER_MINE
      ? selectedOrg?.userId
      : userFilter.startsWith(USER_FILTER_PREFIX)
        ? userFilter.slice(USER_FILTER_PREFIX.length)
        : undefined;

  const { togglePause, fetchLogs, isPaused, loading, lastChecked, logs, pollInterval } = useDebugLogs(selectedOrg, {
    limit: userFilter === USER_FILTER_MINE ? 100 : 200,
    userId: userIdFilter,
  });
  const [pollTitle] = useState(() => `Checking for new logs every ${pollInterval / 1000} seconds`);
  const [viewedLogIds, setViewedLogIds] = useState<Set<string>>(new Set());

  const logRows = useMemo<DebugLogRow[]>(
    () => [
      ...localLogs.map(toLocalLogRow),
      ...logs.map((log) => ({
        ...log,
        LogLength: dataTableFileSizeFormatter(log.LogLength),
        viewed: viewedLogIds.has(log.Id),
        'LogUser.Id': log.LogUser.Id,
        'LogUser.Name': log.LogUser.Name,
        'LogUser.Username': log.LogUser.Username,
      })),
    ],
    [localLogs, logs, viewedLogIds],
  );

  const userFilterItems = useMemo<ListItem[]>(
    () => [
      { id: USER_FILTER_MINE, value: USER_FILTER_MINE, label: 'My Logs' },
      { id: USER_FILTER_ALL, value: USER_FILTER_ALL, label: 'All Users' },
      ...Object.entries(knownUsers)
        .filter(([userId]) => userId !== selectedOrg?.userId)
        .sort(([, nameA], [, nameB]) => nameA.localeCompare(nameB))
        .map(([userId, name]) => ({ id: `${USER_FILTER_PREFIX}${userId}`, value: userId, label: name })),
    ],
    [knownUsers, selectedOrg?.userId],
  );

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (bulkDeleteJob) {
      fetchLogs(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulkDeleteJob]);

  useEffect(() => {
    if (!logs.length) {
      return;
    }
    setKnownUsers((prev) => {
      const missing = logs.filter(({ LogUser }) => LogUser?.Id && !prev[LogUser.Id]);
      if (!missing.length) {
        return prev;
      }
      return missing.reduce((output, { LogUser }) => ({ ...output, [LogUser.Id]: LogUser.Name }), prev);
    });
  }, [logs]);

  useNonInitialEffect(() => {
    logCache.current = {};
    activeOrgId.current = selectedOrg?.uniqueId;
    setViewedLogIds(new Set());
    setKnownUsers({});
    setUserFilter(USER_FILTER_MINE);
    // Local logs do not belong to an org, so only an org log is deselected
    setActiveLogId((prevId) => (localLogs.some(({ id }) => id === prevId) ? prevId : null));
    // Only an org change resets state, `localLogs` is read for the lookup
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedOrg?.uniqueId]);

  const loadActiveLog = useCallback(async () => {
    requestedLogId.current = activeLogId;
    // A superseded request no longer clears its own spinner, so every new request starts from not-loading
    setLoadingLog(false);
    if (!activeLogId) {
      setLoadedLog(null);
      return;
    }
    setLogLoadError(null);
    if (activeLocalLog) {
      setLoadedLog({ logId: activeLocalLog.id, text: activeLocalLog.logText });
      announce(`${activeLocalLog.name} loaded in the viewer panel`);
      return;
    }
    const log = logs.find(({ Id }) => Id === activeLogId);
    const logName = log ? `${log.Operation} log from ${log.LogUser.Name}` : 'Debug log';
    if (logCache.current[activeLogId]) {
      setLoadedLog({ logId: activeLogId, text: logCache.current[activeLogId] });
      announce(`${logName} loaded in the viewer panel`);
      return;
    }
    if (!selectedOrg) {
      return;
    }
    try {
      const orgId = selectedOrg.uniqueId;
      setLoadingLog(true);
      const results = await fetchActiveLog(selectedOrg, activeLogId);
      if (isMounted.current) {
        if (requestedLogId.current === activeLogId) {
          setLoadedLog({ logId: activeLogId, text: results });
          announce(`${logName} loaded in the viewer panel`);
        }
        if (activeOrgId.current === orgId) {
          logCache.current = { ...logCache.current, [activeLogId]: results };
          setViewedLogIds((prev) => new Set(prev).add(activeLogId));
        }
      }
    } catch {
      if (isMounted.current && requestedLogId.current === activeLogId) {
        setLoadedLog(null);
        setLogLoadError('This log could not be loaded. It may have been deleted.');
        announce(`${logName} could not be loaded`);
      }
    } finally {
      if (isMounted.current && requestedLogId.current === activeLogId) {
        setLoadingLog(false);
      }
    }
    // `activeLocalLog`/`logs` are read for lookups only, a new poll result must not reload the active log
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedOrg, activeLogId, announce]);

  useEffect(() => {
    loadActiveLog();
  }, [loadActiveLog]);

  const addLocalLog = useCallback((input: LocalApexLogInput) => {
    localLogCounter.current++;
    const localLog: LocalApexLog = {
      ...input,
      id: `${LOCAL_LOG_ID_PREFIX}${localLogCounter.current}`,
      size: new Blob([input.logText]).size,
      addedAt: new Date().toISOString(),
    };
    setLocalLogs((prev) => [localLog, ...prev].slice(0, MAX_LOCAL_LOGS));
    setActiveLogId(localLog.id);
    setUploadModalTab(null);
  }, []);

  const handleDroppedFile = useCallback(
    ({ filename, content }: InputReadFileContent) => {
      addLocalLog({ name: filename, logText: typeof content === 'string' ? content : decodeTextFile(content), source: 'file' });
    },
    [addLocalLog],
  );

  const handleRemoveLocalLog = useCallback((row: LocalDebugLogRow) => {
    setLocalLogs((prev) => prev.filter(({ id }) => id !== row.Id));
    setActiveLogId((prevId) => (prevId === row.Id ? null : prevId));
  }, []);

  const handleSplitDragEnd = useCallback((sizes: number[]) => {
    setSplitSizes(sizes);
    saveSplitSizes(sizes);
  }, []);

  const activeLogRow = activeLogId ? logRows.find(({ Id }) => Id === activeLogId) : undefined;

  function downloadActiveLog() {
    if (activeLog && !loadingLog) {
      const filename = activeLocalLog ? activeLocalLog.name : `log-${activeLogId}.log`;
      saveFile(activeLog, filename.endsWith('.log') || filename.endsWith('.txt') ? filename : `${filename}.log`, MIME_TYPES.PLAN_TEXT);
    }
  }

  const logListCard = (
    <div className="slds-p-horizontal_x-small" css={LOG_LIST_CARD_STYLES}>
      <Card
        className="h-100"
        icon={{ type: 'standard', icon: 'feed' }}
        title={
          <Grid vertical>
            <div>Debug Logs</div>
            <ViewDocsLink textReset path="/developer/debug-logs" />
          </Grid>
        }
        actions={
          <Fragment>
            <DebugLogViewerTraceButton
              org={selectedOrg}
              activeCount={traceFlagsState.activeCount}
              currentUserExpiration={traceFlagsState.currentUserExpiration}
              loading={traceFlagsState.loading}
              onClick={() => setTraceFlagsModalOpen(true)}
            />
            <button type="button" className="slds-button slds-button_neutral slds-m-left_x-small" onClick={() => setUploadModalTab('file')}>
              <Icon type="utility" icon="upload" className="slds-button__icon slds-button__icon_left" omitContainer />
              Open Log
            </button>
            {canDeleteRecords && (
              <button
                type="button"
                className="slds-button slds-button_neutral slds-m-left_x-small"
                disabled={!selectedOrg}
                onClick={() => setPurgeModalOpen(true)}
              >
                Delete Logs
              </button>
            )}
          </Fragment>
        }
      >
        <Fragment>
          {!selectedOrg && (
            <ScopedNotification theme={hasOrgConnectionError ? 'warning' : 'info'} className="slds-m-bottom_x-small">
              {hasOrgConnectionError
                ? 'The selected org has a connection problem. Reconnect it to capture live logs, or open a .log file to analyze locally.'
                : 'Select or connect a Salesforce org to capture live logs, or drop or open a .log file to analyze locally.'}
            </ScopedNotification>
          )}
          {selectedOrg && (
            <>
              <SalesforceLogin
                className="slds-m-right_x-small"
                serverUrl={serverUrl}
                org={selectedOrg}
                skipFrontDoorAuth={skipFrontDoorAuth}
                returnUrl="/lightning/setup/ApexDebugLogs/home"
                omitIcon
                title="View debug logs in Salesforce"
              >
                View debug logs in Salesforce
              </SalesforceLogin>
              <Grid align="spread" verticalAlign="center" className="slds-m-bottom_xx-small">
                <div
                  css={css`
                    min-width: 12rem;
                  `}
                >
                  <Picklist
                    label="Show logs from"
                    hideLabel
                    items={userFilterItems}
                    selectedItemIds={[userFilter]}
                    allowDeselection={false}
                    disabled={loadingLog}
                    onChange={([item]) => setUserFilter(item?.id ?? USER_FILTER_MINE)}
                  />
                </div>
                <Grid verticalAlign="center">
                  {lastChecked && (
                    <>
                      <Tooltip content={isPaused ? 'Resume checking for logs' : 'Pause checking for new logs'}>
                        <button
                          className="slds-button slds-button_icon slds-button_icon-container slds-m-around_xxx-small"
                          onClick={() => togglePause()}
                        >
                          <Icon
                            type="utility"
                            icon={isPaused ? 'play' : 'pause'}
                            description={isPaused ? 'Resume checking for logs' : 'Pause checking for new logs'}
                            className="slds-button__icon"
                            omitContainer
                          />
                        </button>
                      </Tooltip>
                      <p title={pollTitle} className="slds-text-color_weak slds-truncate">
                        <button
                          className="slds-button slds-button_icon slds-button_icon-container slds-m-around_xxx-small"
                          onClick={() => fetchLogs()}
                        >
                          <Icon
                            type="utility"
                            icon="refresh"
                            description="Check for new logs"
                            className={classNames('slds-button__icon', { spin: loading })}
                            omitContainer
                          />
                        </button>
                        Last Checked {formatDate(lastChecked, 'h:mm:ss')}
                      </p>
                    </>
                  )}
                </Grid>
              </Grid>
            </>
          )}
          <DebugLogViewerTable
            logs={logRows}
            activeLogId={activeLogId}
            onRowSelection={(row) => setActiveLogId(row.Id)}
            onRemoveLocalLog={handleRemoveLocalLog}
          />
        </Fragment>
      </Card>
    </div>
  );

  const emptyState = (
    <div className="slds-p-around_large slds-text-align_center">
      <p className="slds-text-heading_small slds-m-bottom_small">
        {selectedOrg ? 'Select a log from the list to view it' : 'Open a debug log to view and analyze it'}
      </p>
      <div
        className="slds-box slds-p-around_large"
        css={css`
          max-width: 32rem;
          margin-inline: auto;
          border-style: dashed;
        `}
      >
        <Icon type="utility" icon="upload" className="slds-icon slds-icon-text-default slds-icon_small slds-m-bottom_x-small" />
        <p className="slds-m-bottom_small">Drop a .log or .txt file anywhere on this page, or</p>
        <div
          className="slds-grid slds-grid_align-center slds-wrap"
          css={css`
            gap: 0.5rem;
          `}
        >
          <button type="button" className="slds-button slds-button_neutral" onClick={() => setUploadModalTab('file')}>
            Choose .log / .txt File
          </button>
          <button type="button" className="slds-button slds-button_neutral" onClick={() => setUploadModalTab('paste')}>
            Paste Raw Log
          </button>
        </div>
        <p className="slds-text-body_small slds-text-color_weak slds-m-top_small">
          Analyzed locally in your browser, log contents never leave your device.
        </p>
      </div>
    </div>
  );

  const inspectorCard = (
    <div className="slds-p-horizontal_x-small slds-is-relative">
      <Card
        className="h-100"
        icon={{ type: 'standard', icon: 'outcome' }}
        title={
          <div
            className="slds-truncate"
            title={activeLogRow ? `${activeLogRow.Operation} · ${activeLogRow['LogUser.Name'] ?? ''}` : undefined}
          >
            Log Results
            {activeLogRow && (
              <span className="slds-text-body_small slds-text-color_weak slds-m-left_x-small">
                {activeLogRow.Operation} · {activeLogRow['LogUser.Name']}
              </span>
            )}
          </div>
        }
        actions={
          <Fragment>
            <button className="slds-button" title="Download Log" onClick={() => downloadActiveLog()} disabled={!activeLog || loadingLog}>
              <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
              Download
            </button>
            <CopyToClipboard type="button" content={activeLog} disabled={!activeLog || loadingLog} />
            <Tooltip content={isInspectorMaximized ? 'Show log list' : 'Hide log list'}>
              <button
                type="button"
                className="slds-button slds-button_icon slds-button_icon-border-filled slds-m-left_x-small"
                aria-pressed={isInspectorMaximized}
                aria-label={isInspectorMaximized ? 'Show log list' : 'Hide log list'}
                onClick={() => setIsInspectorMaximized((prev) => !prev)}
              >
                <Icon
                  type="utility"
                  icon={isInspectorMaximized ? 'contract_alt' : 'expand_alt'}
                  className="slds-button__icon"
                  omitContainer
                />
              </button>
            </Tooltip>
          </Fragment>
        }
      >
        <div className="slds-p-top_xx-small">
          {loadingLog && <Spinner />}
          {logLoadError && (
            <ScopedNotification theme="error" className="slds-m-bottom_x-small">
              {logLoadError}
            </ScopedNotification>
          )}
          <ApexLogInspector
            logText={activeLog || null}
            cacheKey={activeLocalLog ? null : activeLogId}
            height={INSPECTOR_HEIGHT}
            label="Debug log"
            mode={inspectorMode}
            onModeChange={setInspectorMode}
            emptyState={!loadingLog && !logLoadError ? emptyState : null}
          />
        </div>
      </Card>
    </div>
  );

  return (
    <AutoFullHeightContainer fillHeight bottomBuffer={10} setHeightAttr className="slds-p-horizontal_x-small slds-scrollable_none">
      {selectedOrg && <RequireMetadataApiBanner />}
      {announcer}
      {/* Not gated by access profile, like Anonymous Apex and Apex Tests: this only traces the current user.
          Keyed by org so the trace flag is set up again for each org */}
      {selectedOrg && <DebugLogViewerAutoTrace key={selectedOrg.uniqueId} org={selectedOrg} onTraceFlagChange={traceFlagsState.refresh} />}
      <FileDropTarget
        accept={LOCAL_LOG_ACCEPT}
        maxAllowedSizeMB={MAX_LOCAL_LOG_SIZE_MB}
        label="Drop a Salesforce debug log to open"
        disabled={!!uploadModalTab}
        onReadFile={handleDroppedFile}
      />
      {uploadModalTab && <ApexLogUploadModal initialTab={uploadModalTab} onClose={() => setUploadModalTab(null)} onOpenLog={addLocalLog} />}
      {traceFlagsModalOpen && selectedOrg && (
        <TraceFlagsModal
          org={selectedOrg}
          traceFlagsState={traceFlagsState}
          onClose={() => setTraceFlagsModalOpen(false)}
          onTraceFlagSaved={({ isCurrentUser, tracedEntityId, tracedEntityName }) => {
            // Logs from another traced user only show up outside "My Logs"
            if (!isCurrentUser) {
              setKnownUsers((prev) => ({ ...prev, [tracedEntityId]: tracedEntityName }));
              setUserFilter((prev) => (prev === USER_FILTER_MINE ? USER_FILTER_ALL : prev));
            }
          }}
        />
      )}
      {purgeModalOpen && selectedOrg && <PurgeLogsModal selectedOrg={selectedOrg} onModalClose={() => setPurgeModalOpen(false)} />}
      {isInspectorMaximized ? (
        inspectorCard
      ) : (
        <Split
          sizes={splitSizes}
          minSize={[300, 400]}
          gutterSize={10}
          className="slds-gutters"
          onDragEnd={handleSplitDragEnd}
          css={css`
            display: flex;
            flex-direction: row;
          `}
        >
          {logListCard}
          {inspectorCard}
        </Split>
      )}
    </AutoFullHeightContainer>
  );
};

export default DebugLogViewer;
