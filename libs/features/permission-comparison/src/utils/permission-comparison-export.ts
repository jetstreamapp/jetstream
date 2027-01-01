import type { SalesforceOrgUi } from '@jetstream/types';
import {
  hasCategoryLimitedByObject,
  PERMISSION_APPLY_OUTCOME_LABELS,
  PERMISSION_DIFFERENCE_CATEGORIES,
  PERMISSION_DIFFERENCE_CATEGORY_LABELS,
  PERMISSION_DIFFERENCE_CATEGORY_SHORT_LABELS,
  PermissionApplyOutcome,
  PermissionApplyReport,
  PermissionApplyVerification,
  PermissionComparisonCoverage,
  PermissionDifference,
  PermissionDifferenceCategory,
  PermissionDifferencesByCategory,
  PermissionSetMatch,
  PermissionSetMatchResult,
  SETUP_ENTITY_TYPE_LABELS,
} from './permission-comparison-types';
import { getPermissionTypeLabel } from './permission-row-labels';
import { formatPermissionValue } from './permission-value-formatters';

const PARENT_TYPE_LABELS = { Profile: 'Profile', PermissionSet: 'Permission Set' } as const;

/** The column that names what the permission is on, which differs per category */
export const PERMISSION_DIFFERENCE_ITEM_LABELS: Record<PermissionDifferenceCategory, string> = {
  object: 'Object',
  field: 'Field',
  tab: 'Tab',
  setup: 'Name',
  system: 'Permission',
};

/** What no comparison covers, stated wherever a result could be read as "everything is the same" */
export const NOT_COMPARED_DESCRIPTION =
  'Assignments, permission set groups, app and record type access, page layouts, login hours and IP ranges are not compared.';

/** Excel does not allow sheet names over 31 characters */
const EXPORT_SHEET_NAMES: Record<PermissionDifferenceCategory, string> = {
  ...PERMISSION_DIFFERENCE_CATEGORY_LABELS,
  setup: PERMISSION_DIFFERENCE_CATEGORY_SHORT_LABELS.setup,
};

export interface WorkbookData {
  data: Record<string, Record<string, string>[]>;
  header: Record<string, string[]>;
}

export function getParentTypeLabel(row: Pick<PermissionDifference, 'parentType'>): string {
  return PARENT_TYPE_LABELS[row.parentType];
}

interface ExportColumn<Row> {
  header: string;
  value: (row: Row) => string;
}

/** Header and value are defined together so a column can never end up under the wrong heading */
function addSheet<Row>(workbook: WorkbookData, sheetName: string, columns: ExportColumn<Row>[], rows: Row[]) {
  workbook.header[sheetName] = columns.map(({ header }) => header);
  workbook.data[sheetName] = rows.map((row) => Object.fromEntries(columns.map(({ header, value }) => [header, value(row)])));
}

function addPropertySheet(workbook: WorkbookData, sheetName: string, properties: [string, string][]) {
  addSheet(
    workbook,
    sheetName,
    [
      { header: 'Property', value: ([property]) => property },
      { header: 'Value', value: ([, value]) => value },
    ],
    properties,
  );
}

function getOrgProperties(prefix: string, org: SalesforceOrgUi): [string, string][] {
  return [
    [`${prefix} Org`, org.label],
    [`${prefix} Username`, org.username],
    [`${prefix} Org Id`, org.organizationId],
    [`${prefix} URL`, org.instanceUrl],
  ];
}

