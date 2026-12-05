import type { RecordState, ReferenceState } from '@jetstream/data-migration-engine';
import type { ListItem, SalesforceOrgUi } from '@jetstream/types';

/** The only hard rule: a migration can never write back into the org it reads from */
export function getTargetOrgBlockReason(sourceOrg: SalesforceOrgUi | null | undefined, targetOrg: SalesforceOrgUi | null | undefined) {
  if (!sourceOrg || !targetOrg) {
    return null;
  }
  if (sourceOrg.uniqueId === targetOrg.uniqueId || sourceOrg.organizationId === targetOrg.organizationId) {
    return 'The target org must be different from the source org.';
  }
  return null;
}

export function getOrgLabel(org: SalesforceOrgUi) {
  return org.label || org.username;
}

export const RECORD_STATE_LABELS: Record<RecordState, string> = {
  pending: 'Waiting',
  matched: 'Matched',
  needsDecision: 'Needs your decision',
  unchanged: 'Already up to date',
  created: 'Created',
  updated: 'Updated',
  linked: 'Linked to existing',
  skipped: 'Skipped',
  failed: 'Failed',
  blocked: 'Blocked',
  unknown: 'Outcome unknown',
  undone: 'Undone',
  undoFailed: 'Could not undo',
};

/** The order states are shown in, most important first */
export const RECORD_STATE_ORDER: RecordState[] = [
  'failed',
  'blocked',
  'needsDecision',
  'unknown',
  'undoFailed',
  'pending',
  'matched',
  'created',
  'updated',
  'unchanged',
  'linked',
  'skipped',
  'undone',
];

export const PROBLEM_STATES: RecordState[] = ['failed', 'blocked', 'needsDecision', 'unknown', 'undoFailed'];

export const REFERENCE_STATE_LABELS: Record<ReferenceState, string> = {
  resolved: 'Found',
  unresolved: 'Not found',
  ambiguous: 'Several found',
  inactive: 'Found, inactive',
};

export const WRITE_MODE_ITEMS: ListItem[] = [
  { id: 'create', value: 'create', label: 'Always create a new record' },
  { id: 'upsert', value: 'upsert', label: 'Update it, create it if missing' },
  { id: 'update', value: 'update', label: 'Update it, skip if missing' },
  { id: 'insertIfAbsent', value: 'insertIfAbsent', label: 'Leave it as is, create it if missing' },
  { id: 'useExisting', value: 'useExisting', label: 'Leave it as is, never create' },
];

export function formatBytes(bytes: number | null | undefined) {
  if (bytes === null || bytes === undefined) {
    return 'unknown';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function sumCounts(counts: Partial<Record<RecordState, number>> | undefined, states?: RecordState[]) {
  return (Object.entries(counts ?? {}) as [RecordState, number][]).reduce(
    (total, [state, count]) => total + (!states || states.includes(state) ? count : 0),
    0,
  );
}

export const REFRESH_METADATA_MESSAGES = [
  'Objects and fields are only shown when your user has access to them in the org.',
  'If an object or field was created recently in either org, reload to read both orgs again.',
];
