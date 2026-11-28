import { css } from '@emotion/react';
import { ColumnWithFilter, Icon, Tooltip } from '@jetstream/ui';
import classNames from 'classnames';
import { ReactNode } from 'react';
import type { LogEventCategory } from '../types/apex-log-analysis.types';
import { CATEGORY_COLORS, CATEGORY_LABELS, UsageLevel, formatDuration } from '../utils/apex-log-format';

export type JumpToLine = (lineNumber: number) => void;

export function JumpToLineButton({ lineNumber, onJumpToLine }: { lineNumber: number | null; onJumpToLine: JumpToLine }) {
  if (!lineNumber) {
    return null;
  }
  const label = `View line ${lineNumber.toLocaleString()} in raw log`;
  return (
    <Tooltip content={label}>
      <button
        type="button"
        className="slds-button slds-button_icon slds-button_icon-x-small"
        // The grid owns roving tabindex/keyboard navigation inside cells
        tabIndex={-1}
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          onJumpToLine(lineNumber);
        }}
      >
        <Icon type="utility" icon="jump_to_right" className="slds-button__icon" omitContainer />
      </button>
    </Tooltip>
  );
}

/** Grid column with a button that jumps to the row's line in the raw log */
export function jumpColumn<T extends { lineNumber: number | null }>(onJumpToLine: JumpToLine): ColumnWithFilter<T> {
  return {
    key: 'lineNumber',
    name: 'Log',
    width: 50,
    sortable: false,
    renderCell: ({ row }) => <JumpToLineButton lineNumber={row.lineNumber} onJumpToLine={onJumpToLine} />,
  };
}

export function CategoryPill({ category }: { category: LogEventCategory }) {
  return (
    <span
      className="slds-text-body_small slds-m-right_x-small"
      css={css`
        display: inline-block;
        flex-shrink: 0;
        min-width: 4.5rem;
        padding: 0 0.375rem;
        border-radius: 0.25rem;
        border: 1px solid ${CATEGORY_COLORS[category]};
        color: ${CATEGORY_COLORS[category]};
        text-align: center;
        line-height: 1.25rem;
        font-size: 0.6875rem;
        text-transform: uppercase;
        letter-spacing: 0.02em;
      `}
    >
      {CATEGORY_LABELS[category]}
    </span>
  );
}

/** Duration text with a subtle bar showing its share of the whole transaction */
export function DurationWithBar({ ns, totalNs }: { ns: number; totalNs: number }) {
  const percent = totalNs > 0 ? Math.min(100, (ns / totalNs) * 100) : 0;
  return (
    <div
      className="slds-grid slds-grid_vertical-align-center w-100"
      title={`${formatDuration(ns)} (${percent.toFixed(1)}% of total)`}
      css={css`
        gap: 0.5rem;
      `}
    >
      <span
        css={css`
          flex: 0 0 4.5rem;
          text-align: right;
          font-variant-numeric: tabular-nums;
        `}
      >
        {formatDuration(ns)}
      </span>
      <span
        aria-hidden
        css={css`
          flex: 1;
          height: 0.375rem;
          border-radius: 0.25rem;
          background: var(--slds-g-color-neutral-base-90, #e5e5e5);
          overflow: hidden;
        `}
      >
        <span
          css={css`
            display: block;
            height: 100%;
            width: ${percent}%;
            background: var(--slds-g-color-brand-base-50, #0176d3);
          `}
        />
      </span>
    </div>
  );
}

const USAGE_COLORS: Record<UsageLevel, string> = {
  ok: 'var(--slds-g-color-success-base-50, #2e844a)',
  warning: 'var(--slds-g-color-warning-base-60, #dd7a01)',
  error: 'var(--slds-g-color-error-base-50, #ba0517)',
};

export function UsageBar({ percent, level }: { percent: number; level: UsageLevel }) {
  return (
    <span
      aria-hidden
      css={css`
        display: block;
        flex: 1;
        min-width: 3rem;
        height: 0.5rem;
        border-radius: 0.25rem;
        background: var(--slds-g-color-neutral-base-90, #e5e5e5);
        overflow: hidden;
      `}
    >
      <span
        css={css`
          display: block;
          height: 100%;
          width: ${Math.min(100, Math.max(percent, percent > 0 ? 1 : 0))}%;
          background: ${USAGE_COLORS[level]};
        `}
      />
    </span>
  );
}

export function NumericCell({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={classNames('w-100', className)}
      css={css`
        display: block;
        text-align: right;
        font-variant-numeric: tabular-nums;
      `}
    >
      {children}
    </span>
  );
}

/** Fills the remaining height of an analysis tab so the virtualized grid can size itself */
export function GridContainer({ children }: { children: ReactNode }) {
  return (
    <div
      css={css`
        flex: 1;
        min-height: 0;
        position: relative;
      `}
    >
      <div
        css={css`
          position: absolute;
          inset: 0;
        `}
      >
        {children}
      </div>
    </div>
  );
}

/** Column layout used by every tab: a toolbar row and a grid that fills the rest */
export function TabLayout({ toolbar, children }: { toolbar?: ReactNode; children: ReactNode }) {
  return (
    <div
      className="slds-grid slds-grid_vertical h-100"
      css={css`
        min-height: 0;
      `}
    >
      {toolbar && (
        <div
          className="slds-grid slds-grid_vertical-align-center slds-wrap slds-m-bottom_x-small"
          css={css`
            gap: 0.5rem;
          `}
        >
          {toolbar}
        </div>
      )}
      {children}
    </div>
  );
}

export function TabEmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="slds-p-around_large slds-text-align_center slds-text-color_weak">
      <p className="slds-text-heading_small slds-m-bottom_x-small">{title}</p>
      {children && <div className="slds-text-body_regular">{children}</div>}
    </div>
  );
}
