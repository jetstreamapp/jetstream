import {
  FIELD_ACCESS_KEYS,
  FieldAccessKey,
  OBJECT_ACCESS_KEYS,
  ObjectAccessKey,
  PermissionChangeDirection,
  PermissionDifference,
  TabVisibility,
} from './permission-comparison-types';

const OBJECT_ACCESS_LABELS: Record<ObjectAccessKey, string> = {
  read: 'Read',
  create: 'Create',
  edit: 'Edit',
  delete: 'Delete',
  viewAll: 'View All',
  modifyAll: 'Modify All',
  viewAllFields: 'View All Fields',
};

const FIELD_ACCESS_LABELS: Record<FieldAccessKey, string> = {
  read: 'Read',
  edit: 'Edit',
};

const TAB_VISIBILITY_LABELS: Record<TabVisibility, string> = {
  DefaultOn: 'Default On',
  DefaultOff: 'Default Off',
};

/** From least to most visible, which is what makes a tab change a grant or a revoke */
const TAB_VISIBILITY_ORDER: (TabVisibility | null)[] = [null, 'DefaultOff', 'DefaultOn'];

const NO_ACCESS_LABEL = 'No Access';
const TAB_HIDDEN_LABEL = 'Hidden';
export const NOT_AVAILABLE_LABEL = 'Not Available';

export interface PermissionChangeDescription {
  changeDisplay: string;
  direction: PermissionChangeDirection | null;
}

/** Used when the source has nothing to align the target to */
export const NO_CHANGE: PermissionChangeDescription = { changeDisplay: '', direction: null };

function formatAccess<Key extends string>(keys: readonly Key[], labels: Record<Key, string>, access: Record<Key, boolean>): string {
  const granted = keys.filter((key) => access[key]).map((key) => labels[key]);
  return granted.length ? granted.join(', ') : NO_ACCESS_LABEL;
}

function describeAccessChange<Key extends string>(
  keys: readonly Key[],
  labels: Record<Key, string>,
  source: Record<Key, boolean>,
  target: Record<Key, boolean>,
): PermissionChangeDescription {
  const granted = keys.filter((key) => source[key] && !target[key]).map((key) => labels[key]);
  const revoked = keys.filter((key) => !source[key] && target[key]).map((key) => labels[key]);
  return {
    changeDisplay: [granted.length ? `Grant ${granted.join(', ')}` : null, revoked.length ? `Revoke ${revoked.join(', ')}` : null]
      .filter(Boolean)
      .join(' · '),
    direction: granted.length && revoked.length ? 'mixed' : granted.length ? 'grant' : 'revoke',
  };
}

type PermissionValue = Pick<PermissionDifference, 'category' | 'source'>;

/** How the access held in `source` or `target` of a row is worded */
export function formatPermissionValue({ category, source: value }: PermissionValue): string {
  switch (category) {
    case 'object':
      return formatAccess(OBJECT_ACCESS_KEYS, OBJECT_ACCESS_LABELS, value as Record<ObjectAccessKey, boolean>);
    case 'field':
      return formatAccess(FIELD_ACCESS_KEYS, FIELD_ACCESS_LABELS, value as Record<FieldAccessKey, boolean>);
    case 'tab':
      return value ? TAB_VISIBILITY_LABELS[value as TabVisibility] : TAB_HIDDEN_LABEL;
    case 'setup':
      return value ? 'Enabled' : NO_ACCESS_LABEL;
    case 'system':
      return value === null ? NOT_AVAILABLE_LABEL : value ? 'Enabled' : 'Disabled';
  }
}

type PermissionChange =
  | Pick<Extract<PermissionDifference, { category: 'object' }>, 'category' | 'source' | 'target'>
  | Pick<Extract<PermissionDifference, { category: 'field' }>, 'category' | 'source' | 'target'>
  | Pick<Extract<PermissionDifference, { category: 'tab' }>, 'category' | 'source' | 'target'>
  | Pick<Extract<PermissionDifference, { category: 'setup' }>, 'category' | 'source' | 'target'>
  | Pick<Extract<PermissionDifference, { category: 'system' }>, 'category' | 'source' | 'target'>;

/** Describes what applying the row does to the target, e.g. `Grant Edit, Delete · Revoke View All` */
export function describePermissionChange(change: PermissionChange): PermissionChangeDescription {
  switch (change.category) {
    case 'object':
      return describeAccessChange(OBJECT_ACCESS_KEYS, OBJECT_ACCESS_LABELS, change.source, change.target);
    case 'field':
      return describeAccessChange(FIELD_ACCESS_KEYS, FIELD_ACCESS_LABELS, change.source, change.target);
    case 'tab':
      return {
        changeDisplay: `Set to ${formatPermissionValue(change)}`,
        direction: TAB_VISIBILITY_ORDER.indexOf(change.source) > TAB_VISIBILITY_ORDER.indexOf(change.target) ? 'grant' : 'revoke',
      };
    case 'setup':
      return change.source
        ? { changeDisplay: 'Grant Access', direction: 'grant' }
        : { changeDisplay: 'Revoke Access', direction: 'revoke' };
    case 'system':
      return change.source === null
        ? NO_CHANGE
        : change.source
          ? { changeDisplay: 'Enable', direction: 'grant' }
          : { changeDisplay: 'Disable', direction: 'revoke' };
  }
}

/** Whether two access values are the same, for any category */
export function isSamePermissionValue(first: PermissionDifference['source'], second: PermissionDifference['source']): boolean {
  if (first && second && typeof first === 'object' && typeof second === 'object') {
    const secondAccess = second as Record<string, boolean>;
    return Object.entries(first).every(([key, value]) => secondAccess[key] === value);
  }
  return first === second;
}
