import { css } from '@emotion/react';
import { Icon, RadioButton, RadioGroup, ScopedNotification, Spinner, Tabs, TabsRef } from '@jetstream/ui';
import { ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { useAnalyzedApexLog } from '../hooks/useAnalyzedApexLog';
import type { AnalyzedApexLog } from '../types/apex-log-analysis.types';
import { formatBytes } from '../utils/apex-log-format';
import { ApexLogAutomationTab } from './ApexLogAutomationTab';
import { ApexLogCallTreeTab } from './ApexLogCallTreeTab';
import { ApexLogDatabaseTab } from './ApexLogDatabaseTab';
import { ApexLogOverviewTab } from './ApexLogOverviewTab';
import { ApexLogRawView, JumpToLineRequest } from './ApexLogRawView';
import { AnalysisTabId, ApexLogSummaryStrip } from './ApexLogSummaryStrip';
import { ApexLogUserDebugTab } from './ApexLogUserDebugTab';

export type ApexLogInspectorMode = 'raw' | 'analysis';

/** Toggle icons follow the selected/unselected text color of the radio button */
const TOGGLE_ICON_CSS = css`
  fill: currentColor;
  width: 0.875rem;
  height: 0.875rem;
  vertical-align: -0.125rem;
`;

/** Height of the filter row above the raw log editor */
const RAW_FILTER_HEIGHT_PX = 40;

export interface ApexLogInspectorProps {
  logText: string | null | undefined;
  /** Stable id for the log, e.g. the ApexLog Id. A hash of the text is used when omitted */
  cacheKey?: string | null;
  /** Total height of the inspector content below the mode toggle, as a CSS length */
  height: string;
  /** Accessible name of the raw log editor */
  label?: string;
  /** Controlled mode. Defaults to uncontrolled, starting in raw mode */
  mode?: ApexLogInspectorMode;
  onModeChange?: (mode: ApexLogInspectorMode) => void;
  /** Rendered in place of the inspector when there is no log */
  emptyState?: ReactNode;
  /** Extra content rendered on the right side of the toolbar */
  toolbarActions?: ReactNode;
}

/**
 * Raw Monaco view of a debug log plus an opt-in analysis mode (summary, call tree, SOQL/DML, automation, debug statements).
 * Parsing only happens the first time analysis is requested for a log.
 */
export function ApexLogInspector({
  logText,
  cacheKey,
  height,
  label,
  mode: controlledMode,
  onModeChange,
  emptyState,
  toolbarActions,
}: ApexLogInspectorProps) {
  const id = useId();
  const tabsRef = useRef<TabsRef>(null);
  const [uncontrolledMode, setUncontrolledMode] = useState<ApexLogInspectorMode>('raw');
  const mode = controlledMode ?? uncontrolledMode;
  const [activeTab, setActiveTab] = useState<AnalysisTabId>('overview');
  const [jumpRequest, setJumpRequest] = useState<JumpToLineRequest | null>(null);
  const jumpRequestIdRef = useRef(0);

  // A pending jump belongs to the log it was requested from
  useEffect(() => {
    setJumpRequest(null);
  }, [logText, cacheKey]);

  const handleJumpHandled = useCallback(() => setJumpRequest(null), []);

  const { status, analysis, errorMessage, retry } = useAnalyzedApexLog({ logText, cacheKey, enabled: mode === 'analysis' });

  const setMode = useCallback(
    (value: ApexLogInspectorMode) => {
      setUncontrolledMode(value);
      onModeChange?.(value);
    },
    [onModeChange],
  );

  const handleJumpToLine = useCallback(
    (lineNumber: number) => {
      jumpRequestIdRef.current++;
      setJumpRequest({ lineNumber, requestId: jumpRequestIdRef.current });
      setMode('raw');
    },
    [setMode],
  );

  const handleNavigate = useCallback((tab: AnalysisTabId) => {
    setActiveTab(tab);
    tabsRef.current?.changeTab(tab);
  }, []);

  if (!logText) {
    return <>{emptyState ?? null}</>;
  }

  return (
    <div className="slds-grid slds-grid_vertical">
      <div className="slds-grid slds-grid_vertical-align-center slds-m-bottom_x-small slds-wrap">
        <RadioGroup isButtonGroup label="Log view" hideLabel>
          <RadioButton
            id={`${id}-raw`}
            name={`${id}-mode`}
            label={
              <>
                <Icon
                  type="utility"
                  icon="text"
                  className="slds-icon slds-icon_xx-small slds-m-right_x-small"
                  css={TOGGLE_ICON_CSS}
                  omitContainer
                />
                Raw Log
              </>
            }
            value="raw"
            checked={mode === 'raw'}
            onChange={() => setMode('raw')}
          />
          <RadioButton
            id={`${id}-analysis`}
            name={`${id}-mode`}
            label={
              <>
                <Icon
                  type="utility"
                  icon="chart"
                  className="slds-icon slds-icon_xx-small slds-m-right_x-small"
                  css={TOGGLE_ICON_CSS}
                  omitContainer
                />
                Analyze
              </>
            }
            value="analysis"
            checked={mode === 'analysis'}
            onChange={() => setMode('analysis')}
          />
        </RadioGroup>
        {mode === 'analysis' && analysis && (
          <span className="slds-text-color_weak slds-text-body_small slds-m-left_small">
            {analysis.lineCount.toLocaleString()} lines · {formatBytes(analysis.byteLength)} · analyzed in{' '}
            {analysis.parseTimeMs.toLocaleString()} ms
          </span>
        )}
        {toolbarActions && <div className="slds-col_bump-left">{toolbarActions}</div>}
      </div>

      {mode === 'raw' && (
        <ApexLogRawView
          logText={logText}
          label={label}
          height={`calc(${height} - ${RAW_FILTER_HEIGHT_PX}px)`}
          jumpRequest={jumpRequest}
          onJumpHandled={handleJumpHandled}
        />
      )}

      {mode === 'analysis' && (
        <div
          className="slds-is-relative"
          css={css`
            height: ${height};
            display: flex;
            flex-direction: column;
            min-height: 0;
          `}
        >
          {status === 'loading' && (
            <div className="slds-is-relative slds-p-around_large slds-text-align_center slds-text-color_weak" role="status">
              <div
                className="slds-is-relative"
                css={css`
                  min-height: 3rem;
                `}
              >
                <Spinner size="small" />
              </div>
              Analyzing log…
            </div>
          )}
          {status === 'error' && (
            <ScopedNotification theme="error">
              <p>Could not analyze this log: {errorMessage}</p>
              <button type="button" className="slds-button slds-m-right_small" onClick={retry}>
                Try again
              </button>
              <button type="button" className="slds-button" onClick={() => setMode('raw')}>
                Show Raw Log
              </button>
            </ScopedNotification>
          )}
          {status === 'success' && analysis && !analysis.isValidApexLog && (
            <ScopedNotification theme="warning">
              <p>This does not look like a Salesforce debug log, so there is nothing to analyze.</p>
              <button type="button" className="slds-button" onClick={() => setMode('raw')}>
                Show Raw Log
              </button>
            </ScopedNotification>
          )}
          {status === 'success' && analysis?.isValidApexLog && (
            <AnalysisContent
              analysis={analysis}
              tabsRef={tabsRef}
              activeTab={activeTab}
              onTabChange={setActiveTab}
              onNavigate={handleNavigate}
              onJumpToLine={handleJumpToLine}
            />
          )}
        </div>
      )}
    </div>
  );
}

function AnalysisContent({
  analysis,
  tabsRef,
  activeTab,
  onTabChange,
  onNavigate,
  onJumpToLine,
}: {
  analysis: AnalyzedApexLog;
  tabsRef: React.RefObject<TabsRef | null>;
  activeTab: AnalysisTabId;
  onTabChange: (tab: AnalysisTabId) => void;
  onNavigate: (tab: AnalysisTabId) => void;
  onJumpToLine: (lineNumber: number) => void;
}) {
  const { summary, soqlExecutions, dmlExecutions, automationEvents } = analysis;
  return (
    <>
      <ApexLogSummaryStrip analysis={analysis} onNavigate={onNavigate} onJumpToLine={onJumpToLine} />
      <div
        css={css`
          flex: 1;
          min-height: 0;
          .slds-tabs_default {
            display: flex;
            flex-direction: column;
            height: 100%;
          }
          .slds-tabs_default__content {
            flex: 1;
            min-height: 0;
            padding-top: 0.5rem;
            padding-bottom: 0;
          }
        `}
      >
        <Tabs
          ref={tabsRef}
          initialActiveId={activeTab}
          activationMode="manual"
          onChange={(tabId) => onTabChange(tabId as AnalysisTabId)}
          tabs={[
            {
              id: 'overview',
              title: 'Overview',
              content: <ApexLogOverviewTab analysis={analysis} onJumpToLine={onJumpToLine} onNavigate={onNavigate} />,
            },
            {
              id: 'call-tree',
              title: 'Call Tree',
              content: <ApexLogCallTreeTab analysis={analysis} onJumpToLine={onJumpToLine} />,
            },
            {
              id: 'database',
              title: `SOQL & DML (${soqlExecutions.length + dmlExecutions.length})`,
              titleText: 'SOQL & DML',
              content: <ApexLogDatabaseTab analysis={analysis} onJumpToLine={onJumpToLine} />,
            },
            {
              id: 'automation',
              title: `Automation (${automationEvents.length})`,
              titleText: 'Automation',
              content: <ApexLogAutomationTab analysis={analysis} onJumpToLine={onJumpToLine} />,
            },
            {
              id: 'user-debug',
              title: `User Debug (${summary.userDebugCount})`,
              titleText: 'User Debug',
              content: <ApexLogUserDebugTab analysis={analysis} onJumpToLine={onJumpToLine} />,
            },
          ]}
        />
      </div>
    </>
  );
}

export default ApexLogInspector;
