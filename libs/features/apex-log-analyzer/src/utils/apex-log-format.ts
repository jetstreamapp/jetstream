import type { GovernorLimitUnit, LogEventCategory } from '../types/apex-log-analysis.types';

const NS_PER_MS = 1_000_000;

export function nsToMs(ns: number): number {
  return ns / NS_PER_MS;
}

/** `1.84 s`, `420 ms`, `0.12 ms` */
export function formatDuration(ns: number | null | undefined): string {
  if (ns === null || ns === undefined || Number.isNaN(ns)) {
    return '';
  }
  const ms = nsToMs(ns);
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)} s`;
  }
  if (ms >= 10) {
    return `${Math.round(ms).toLocaleString()} ms`;
  }
  return `${ms.toFixed(2)} ms`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

export function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }
  return value.toLocaleString();
}

export function formatLimitValue(value: number, unit: GovernorLimitUnit): string {
  switch (unit) {
    case 'byte':
      return formatBytes(value);
    case 'millisecond':
      return `${value.toLocaleString()} ms`;
    default:
      return value.toLocaleString();
  }
}

export type UsageLevel = 'ok' | 'warning' | 'error';

/** Neutral below 60%, warning 60-85%, error above 85% */
export function getUsageLevel(used: number, limit: number | null | undefined): UsageLevel {
  if (!limit) {
    return 'ok';
  }
  const percent = (used / limit) * 100;
  if (percent > 85) {
    return 'error';
  }
  if (percent >= 60) {
    return 'warning';
  }
  return 'ok';
}

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }
  return `${value >= 10 || value === 0 ? Math.round(value) : value.toFixed(1)}%`;
}

export const CATEGORY_LABELS: Record<LogEventCategory, string> = {
  execution: 'Execution',
  'code-unit': 'Code Unit',
  apex: 'Apex',
  trigger: 'Trigger',
  flow: 'Flow',
  workflow: 'Workflow',
  validation: 'Validation',
  soql: 'SOQL',
  sosl: 'SOSL',
  dml: 'DML',
  callout: 'Callout',
  exception: 'Error',
  debug: 'Debug',
  system: 'System',
  other: 'Other',
};

/** Colors chosen from SLDS palette tokens so they work in light and dark mode */
export const CATEGORY_COLORS: Record<LogEventCategory, string> = {
  execution: 'var(--slds-g-color-neutral-base-50, #747474)',
  'code-unit': 'var(--slds-g-color-neutral-base-50, #747474)',
  apex: 'var(--slds-g-color-palette-blue-50, #0176d3)',
  trigger: 'var(--slds-g-color-palette-purple-50, #9050e9)',
  flow: 'var(--slds-g-color-palette-teal-50, #0b827c)',
  workflow: 'var(--slds-g-color-palette-teal-50, #0b827c)',
  validation: 'var(--slds-g-color-palette-orange-50, #dd7a01)',
  soql: 'var(--slds-g-color-palette-pink-50, #d83a00)',
  sosl: 'var(--slds-g-color-palette-pink-50, #d83a00)',
  dml: 'var(--slds-g-color-palette-green-50, #2e844a)',
  callout: 'var(--slds-g-color-palette-indigo-50, #5867e8)',
  exception: 'var(--slds-g-color-error-base-50, #ba0517)',
  debug: 'var(--slds-g-color-neutral-base-50, #747474)',
  system: 'var(--slds-g-color-neutral-base-60, #939393)',
  other: 'var(--slds-g-color-neutral-base-60, #939393)',
};
