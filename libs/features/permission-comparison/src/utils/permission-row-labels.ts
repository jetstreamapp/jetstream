import { PermissionDifference, PermissionDifferenceCategory, SETUP_ENTITY_TYPE_LABELS } from './permission-comparison-types';

const PERMISSION_TYPE_LABELS: Record<Exclude<PermissionDifferenceCategory, 'setup'>, string> = {
  object: 'Object',
  field: 'Field',
  tab: 'Tab',
  system: 'System Permission',
};

/** What kind of thing one row is about, e.g. `Field` or `Apex Class` */
export function getPermissionTypeLabel(row: PermissionDifference): string {
  return row.category === 'setup' ? SETUP_ENTITY_TYPE_LABELS[row.entityType] : PERMISSION_TYPE_LABELS[row.category];
}

/** What a row is about when rows of every type are listed together, where the label of a field says nothing on its own */
export function getPermissionItemLabel({ category, itemName, itemLabel }: PermissionDifference): string {
  return category === 'field' ? itemName : itemLabel;
}

/**
 * Names what is changed in the target. Labels are not unique, and the label in the source can be another one, so the api
 * name (or that it is a profile) is part of it.
 */
export function getTargetParentName({
  parentType,
  parentName,
  targetParentLabel,
}: Pick<PermissionDifference, 'parentType' | 'parentName' | 'targetParentLabel'>): string {
  return `${targetParentLabel} (${parentType === 'Profile' ? 'Profile' : parentName})`;
}

/** Label in the source, plus the one in the target when that is not the same */
export function getComparedParentLabel({
  parentLabel,
  targetParentLabel,
}: Pick<PermissionDifference, 'parentLabel' | 'targetParentLabel'>): string {
  return parentLabel === targetParentLabel ? parentLabel : `${parentLabel} (target: ${targetParentLabel})`;
}
