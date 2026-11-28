import { css } from '@emotion/react';
import { Icon, Tooltip } from '@jetstream/ui';
import classNames from 'classnames';
import { ReactNode } from 'react';
import type { AnalyzedApexLog, LimitUsage } from '../types/apex-log-analysis.types';
import { formatBytes, formatDuration, formatNumber, getUsageLevel, UsageLevel } from '../utils/apex-log-format';

export type AnalysisTabId = 'overview' | 'call-tree' | 'database' | 'automation' | 'user-debug';

export interface ApexLogSummaryStripProps {
  analysis: AnalyzedApexLog;
  onNavigate: (tab: AnalysisTabId) => void;
  onJumpToLine: (lineNumber: number) => void;
}

const LEVEL_CLASS: Record<UsageLevel, string> = {
  ok: '',
  warning: 'slds-theme_warning',
  error: 'slds-theme_error',
};

function MetricPill({ label, value, usage, tooltip }: { label: string; value: ReactNode; usage?: LimitUsage | null; tooltip?: string }) {
  const level = usage ? getUsageLevel(usage.used, usage.limit) : 'ok';
  const content = (
    <span
      className={classNames('slds-badge slds-m-around_none', LEVEL_CLASS[level], { 'slds-badge_lightest': level === 'ok' })}
      css={css`
        font-variant-numeric: tabular-nums;
        text-transform: none;
        font-weight: normal;
      `}
    >
      <span className="slds-text-color_weak slds-m-right_xx-small">{label}</span>
      <strong>{value}</strong>
    </span>
  );
  return tooltip ? <Tooltip content={tooltip}>{content}</Tooltip> : content;
}

function formatUsage(usage: LimitUsage, format: (value: number) => string = formatNumber) {
  return usage.limit ? `${format(usage.used)} / ${format(usage.limit)}` : format(usage.used);
}

export function ApexLogSummaryStrip({ analysis, onNavigate, onJumpToLine }: ApexLogSummaryStripProps) {
  const { summary, isTruncated, missingCategoriesWarning, isCallTreeTruncated } = analysis;
  const { primaryException } = summary;

  return (
    <div
      className="slds-grid slds-wrap slds-grid_vertical-align-center slds-p-vertical_xx-small"
      role="group"
      aria-label="Log summary"
      css={css`
        gap: 0.375rem;
      `}
    >
      {primaryException && (
        <button
          type="button"
          className="slds-badge slds-theme_error slds-m-around_none"
          title={primaryException.message}
          onClick={() => (primaryException.lineNumber ? onJumpToLine(primaryException.lineNumber) : onNavigate('overview'))}
          css={css`
            cursor: pointer;
            text-transform: none;
            max-width: 32rem;
          `}
        >
          <Icon
            type="utility"
            icon="error"
            className="slds-icon slds-icon_xx-small slds-m-right_xx-small"
            containerClassname="slds-icon_container slds-current-color"
          />
          <span className="slds-truncate">{primaryException.message.split('\n')[0]}</span>
        </button>
      )}
      {!primaryException && summary.exceptionCount > 0 && (
        <button
          type="button"
          className="slds-badge slds-theme_warning slds-m-around_none"
          onClick={() => onNavigate('overview')}
          css={css`
            cursor: pointer;
            text-transform: none;
          `}
        >
          {summary.exceptionCount} caught {summary.exceptionCount === 1 ? 'exception' : 'exceptions'}
        </button>
      )}
      {isTruncated && (
        <Tooltip content="Salesforce stopped writing part of this log (it reached the maximum size or skipped lines), so some details are missing.">
          <span className="slds-badge slds-theme_warning slds-m-around_none">
            <Icon
              type="utility"
              icon="warning"
              className="slds-icon slds-icon_xx-small slds-m-right_xx-small"
              containerClassname="slds-icon_container slds-current-color"
            />
            Log truncated
          </span>
        </Tooltip>
      )}
      {missingCategoriesWarning.length > 0 && (
        <Tooltip
          content={
            <ul>
              {missingCategoriesWarning.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          }
        >
          <span className="slds-badge slds-theme_warning slds-m-around_none">
            <Icon
              type="utility"
              icon="info"
              className="slds-icon slds-icon_xx-small slds-m-right_xx-small"
              containerClassname="slds-icon_container slds-current-color"
            />
            Limited log levels
          </span>
        </Tooltip>
      )}
      {isCallTreeTruncated && (
        <Tooltip
          content={`The call tree shows the first ${analysis.callTreeNodeCount.toLocaleString()} frames. Use Top Methods or the raw log for full detail.`}
        >
          <span className="slds-badge slds-theme_warning slds-m-around_none">Call tree capped</span>
        </Tooltip>
      )}
      <MetricPill label="Duration" value={formatDuration(summary.totalDurationNs)} />
      {summary.cpuTimeMs && (
        <MetricPill
          label="CPU"
          value={formatUsage(summary.cpuTimeMs, (value) => `${formatNumber(value)}`) + ' ms'}
          usage={summary.cpuTimeMs}
        />
      )}
      <MetricPill
        label="SOQL"
        value={formatUsage(summary.soqlQueries)}
        usage={summary.soqlQueries}
        tooltip={`${formatNumber(summary.soqlQueries.totalRows)} rows returned`}
      />
      <MetricPill
        label="DML"
        value={formatUsage(summary.dmlStatements)}
        usage={summary.dmlStatements}
        tooltip={`${formatNumber(summary.dmlStatements.totalRows)} rows processed`}
      />
      {summary.heapSize && summary.heapSize.used > 0 && (
        <MetricPill label="Heap" value={formatUsage(summary.heapSize, formatBytes)} usage={summary.heapSize} />
      )}
      {summary.callouts && <MetricPill label="Callouts" value={formatUsage(summary.callouts)} usage={summary.callouts} />}
    </div>
  );
}

export default ApexLogSummaryStrip;
