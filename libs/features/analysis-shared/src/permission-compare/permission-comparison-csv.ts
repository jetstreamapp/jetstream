import { PERMISSION_CHANGE_CATEGORY_LABELS, type PermissionExportComparison } from './compare-permission-exports';

export const PERMISSION_COMPARISON_CSV_HEADER = [
  'Result',
  'Change',
  'Type',
  'Profile / permission set / group',
  'Parent Id',
  'Target',
  'Permission',
  'Message',
  'Baseline run',
  'Compared run',
  'Object scope',
  'Coverage warnings',
];

/** Rows carry the dates, scope and warnings so they stay with the data when a file is filtered or shared */
export function getPermissionComparisonCsvRows(
  comparison: Extract<PermissionExportComparison, { status: 'compared' }>,
  { baselineDate, currentDate }: { baselineDate: Date; currentDate: Date },
): Record<string, string>[] {
  const { changes, findings, warnings, objectScope } = comparison;
  const context = {
    'Baseline run': baselineDate.toISOString(),
    'Compared run': currentDate.toISOString(),
    'Object scope': objectScope.length > 0 ? objectScope.join(', ') : 'All objects',
    'Coverage warnings': [...warnings, ...(findings.status === 'skipped' ? [findings.reason] : [])].join(' '),
  };
  const toRow = (values: Record<string, string>): Record<string, string> =>
    Object.fromEntries(PERMISSION_COMPARISON_CSV_HEADER.map((column) => [column, values[column] ?? '']));

  const rows = [
    ...changes.map(({ change, category, parentLabel, parentId, target, permission }) =>
      toRow({
        ...context,
        Result: 'Observed configuration change',
        Change: change,
        Type: PERMISSION_CHANGE_CATEGORY_LABELS[category],
        'Profile / permission set / group': parentLabel,
        'Parent Id': parentId,
        Target: target,
        Permission: permission,
      }),
    ),
    ...(findings.status === 'compared' ? findings.changes : []).map(({ change, severity, code, parentLabel, parentId, target, message }) =>
      toRow({
        ...context,
        Result: 'Issue',
        Change: change,
        Type: code,
        'Profile / permission set / group': parentLabel,
        'Parent Id': parentId,
        Target: target,
        Permission: severity,
        Message: message,
      }),
    ),
  ];
  return rows.length > 0 ? rows : [toRow({ ...context, Result: 'No changes observed' })];
}