function getDifferenceColumns(
  category: PermissionDifferenceCategory,
  sourceOrg: SalesforceOrgUi,
  targetOrg: SalesforceOrgUi,
  applyErrors: ReadonlyMap<string, string>,
): ExportColumn<PermissionDifference>[] {
  return [
    { header: 'Profile / Permission Set', value: (row) => row.parentLabel },
    { header: 'Profile / Permission Set API Name', value: (row) => row.parentName },
    { header: 'Label in Target', value: (row) => row.targetParentLabel },
    { header: 'Type', value: getParentTypeLabel },
    ...(category === 'field'
      ? [{ header: 'Object', value: (row: PermissionDifference) => (row.category === 'field' ? row.sobject : '') }]
      : []),
    ...(category === 'setup'
      ? [
          {
            header: 'Access To',
            value: (row: PermissionDifference) => (row.category === 'setup' ? SETUP_ENTITY_TYPE_LABELS[row.entityType] : ''),
          },
        ]
      : []),
    { header: PERMISSION_DIFFERENCE_ITEM_LABELS[category], value: (row) => row.itemLabel },
    { header: 'API Name', value: (row) => row.itemName },
    // The prefix also keeps the headings unique when both orgs have the same label
    { header: `Source (${sourceOrg.label})`, value: (row) => row.sourceDisplay },
    { header: `Target (${targetOrg.label})`, value: (row) => row.targetDisplay },
    { header: 'Change to Target', value: (row) => row.changeDisplay },
    { header: 'Cannot Apply Because', value: (row) => row.blockedReason || '' },
    { header: 'Note', value: (row) => row.note || '' },
    { header: 'Last Apply Error', value: (row) => applyErrors.get(row.id) || '' },
  ];
}

export interface PermissionDifferencesExportOptions {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  sourceReadAt: Date | null;
  targetReadAt: Date | null;
  matches: PermissionSetMatch[];
  sobjects: string[];
  categories: readonly PermissionDifferenceCategory[];
  coverage: ReadonlyMap<PermissionDifferenceCategory, PermissionComparisonCoverage>;
  differences: PermissionDifferencesByCategory;
  unmatched: Pick<PermissionSetMatchResult, 'sourceOnly' | 'targetOnly' | 'ambiguous'>;
  warnings: string[];
  applyErrors: ReadonlyMap<string, string>;
}

function getObjectsCompared(categories: readonly PermissionDifferenceCategory[], sobjects: string[]): string {
  if (!hasCategoryLimitedByObject(categories)) {
    return 'Does not apply to the permission types that were compared';
  }
  return sobjects.length ? sobjects.join(', ') : 'All objects';
}

/** A bare zero would read as "everything is the same", even when access went unchecked */
function getDifferenceCount(total: number, blockedCount: number, coverage: PermissionComparisonCoverage = 'complete'): string {
  if (coverage === 'none') {
    return 'Could not be compared, see the warnings below';
  }
  const count = `${total} (${blockedCount} cannot be applied)`;
  return coverage === 'partial' ? `${count}, incomplete, see the warnings below` : count;
}

/**
 * A workbook that stands on its own as evidence: what was compared, when and in which orgs, one sheet per permission type,
 * and what could not be compared at all.
 */
export function getPermissionDifferencesExport({
  sourceOrg,
  targetOrg,
  sourceReadAt,
  targetReadAt,
  matches,
  sobjects,
  categories,
  coverage,
  differences,
  unmatched,
  warnings,
  applyErrors,
}: PermissionDifferencesExportOptions): WorkbookData {
  const workbook: WorkbookData = { data: {}, header: {} };

  addPropertySheet(workbook, 'Summary', [
    ...getOrgProperties('Source', sourceOrg),
    ...getOrgProperties('Target', targetOrg),
    ['Source Read At', sourceReadAt?.toISOString() || ''],
    ['Target Read At', targetReadAt?.toISOString() || ''],
    ['Objects Compared', getObjectsCompared(categories, sobjects)],
    ...categories.map((category): [string, string] => {
      const rows: PermissionDifference[] = differences[category];
      const blockedCount = rows.filter(({ blockedReason }) => !!blockedReason).length;
      return [
        `${PERMISSION_DIFFERENCE_CATEGORY_LABELS[category]} Differences`,
        getDifferenceCount(rows.length, blockedCount, coverage.get(category)),
      ];
    }),
    ...PERMISSION_DIFFERENCE_CATEGORIES.filter((category) => !categories.includes(category)).map((category): [string, string] => [
      `${PERMISSION_DIFFERENCE_CATEGORY_LABELS[category]} Differences`,
      'Not compared',
    ]),
    ['Never Compared', NOT_COMPARED_DESCRIPTION],
    ['Not Matched', 'As it was when the profiles and permission sets were selected'],
    ...warnings.map((warning): [string, string] => ['Warning', warning]),
  ]);

  addSheet<PermissionSetMatch>(
    workbook,
    'Compared',
    [
      { header: 'Type', value: ({ type }) => PARENT_TYPE_LABELS[type] },
      { header: 'Label', value: ({ label }) => label },
      { header: 'API Name', value: ({ name }) => name },
      { header: 'Source Id', value: ({ source }) => source.Id },
      { header: 'Target Id', value: ({ target }) => target.Id },
    ],
    matches,
  );

  categories.forEach((category) =>
    addSheet<PermissionDifference>(
      workbook,
      EXPORT_SHEET_NAMES[category],
      getDifferenceColumns(category, sourceOrg, targetOrg, applyErrors),
      differences[category],
    ),
  );

  addSheet(
    workbook,
    'Not Matched',
    [
      { header: 'Type', value: ({ type }) => PARENT_TYPE_LABELS[type] },
      { header: 'Label', value: ({ label }) => label },
      { header: 'API Name', value: ({ name }) => name },
      { header: 'Reason', value: ({ reason }) => reason },
    ],
    [
      ...unmatched.sourceOnly.map((item) => ({ ...item, reason: `Only in source (${sourceOrg.label})` })),
      ...unmatched.targetOnly.map((item) => ({ ...item, reason: `Only in target (${targetOrg.label})` })),
      ...unmatched.ambiguous.map((item) => ({ ...item, name: item.label, reason: 'More than one has this name' })),
    ],
  );
  return workbook;
}

