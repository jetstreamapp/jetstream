import { css } from '@emotion/react';
import { ListItem } from '@jetstream/types';
import { Badge, Checkbox, HelpText, Picklist, ScopedNotification } from '@jetstream/ui';
import { ReactNode, useId, useMemo, useState } from 'react';
import { ALL_NAMESPACES, AnalyzedApexLog, AutomationType } from '../types/apex-log-analysis.types';
import { formatDuration, formatLimitValue, formatPercent, getUsageLevel } from '../utils/apex-log-format';
import { JumpToLine, JumpToLineButton, UsageBar } from './apex-log-renderers';
import type { AnalysisTabId } from './ApexLogSummaryStrip';

export interface ApexLogOverviewTabProps {
  analysis: AnalyzedApexLog;
  onJumpToLine: JumpToLine;
  onNavigate: (tab: AnalysisTabId) => void;
}

/** Keeps short values and actions on one line so the long label beside them truncates instead */
const NO_WRAP_CSS = css`
  white-space: nowrap;
`;

function Section({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="slds-box slds-box_x-small slds-m-bottom_small">
      <div className="slds-grid slds-grid_vertical-align-center slds-m-bottom_x-small">
        <h3 className="slds-text-heading_small slds-grow">{title}</h3>
        {actions}
      </div>
      {children}
    </section>
  );
}

function HighlightCard({
  title,
  help,
  linkLabel,
  onClick,
  children,
}: {
  title: string;
  /** Explains the card's figures, shown in an info tooltip beside the title */
  help?: string;
  linkLabel: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className="slds-box slds-box_x-small"
      css={css`
        flex: 1 1 16rem;
        min-width: 0;
      `}
    >
      <div className="slds-grid slds-grid_vertical-align-center slds-m-bottom_x-small">
        <h3
          className="slds-text-title_caps slds-grow slds-grid slds-grid_vertical-align-center"
          css={css`
            /* The help icon is styled to sit beside form labels, which offsets it from heading text */
            .slds-form-element__icon {
              display: inline-flex;
              padding-top: 0;
              vertical-align: middle;
            }
          `}
        >
          {title}
          {help && <HelpText className="slds-m-left_xx-small" content={help} />}
        </h3>
        <button type="button" className="slds-button slds-shrink-none slds-m-left_x-small" css={NO_WRAP_CSS} onClick={onClick}>
          {linkLabel}
        </button>
      </div>
      {children}
    </div>
  );
}

