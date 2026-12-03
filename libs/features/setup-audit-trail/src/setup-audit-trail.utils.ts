import { ListItem } from '@jetstream/types';
import {
  SETUP_AUDIT_TRAIL_ALL,
  SetupAuditTrailFilterOption,
  SetupAuditTrailFilters,
  SetupAuditTrailRecord,
  SetupAuditTrailRow,
} from './setup-audit-trail.types';

/** Salesforce only retains the last 180 days of audit trail */
export const MAX_RETENTION_DAYS = 180;

export const DATE_RANGE_OPTIONS = [
  { value: 7, label: 'Last 7 days' },
  { value: 30, label: 'Last 30 days' },
  { value: 90, label: 'Last 90 days' },
  { value: MAX_RETENTION_DAYS, label: 'Last 180 days (all)' },
] as const;

export const DATE_RANGE_ITEMS: ListItem[] = DATE_RANGE_OPTIONS.map(({ value, label }) => ({
  id: String(value),
  label,
  value: String(value),
}));

export const SYSTEM_USER_LABEL = 'Salesforce (system)';

/** Codes whose automatic humanization reads poorly */
const ACTION_LABEL_OVERRIDES: Record<string, string> = {
  PermSetAssign: 'Permission set assigned',
  PermSetUnassign: 'Permission set unassigned',
  PermSetCreate: 'Permission set created',
  PermSetFlsChanged: 'Permission set field-level security changed',
  PermSetEnableSystemPerm: 'Permission set system permission enabled',
  PermSetDisableSystemPerm: 'Permission set system permission disabled',
  PermSetObjectPermChanged: 'Permission set object permission changed',
  loginasgrantedtopartnerbt: 'Granted login access to partner',
  suOrgAdminLogout: 'Admin logged out of user session',
  suOrgAdminLogin: 'Admin logged in as user',
};

/** `createdCustomField` -> `Created custom field` */
export function getActionLabel(action: string): string {
  if (!action) {
    return '';
  }
  if (Object.hasOwn(ACTION_LABEL_OVERRIDES, action)) {
    return ACTION_LABEL_OVERRIDES[action];
  }
  const words = action
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Only the date window can narrow the download: Salesforce rejects filters on Section and Display, so every
 * other filter runs client-side against the fetched rows.
 */
export function getSetupAuditTrailQuery(days: number, now = new Date()): string {
  const boundedDays = Math.min(Math.max(Math.floor(days), 1), MAX_RETENTION_DAYS);
  const since = new Date(now.getTime() - boundedDays * 24 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return [
    'SELECT Id, Action, Section, Display, CreatedDate, CreatedBy.Name, CreatedBy.Username, DelegateUser, ResponsibleNamespacePrefix',
    'FROM SetupAuditTrail',
    `WHERE CreatedDate >= ${since}`,
    'ORDER BY CreatedDate DESC',
  ].join(' ');
}

export function toRow(record: SetupAuditTrailRecord): SetupAuditTrailRow {
  const actionCode = record.Action || '';
  return {
    Id: record.Id,
    createdDate: record.CreatedDate,
    user: record.CreatedBy?.Name || record.CreatedBy?.Username || SYSTEM_USER_LABEL,
    username: record.CreatedBy?.Username || '',
    userKey: record.CreatedBy?.Username || record.CreatedBy?.Name || SYSTEM_USER_LABEL,
    section: record.Section || '',
    action: getActionLabel(actionCode),
    actionCode,
    description: record.Display || '',
    delegateUser: record.DelegateUser || '',
    namespace: record.ResponsibleNamespacePrefix || '',
  };
}

export function filterRows(rows: SetupAuditTrailRow[], { user, section, searchText }: SetupAuditTrailFilters): SetupAuditTrailRow[] {
  const search = searchText.trim().toLowerCase();
  return rows.filter((row) => {
    if (user && row.userKey !== user) {
      return false;
    }
    if (section && row.section !== section) {
      return false;
    }
    if (search) {
      const haystack =
        `${row.description} ${row.action} ${row.actionCode} ${row.section} ${row.user} ${row.username} ${row.delegateUser} ${row.namespace}`.toLowerCase();
      return haystack.includes(search);
    }
    return true;
  });
}

type FilterKey = 'userKey' | 'section';

/**
 * Distinct values with how many rows have each, most frequent first.
 * Users are keyed by username and labeled by name, with the username added when two users share a name.
 */
export function getCounts(rows: SetupAuditTrailRow[], key: FilterKey): SetupAuditTrailFilterOption[] {
  const options = new Map<string, SetupAuditTrailFilterOption>();
  for (const row of rows) {
    const value = row[key];
    if (value) {
      const option = options.get(value);
      if (option) {
        option.count++;
      } else {
        options.set(value, { value, label: key === 'userKey' ? row.user : value, count: 1 });
      }
    }
  }
  const labelCounts = new Map<string, number>();
  options.forEach(({ label }) => labelCounts.set(label, (labelCounts.get(label) || 0) + 1));
  return Array.from(options.values())
    .map((option) => ((labelCounts.get(option.label) || 0) > 1 ? { ...option, label: `${option.label} (${option.value})` } : option))
    .sort((itemA, itemB) => itemB.count - itemA.count || itemA.label.localeCompare(itemB.label));
}

/** Keeps a user/section filter only while some row still matches it, otherwise falls back to "all" */
export function keepFilterIfPresent(rows: SetupAuditTrailRow[], key: FilterKey, filterValue: string): string {
  if (!filterValue || rows.some((row) => row[key] === filterValue)) {
    return filterValue;
  }
  return SETUP_AUDIT_TRAIL_ALL;
}

const ALL_ITEM_ID = '__all__';

/** Combobox items for a user/section filter, with an "all" entry first and the row count beside each value */
export function getFilterItems(options: SetupAuditTrailFilterOption[], allLabel: string): ListItem[] {
  return [
    { id: ALL_ITEM_ID, label: allLabel, value: SETUP_AUDIT_TRAIL_ALL },
    ...options.map(({ value, label, count }) => ({ id: value, label, secondaryLabel: `${count.toLocaleString()}`, value })),
  ];
}

/** Maps the combobox selection back to filter state, where "all" is the empty string */
export function getFilterValue(selectedId: string): string {
  return selectedId === ALL_ITEM_ID ? SETUP_AUDIT_TRAIL_ALL : selectedId;
}

export function getFilterItemId(filterValue: string): string {
  return filterValue || ALL_ITEM_ID;
}

export const EXPORT_HEADER = ['Date', 'User', 'Username', 'Section', 'Action', 'Action Code', 'Description', 'Delegate User', 'Namespace'];

export function getExportRecords(rows: readonly SetupAuditTrailRow[]): Record<string, string>[] {
  return rows.map((row) => ({
    Date: row.createdDate,
    User: row.user,
    Username: row.username,
    Section: row.section,
    Action: row.action,
    'Action Code': row.actionCode,
    Description: row.description,
    'Delegate User': row.delegateUser,
    Namespace: row.namespace,
  }));
}
