import { DEFAULT_DEBUG_LEVEL_CATEGORY_LEVELS } from '@jetstream/shared/ui-utils';
import type { DebugLevel, DebugLevelCategory, DebugLevelCategoryLevels, TraceFlagRecord } from '@jetstream/types';
import { differenceInMinutes } from 'date-fns/differenceInMinutes';
import { isAfter } from 'date-fns/isAfter';
import { parseISO } from 'date-fns/parseISO';

export const DEBUG_LEVEL_CATEGORIES: { category: DebugLevelCategory; label: string }[] = [
  { category: 'ApexCode', label: 'Apex Code' },
  { category: 'ApexProfiling', label: 'Apex Profiling' },
  { category: 'Callout', label: 'Callout' },
  { category: 'Database', label: 'Database' },
  { category: 'System', label: 'System' },
  { category: 'Validation', label: 'Validation' },
  { category: 'Visualforce', label: 'Visualforce' },
  { category: 'Workflow', label: 'Workflow' },
  { category: 'Wave', label: 'Wave' },
  { category: 'Nba', label: 'Next Best Action' },
  { category: 'DataAccess', label: 'Data Access' },
];

export interface DebugLevelPreset {
  id: string;
  label: string;
  description: string;
  levels: DebugLevelCategoryLevels;
}

export const DEBUG_LEVEL_PRESETS: DebugLevelPreset[] = [
  {
    id: 'JETSTREAM_ANALYZER',
    label: 'Jetstream Analyzer (Recommended)',
    description:
      'Captures the call tree, SOQL, DML, automation, validation rules and debug statements without huge variable assignment logs.',
    levels: {
      ApexCode: 'FINE',
      ApexProfiling: 'INFO',
      Callout: 'INFO',
      Database: 'FINEST',
      System: 'DEBUG',
      Validation: 'INFO',
      Visualforce: 'INFO',
      Workflow: 'FINE',
      Wave: 'NONE',
      Nba: 'NONE',
      DataAccess: 'NONE',
    },
  },
  {
    id: 'FULL_FINEST',
    label: 'Full Finest',
    description: 'Every category at the most detailed level. Logs fill up quickly and may be truncated.',
    levels: { ...DEFAULT_DEBUG_LEVEL_CATEGORY_LEVELS, DataAccess: 'FINEST' },
  },
  {
    id: 'USER_DEBUG_AND_ERRORS',
    label: 'User Debug & Errors Only',
    description: 'Only System.debug() output and errors, for the smallest possible logs.',
    levels: {
      ApexCode: 'DEBUG',
      ApexProfiling: 'NONE',
      Callout: 'NONE',
      Database: 'NONE',
      System: 'ERROR',
      Validation: 'NONE',
      Visualforce: 'NONE',
      Workflow: 'NONE',
      Wave: 'NONE',
      Nba: 'NONE',
      DataAccess: 'NONE',
    },
  },
];

export const DEFAULT_DEBUG_LEVEL_PRESET = DEBUG_LEVEL_PRESETS[0];

export const DURATION_PRESETS: { label: string; minutes: number }[] = [
  { label: '30 min', minutes: 30 },
  { label: '1 hr', minutes: 60 },
  { label: '3 hrs', minutes: 180 },
  { label: '12 hrs', minutes: 720 },
  { label: '24 hrs (max)', minutes: 1440 },
];

export const DEFAULT_DURATION_MINUTES = 180;

/** Salesforce DeveloperName rules: starts with a letter, letters/numbers/underscores, no trailing or double underscore */
export function getDeveloperNameError(developerName: string): string | null {
  if (!developerName) {
    return 'Name is required.';
  }
  if (developerName.length > 80) {
    return 'Name must be 80 characters or less.';
  }
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(developerName)) {
    return 'Name must begin with a letter and contain only letters, numbers and underscores.';
  }
  if (developerName.endsWith('_') || developerName.includes('__')) {
    return 'Name cannot end with an underscore or contain two consecutive underscores.';
  }
  return null;
}

export function isTraceFlagActive(traceFlag: TraceFlagRecord, now = new Date()) {
  return isAfter(parseISO(traceFlag.ExpirationDate), now);
}

/** e.x. "in 2h 41m", "in 48m", "Expired" */
export function formatTraceFlagExpiration(expirationDate: string, now = new Date()) {
  const expiration = parseISO(expirationDate);
  if (!isAfter(expiration, now)) {
    return 'Expired';
  }
  const minutesRemaining = differenceInMinutes(expiration, now);
  if (minutesRemaining < 1) {
    return 'in < 1m';
  }
  const hours = Math.floor(minutesRemaining / 60);
  const minutes = minutesRemaining % 60;
  if (hours === 0) {
    return `in ${minutes}m`;
  }
  return minutes ? `in ${hours}h ${minutes}m` : `in ${hours}h`;
}

export function formatDurationMinutes(durationMinutes: number) {
  if (durationMinutes < 60) {
    return `${durationMinutes} minutes`;
  }
  const hours = Math.round((durationMinutes / 60) * 10) / 10;
  return hours === 1 ? '1 hour' : `${hours} hours`;
}

export function getTraceFlagLogTypeLabel(logType: string) {
  return logType === 'DEVELOPER_LOG' ? 'Dev Log' : 'User Debug';
}

/** Categories that are not set are omitted */
export function getDebugLevelSummaryParts(debugLevel: Partial<DebugLevel>) {
  return DEBUG_LEVEL_CATEGORIES.filter(({ category }) => debugLevel[category]).map(({ category, label }) => ({
    category,
    label,
    level: debugLevel[category] as string,
  }));
}

export function getDebugLevelAnalysisWarning(debugLevel: Partial<DebugLevel>): string | null {
  const limitedAreas: string[] = [];
  const disabledCategories: string[] = [];
  if (!debugLevel.Database || debugLevel.Database === 'NONE') {
    limitedAreas.push('SOQL/DML');
    disabledCategories.push('Database');
  }
  if (!debugLevel.Workflow || debugLevel.Workflow === 'NONE') {
    limitedAreas.push('Automation');
    disabledCategories.push('Workflow');
  }
  if (!limitedAreas.length) {
    return null;
  }
  return `${limitedAreas.join(' and ')} analysis will be limited with ${disabledCategories.join(' and ')} set to NONE.`;
}

/** Fills missing (null) categories on older records with NONE so the editor always has a value to show */
export function getDebugLevelCategoryLevels(debugLevel: Partial<DebugLevel>): DebugLevelCategoryLevels {
  return DEBUG_LEVEL_CATEGORIES.reduce((levels, { category }) => {
    levels[category] = (debugLevel[category] || 'NONE') as DebugLevelCategoryLevels[typeof category];
    return levels;
  }, {} as DebugLevelCategoryLevels);
}