export function ApexLogOverviewTab({ analysis, onJumpToLine, onNavigate }: ApexLogOverviewTabProps) {
  const id = useId();
  const namespaces = useMemo(() => Object.keys(analysis.limitsByNamespace), [analysis.limitsByNamespace]);
  const [namespace, setNamespace] = useState(ALL_NAMESPACES);
  const [nonZeroOnly, setNonZeroOnly] = useState(true);

  const namespaceItems = useMemo<ListItem[]>(
    () =>
      namespaces.map((value) => ({
        id: value,
        value,
        label: value === ALL_NAMESPACES ? 'All namespaces (combined)' : value === 'default' ? 'default (unmanaged code)' : value,
      })),
    [namespaces],
  );

  const limitRows = useMemo(() => {
    const rows = analysis.limitsByNamespace[namespace] ?? analysis.limitsByNamespace[ALL_NAMESPACES] ?? [];
    return rows
      .filter(({ used, peak }) => !nonZeroOnly || used > 0 || peak > 0)
      .sort((a, b) => (b.percentUsed ?? -1) - (a.percentUsed ?? -1));
  }, [analysis.limitsByNamespace, namespace, nonZeroOnly]);

  const slowestMethods = useMemo(
    () => analysis.topMethods.filter(({ category }) => category === 'apex' || category === 'trigger' || category === 'flow').slice(0, 5),
    [analysis.topMethods],
  );

  const automationCounts = useMemo(() => {
    const counts = new Map<AutomationType, number>();
    let failedValidations = 0;
    for (const { type, outcome } of analysis.automationEvents) {
      counts.set(type, (counts.get(type) ?? 0) + 1);
      if (type === 'Validation Rule' && outcome === 'FAIL') {
        failedValidations++;
      }
    }
    return { counts: Array.from(counts.entries()), failedValidations };
  }, [analysis.automationEvents]);

  const hasProblems = analysis.exceptions.length > 0 || analysis.issues.length > 0 || analysis.missingCategoriesWarning.length > 0;

  return (
    <div
      className="slds-scrollable_y h-100 slds-p-right_xx-small"
      css={css`
        min-height: 0;
      `}
    >
      {hasProblems && (
        <Section title="Exceptions & Log Warnings">
          {analysis.missingCategoriesWarning.map((warning) => (
            <ScopedNotification key={warning} theme="info" className="slds-m-bottom_xx-small">
              {warning} Use a debug level with more detail when capturing logs.
            </ScopedNotification>
          ))}
          {analysis.exceptions.length > 0 && (
            <ul className="slds-has-dividers_bottom-space">
              {analysis.exceptions.map((exception) => (
                <li key={exception.id} className="slds-item slds-grid slds-grid_vertical-align-start">
                  <Badge
                    type={exception.type === 'FATAL_ERROR' || exception.isCaught === false ? 'error' : 'warning'}
                    className="slds-m-right_small"
                  >
                    {exception.type === 'FATAL_ERROR' ? 'Fatal' : exception.isCaught ? 'Caught' : 'Thrown'}
                  </Badge>
                  <div className="slds-grow">
                    <pre
                      className="slds-text-body_small"
                      css={css`
                        white-space: pre-wrap;
                        word-break: break-word;
                      `}
                    >
                      {exception.message}
                    </pre>
                    {exception.sourceLine && (
                      <span className="slds-text-color_weak slds-text-body_small">Apex line {exception.sourceLine}</span>
                    )}
                  </div>
                  {exception.lineNumber && (
                    <button
                      type="button"
                      className="slds-button slds-m-left_small"
                      onClick={() => onJumpToLine(exception.lineNumber as number)}
                    >
                      View in Raw Log
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {analysis.issues
            .filter(({ severity }) => severity !== 'fatal')
            .map((issue) => (
              <div key={issue.id} className="slds-grid slds-grid_vertical-align-center slds-m-top_xx-small">
                <Badge type={issue.severity === 'error' ? 'error' : 'warning'} className="slds-m-right_small">
                  {issue.severity}
                </Badge>
                <span className="slds-grow" title={issue.description ?? undefined}>
                  {issue.summary}
                  {issue.description && <span className="slds-text-color_weak"> — {issue.description}</span>}
                </span>
                <JumpToLineButton lineNumber={issue.lineNumber} onJumpToLine={onJumpToLine} />
              </div>
            ))}
        </Section>
      )}

      <div
        className="slds-grid slds-wrap slds-m-bottom_small"
        css={css`
          gap: 0.75rem;
        `}
      >
        <HighlightCard
          title="Slowest Methods"
          help="Ranked by time spent in each method's own code, excluding the methods it calls."
          linkLabel="Call Tree"
          onClick={() => onNavigate('call-tree')}
        >
          {slowestMethods.length === 0 && <p className="slds-text-color_weak">No method timings in this log.</p>}
          <ol>
            {slowestMethods.map((method) => (
              <li key={method.id} className="slds-grid slds-m-bottom_xx-small">
                <span className="slds-truncate slds-grow" title={method.label}>
                  {method.label}
                </span>
                <span className="slds-m-left_x-small slds-text-color_weak slds-shrink-none" css={NO_WRAP_CSS}>
                  {formatDuration(method.selfNs)}
                </span>
              </li>
            ))}
          </ol>
        </HighlightCard>
        <HighlightCard title="Top SOQL Queries" linkLabel="SOQL & DML" onClick={() => onNavigate('database')}>
          {analysis.soqlGrouped.length === 0 && <p className="slds-text-color_weak">No queries in this log.</p>}
          <ol>
            {analysis.soqlGrouped.slice(0, 5).map((query) => (
              <li key={query.id} className="slds-grid slds-grid_vertical-align-center slds-m-bottom_xx-small">
                <code className="slds-truncate slds-grow" title={query.query}>
                  {query.query}
                </code>
                {query.isDuplicate && (
                  <Badge type={query.count >= 5 ? 'error' : 'warning'} className="slds-m-left_x-small slds-shrink-none">
                    ×{query.count}
                  </Badge>
                )}
              </li>
            ))}
          </ol>
        </HighlightCard>
        <HighlightCard title="Automation Fired" linkLabel="Automation" onClick={() => onNavigate('automation')}>
          {automationCounts.counts.length === 0 && <p className="slds-text-color_weak">No automation in this log.</p>}
          <ul>
            {automationCounts.counts.map(([type, count]) => (
              <li key={type} className="slds-grid slds-m-bottom_xx-small">
                <span className="slds-grow">{type}</span>
                <strong className="slds-m-left_x-small slds-shrink-none">{count}</strong>
              </li>
            ))}
          </ul>
          {automationCounts.failedValidations > 0 && (
            <Badge type="error">
              {automationCounts.failedValidations} validation {automationCounts.failedValidations === 1 ? 'rule' : 'rules'} failed
            </Badge>
          )}
        </HighlightCard>
      </div>

      <Section
        title="Governor Limits"
        actions={
          <div
            className="slds-grid slds-grid_vertical-align-center"
            css={css`
              gap: 0.75rem;
            `}
          >
            <Checkbox id={`${id}-non-zero`} label="Used limits only" checked={nonZeroOnly} onChange={setNonZeroOnly} />
            {namespaceItems.length > 2 && (
              <Picklist
                label="Namespace"
                hideLabel
                items={namespaceItems}
                selectedItemIds={[namespace]}
                allowDeselection={false}
                onChange={([item]) => setNamespace(item?.id ?? ALL_NAMESPACES)}
              />
            )}
          </div>
        }
      >
        {limitRows.length === 0 ? (
          <p className="slds-text-color_weak">
            {namespaces.length === 0 ? 'This log does not include a limit usage summary.' : 'No limits were used.'}
          </p>
        ) : (
          <table className="slds-table slds-table_bordered slds-table_cell-buffer slds-no-row-hover">
            <thead>
              <tr className="slds-line-height_reset">
                <th scope="col">Limit</th>
                <th scope="col" className="slds-text-align_right">
                  Used
                </th>
                <th scope="col" className="slds-text-align_right">
                  Max
                </th>
                <th scope="col">% Used</th>
              </tr>
            </thead>
            <tbody>
              {limitRows.map((row) => {
                const level = getUsageLevel(row.used, row.limit);
                return (
                  <tr key={row.key}>
                    <th scope="row">{row.label}</th>
                    <td className="slds-text-align_right">{formatLimitValue(row.used, row.unit)}</td>
                    <td className="slds-text-align_right">{row.limit !== null ? formatLimitValue(row.limit, row.unit) : '—'}</td>
                    <td
                      css={css`
                        width: 35%;
                      `}
                    >
                      <div
                        className="slds-grid slds-grid_vertical-align-center"
                        css={css`
                          gap: 0.5rem;
                        `}
                      >
                        <UsageBar percent={row.percentUsed ?? 0} level={level} />
                        <span
                          css={css`
                            min-width: 3rem;
                            text-align: right;
                          `}
                        >
                          {formatPercent(row.percentUsed)}
                        </span>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Section>
    </div>
  );
}

export default ApexLogOverviewTab;
