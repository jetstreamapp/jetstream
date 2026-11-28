import {
  PERMISSION_DIFFERENCE_CATEGORIES,
  PERMISSION_DIFFERENCE_CATEGORY_LABELS,
  PermissionDifference,
  PermissionDifferenceCategory,
  PermissionDifferencesByCategory,
} from './permission-comparison-types';

const PARENT_TYPE_LABELS = { Profile: 'Profile', PermissionSet: 'Permission Set' } as const;

/** The column that names what the permission is on, which differs per category */
export const PERMISSION_DIFFERENCE_ITEM_LABELS: Record<PermissionDifferenceCategory, string> = {
  object: 'Object',
  field: 'Field',
  tab: 'Tab',
  system: 'Permission',
};

export function getParentTypeLabel(row: Pick<PermissionDifference, 'parentType'>): string {
  return PARENT_TYPE_LABELS[row.parentType];
}

interface ExportColumn {
  header: (labels: { category: PermissionDifferenceCategory; sourceOrgLabel: string; targetOrgLabel: string }) => string;
  value: (row: PermissionDifference) => string;
  /** Limits the column to these categories, every category has it otherwise */
  categories?: PermissionDifferenceCategory[];
}

/** Header and value are defined together so a column can never end up under the wrong heading */
const EXPORT_COLUMNS: ExportColumn[] = [
  { header: () => 'Profile / Permission Set', value: (row) => row.parentLabel },
  { header: () => 'Type', value: getParentTypeLabel },
  { header: () => 'Object', value: (row) => (row.category === 'field' ? row.sobject : ''), categories: ['field'] },
  { header: ({ category }) => PERMISSION_DIFFERENCE_ITEM_LABELS[category], value: (row) => row.itemLabel },
  { header: () => 'API Name', value: (row) => row.itemName, categories: ['system'] },
  { header: ({ sourceOrgLabel }) => `Source (${sourceOrgLabel})`, value: (row) => row.sourceDisplay },
  { header: ({ targetOrgLabel }) => `Target (${targetOrgLabel})`, value: (row) => row.targetDisplay },
  { header: () => 'Change to Align Target', value: (row) => row.changeDisplay },
  { header: () => 'Cannot Apply Because', value: (row) => row.blockedReason || '' },
];

/**
 * One worksheet per category, in the shape `FileDownloadModal` expects for a multi-sheet workbook.
 */
export function getPermissionDifferencesExport(
  differences: PermissionDifferencesByCategory,
  sourceOrgLabel: string,
  targetOrgLabel: string,
): { data: Record<string, Record<string, string>[]>; header: Record<string, string[]> } {
  const data: Record<string, Record<string, string>[]> = {};
  const header: Record<string, string[]> = {};
  PERMISSION_DIFFERENCE_CATEGORIES.forEach((category) => {
    const sheetName = PERMISSION_DIFFERENCE_CATEGORY_LABELS[category];
    const columns = EXPORT_COLUMNS.filter(({ categories }) => !categories || categories.includes(category)).map((column) => ({
      header: column.header({ category, sourceOrgLabel, targetOrgLabel }),
      value: column.value,
    }));
    header[sheetName] = columns.map((column) => column.header);
    data[sheetName] = differences[category].map((row) => Object.fromEntries(columns.map((column) => [column.header, column.value(row)])));
  });
  return { data, header };
}
