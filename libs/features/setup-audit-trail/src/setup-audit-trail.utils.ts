import { SetupAuditTrailFilters, SetupAuditTrailRecord, SetupAuditTrailRow } from './setup-audit-trail.types';

/** Salesforce only retains the last 180 days of audit trail */
export const MAX_RETENTION_DAYS = 180;

export const DATE_RANGE_OPTIONS = [
  { value: 7, label: 'Last 7 days' },
  { value: 30, label: 'Last 30 days' },
  { value: 90, label: 'Last 90 days' },
  { value: MAX_RETENTION_DAYS, label: 'Last 180 days (all)' },
] as const;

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
  const override = ACTION_LABEL_OVERRIDES[action];
  if (override) {
    return override;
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
  return {
    Id: record.Id,
    createdDate: record.CreatedDate,
    user: record.CreatedBy?.Name || SYSTEM_USER_LABEL,
    username: record.CreatedBy?.Username || '',
    section: record.Section || '',
    action: getActionLabel(record.Action),
    actionCode: record.Action,
    description: record.Display || '',
    delegateUser: record.DelegateUser || '',
    namespace: record.ResponsibleNamespacePrefix || '',
  };
}

export function filterRows(rows: SetupAuditTrailRow[], { user, section, searchText }: SetupAuditTrailFilters): SetupAuditTrailRow[] {
  const search = searchText.trim().toLowerCase();
  return rows.filter((row) => {
    if (user && row.user !== user) {
      return false;
    }
    if (section && row.section !== section) {
      return false;
    }
    if (search) {
      const haystack = `${row.description} ${row.action} ${row.actionCode} ${row.section} ${row.user} ${row.username}`.toLowerCase();
      return haystack.includes(search);
    }
    return true;
  });
}

/** Distinct values with how many rows have each, most frequent first */
export function getCounts(rows: SetupAuditTrailRow[], key: 'user' | 'section'): { value: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const value = row[key];
    if (value) {
      counts.set(value, (counts.get(value) || 0) + 1);
    }
  }
  return Array.from(counts, ([value, count]) => ({ value, count })).sort(
    (itemA, itemB) => itemB.count - itemA.count || itemA.value.localeCompare(itemB.value),
  );
}

export const EXPORT_HEADER = ['Date', 'User', 'Username', 'Section', 'Action', 'Action Code', 'Description', 'Delegate User', 'Namespace'];

export function getExportRecords(rows: SetupAuditTrailRow[]): Record<string, string>[] {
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