const VERIFICATION_DESCRIPTIONS: Record<PermissionApplyVerification, string> = {
  verified: 'Yes, the target was read again after the changes were sent',
  failed: 'No, the target could not be read afterwards. Outcomes are what Salesforce responded.',
  notNeeded: 'Not needed, no changes were sent',
};

/** A record of one apply, successes included, with the access before and after */
export function getApplyReportExport(report: PermissionApplyReport, sourceOrg: SalesforceOrgUi, targetOrg: SalesforceOrgUi): WorkbookData {
  const workbook: WorkbookData = { data: {}, header: {} };
  const countByOutcome = new Map<PermissionApplyOutcome, number>();
  report.results.forEach(({ outcome }) => countByOutcome.set(outcome, (countByOutcome.get(outcome) || 0) + 1));

  addPropertySheet(workbook, 'Summary', [
    ...getOrgProperties('Source', sourceOrg),
    ...getOrgProperties('Target', targetOrg),
    ['Started At', report.startedAt.toISOString()],
    ['Finished At', report.finishedAt.toISOString()],
    ['Changes Requested', String(report.rows.length)],
    ...Array.from(countByOutcome).map(([outcome, count]): [string, string] => [PERMISSION_APPLY_OUTCOME_LABELS[outcome], String(count)]),
    // An unexpected error can end the run after changes were sent, which `notNeeded` would deny
    ['Verified', report.fatalError ? 'No, the run ended unexpectedly' : VERIFICATION_DESCRIPTIONS[report.verification]],
    ['Before', 'What the target had when it was compared. A change is only sent when that is still the case.'],
    ['Actual', 'What the target had the last time it was read during this run. Blank when it was not read.'],
    ...(report.fatalError ? [['Error', report.fatalError] as [string, string]] : []),
  ]);

  addSheet<PermissionDifference>(
    workbook,
    'Changes',
    [
      {
        header: 'Outcome',
        value: ({ id }) => {
          const result = report.results.get(id);
          return PERMISSION_APPLY_OUTCOME_LABELS[result?.outcome || 'unknown'];
        },
      },
      { header: 'Profile / Permission Set', value: (row) => row.targetParentLabel },
      { header: 'Profile / Permission Set API Name', value: (row) => row.parentName },
      { header: 'Label in Source', value: (row) => row.parentLabel },
      { header: 'Type', value: getParentTypeLabel },
      { header: 'Permission Type', value: getPermissionTypeLabel },
      { header: 'Permission', value: ({ itemLabel }) => itemLabel },
      { header: 'API Name', value: ({ itemName }) => itemName },
      { header: 'Before', value: ({ targetDisplay }) => targetDisplay },
      { header: 'Requested', value: formatPermissionValue },
      { header: 'Actual', value: ({ id }) => report.results.get(id)?.observedDisplay || '' },
      { header: 'Change to Target', value: ({ changeDisplay }) => changeDisplay },
      { header: 'Reason', value: ({ id }) => report.results.get(id)?.message || '' },
    ],
    report.rows,
  );
  return workbook;
}
