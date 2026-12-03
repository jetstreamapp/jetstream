import {
  FIELD_ACCESS_KEYS,
  FieldAccess,
  FieldAccessKey,
  FieldPermissionDifference,
  OBJECT_ACCESS_KEYS,
  ObjectAccess,
  ObjectAccessKey,
  ObjectPermissionDifference,
  PermissionDifferencesByCategory,
  PermissionSetMatch,
  PermissionSnapshot,
  SystemPermissionDifference,
  TabVisibility,
  TabVisibilityDifference,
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

const NO_ACCESS_LABEL = 'No Access';
const TAB_HIDDEN_LABEL = 'Hidden';
const NOT_AVAILABLE_LABEL = 'Not Available';

export const EMPTY_OBJECT_ACCESS: ObjectAccess = {
  read: false,
  create: false,
  edit: false,
  delete: false,
  viewAll: false,
  modifyAll: false,
  viewAllFields: false,
};

export const EMPTY_FIELD_ACCESS: FieldAccess = { read: false, edit: false };

function formatAccess<Key extends string>(keys: readonly Key[], labels: Record<Key, string>, access: Record<Key, boolean>): string {
  const granted = keys.filter((key) => access[key]).map((key) => labels[key]);
  return granted.length ? granted.join(', ') : NO_ACCESS_LABEL;
}

/** Describes what applying the row does to the target, e.g. `Grant Edit, Delete · Revoke View All` */
function formatAccessChange<Key extends string>(
  keys: readonly Key[],
  labels: Record<Key, string>,
  source: Record<Key, boolean>,
  target: Record<Key, boolean>,
): string {
  const granted = keys.filter((key) => source[key] && !target[key]).map((key) => labels[key]);
  const revoked = keys.filter((key) => !source[key] && target[key]).map((key) => labels[key]);
  return [granted.length ? `Grant ${granted.join(', ')}` : null, revoked.length ? `Revoke ${revoked.join(', ')}` : null]
    .filter(Boolean)
    .join(' · ');
}

function hasAnyAccess(access: Record<string, boolean>): boolean {
  return Object.values(access).some(Boolean);
}

function formatTabVisibility(visibility: TabVisibility | null): string {
  return visibility ? TAB_VISIBILITY_LABELS[visibility] : TAB_HIDDEN_LABEL;
}

/** A catalog that could not be read is `null`, which never counts as missing */
function isMissingFromCatalog(catalog: Set<string> | null, name: string): boolean {
  return !!catalog && !catalog.has(name);
}

/**
 * Why an object, field or tab row cannot be applied, or null when it can.
 *
 * Something the source org does not have at all is never applied: the source grants no access to it only because it
 * has nothing to grant access to, and "aligning" would take access away in the target for a reason nobody chose.
 * Something missing in the target only matters when access would be granted, since there is nothing to grant it on.
 */
function getBlockedReason({
  targetReadOnlyReason,
  missingInSource,
  missingInTarget,
  sourceGrantsAccess,
  missingInSourceReason,
  missingInTargetReason,
}: {
  targetReadOnlyReason: string | null;
  missingInSource: boolean;
  missingInTarget: boolean;
  sourceGrantsAccess: boolean;
  missingInSourceReason: string;
  missingInTargetReason: string;
}): string | null {
  if (targetReadOnlyReason) {
    return targetReadOnlyReason;
  }
  if (missingInSource) {
    return missingInSourceReason;
  }
  return missingInTarget && sourceGrantsAccess ? missingInTargetReason : null;
}

function indexByParentAndItem<Row extends { parentId: string }>(rows: Row[], getItem: (row: Row) => string): Map<string, Map<string, Row>> {
  const output = new Map<string, Map<string, Row>>();
  rows.forEach((row) => {
    let itemsForParent = output.get(row.parentId);
    if (!itemsForParent) {
      itemsForParent = new Map();
      output.set(row.parentId, itemsForParent);
    }
    itemsForParent.set(getItem(row), row);
  });
  return output;
}

function unionKeys<Value>(first: Map<string, Value> | undefined, second: Map<string, Value> | undefined): string[] {
  return Array.from(new Set([...(first?.keys() || []), ...(second?.keys() || [])])).sort((a, b) => a.localeCompare(b));
}

/**
 * Compares the permissions of each matched profile and permission set and returns one row per object, field, tab and
 * system permission whose access is not the same in both orgs.
 *
 * A missing permission record and a record that grants nothing are the same thing to Salesforce, so they never
 * count as a difference.
 */
export function computePermissionDifferences(
  matches: PermissionSetMatch[],
  source: PermissionSnapshot,
  target: PermissionSnapshot,
): PermissionDifferencesByCategory {
  const sourceObjects = indexByParentAndItem(source.objectPermissions, ({ sobject }) => sobject);
  const targetObjects = indexByParentAndItem(target.objectPermissions, ({ sobject }) => sobject);
  const sourceFields = indexByParentAndItem(source.fieldPermissions, ({ field }) => field);
  const targetFields = indexByParentAndItem(target.fieldPermissions, ({ field }) => field);
  const sourceTabs = indexByParentAndItem(source.tabSettings, ({ name }) => name);
  const targetTabs = indexByParentAndItem(target.tabSettings, ({ name }) => name);

  const sourceSystemLabels = new Map(source.systemPermissionFields.map(({ name, label }) => [name, label]));
  const targetSystemLabels = new Map(target.systemPermissionFields.map(({ name, label }) => [name, label]));
  const targetReadOnlySystemPermissions = new Set(
    target.systemPermissionFields.filter(({ updateable }) => !updateable).map(({ name }) => name),
  );
  const systemPermissionNames = Array.from(new Set([...sourceSystemLabels.keys(), ...targetSystemLabels.keys()])).sort((first, second) => {
    const firstLabel = sourceSystemLabels.get(first) || targetSystemLabels.get(first) || first;
    const secondLabel = sourceSystemLabels.get(second) || targetSystemLabels.get(second) || second;
    return firstLabel.localeCompare(secondLabel) || first.localeCompare(second);
  });

  const output: PermissionDifferencesByCategory = { object: [], field: [], tab: [], system: [] };

  matches.forEach((match) => {
    const targetProfileId = match.type === 'Profile' ? match.target.ProfileId || null : null;
    const base = {
      matchKey: match.key,
      parentLabel: match.label,
      parentType: match.type,
      targetParentId: match.target.Id,
      targetProfileId,
    };

    const sourceObjectRows = sourceObjects.get(match.source.Id);
    const targetObjectRows = targetObjects.get(match.target.Id);
    unionKeys(sourceObjectRows, targetObjectRows).forEach((sobject) => {
      const sourceAccess = sourceObjectRows?.get(sobject)?.access || EMPTY_OBJECT_ACCESS;
      const targetRow = targetObjectRows?.get(sobject);
      const targetAccess = targetRow?.access || EMPTY_OBJECT_ACCESS;
      if (OBJECT_ACCESS_KEYS.every((key) => sourceAccess[key] === targetAccess[key])) {
        return;
      }
      const missingInSource = isMissingFromCatalog(source.catalog.objects, sobject);
      const missingInTarget = isMissingFromCatalog(target.catalog.objects, sobject);
      const row: ObjectPermissionDifference = {
        ...base,
        id: `object:${match.key}:${sobject}`,
        category: 'object',
        itemName: sobject,
        itemLabel: sobject,
        source: sourceAccess,
        target: targetAccess,
        targetRecordId: targetRow?.id || null,
        sourceDisplay: missingInSource ? NOT_AVAILABLE_LABEL : formatAccess(OBJECT_ACCESS_KEYS, OBJECT_ACCESS_LABELS, sourceAccess),
        targetDisplay: missingInTarget ? NOT_AVAILABLE_LABEL : formatAccess(OBJECT_ACCESS_KEYS, OBJECT_ACCESS_LABELS, targetAccess),
        changeDisplay: missingInSource ? '' : formatAccessChange(OBJECT_ACCESS_KEYS, OBJECT_ACCESS_LABELS, sourceAccess, targetAccess),
        blockedReason: getBlockedReason({
          targetReadOnlyReason: match.targetReadOnlyReason,
          missingInSource,
          missingInTarget,
          sourceGrantsAccess: hasAnyAccess(sourceAccess),
          missingInSourceReason: 'The object does not exist in the source org, so there is nothing to align to',
          missingInTargetReason: 'The object does not exist in the target org',
        }),
      };
      output.object.push(row);
    });

    const sourceFieldRows = sourceFields.get(match.source.Id);
    const targetFieldRows = targetFields.get(match.target.Id);
    unionKeys(sourceFieldRows, targetFieldRows).forEach((field) => {
      const sourceRow = sourceFieldRows?.get(field);
      const targetRow = targetFieldRows?.get(field);
      const sourceAccess = sourceRow?.access || EMPTY_FIELD_ACCESS;
      const targetAccess = targetRow?.access || EMPTY_FIELD_ACCESS;
      if (FIELD_ACCESS_KEYS.every((key) => sourceAccess[key] === targetAccess[key])) {
        return;
      }
      const sobject = sourceRow?.sobject || targetRow?.sobject || field.split('.')[0];
      const missingInSource = isMissingFromCatalog(source.catalog.fields, field);
      const missingInTarget = isMissingFromCatalog(target.catalog.fields, field);
      const row: FieldPermissionDifference = {
        ...base,
        id: `field:${match.key}:${field}`,
        category: 'field',
        sobject,
        itemName: field,
        itemLabel: field.slice(field.indexOf('.') + 1),
        source: sourceAccess,
        target: targetAccess,
        targetRecordId: targetRow?.id || null,
        sourceDisplay: missingInSource ? NOT_AVAILABLE_LABEL : formatAccess(FIELD_ACCESS_KEYS, FIELD_ACCESS_LABELS, sourceAccess),
        targetDisplay: missingInTarget ? NOT_AVAILABLE_LABEL : formatAccess(FIELD_ACCESS_KEYS, FIELD_ACCESS_LABELS, targetAccess),
        changeDisplay: missingInSource ? '' : formatAccessChange(FIELD_ACCESS_KEYS, FIELD_ACCESS_LABELS, sourceAccess, targetAccess),
        blockedReason: getBlockedReason({
          targetReadOnlyReason: match.targetReadOnlyReason,
          missingInSource,
          missingInTarget,
          sourceGrantsAccess: hasAnyAccess(sourceAccess),
          missingInSourceReason:
            'The field does not exist in the source org, or its access cannot be set there, so there is nothing to align to',
          missingInTargetReason: 'The field does not exist in the target org, or its access cannot be changed there',
        }),
      };
      output.field.push(row);
    });

    const sourceTabRows = sourceTabs.get(match.source.Id);
    const targetTabRows = targetTabs.get(match.target.Id);
    unionKeys(sourceTabRows, targetTabRows).forEach((tabName) => {
      const sourceVisibility = sourceTabRows?.get(tabName)?.visibility || null;
      const targetRow = targetTabRows?.get(tabName);
      const targetVisibility = targetRow?.visibility || null;
      if (sourceVisibility === targetVisibility) {
        return;
      }
      const missingInSource = isMissingFromCatalog(source.catalog.tabs, tabName);
      const missingInTarget = isMissingFromCatalog(target.catalog.tabs, tabName);
      const row: TabVisibilityDifference = {
        ...base,
        id: `tab:${match.key}:${tabName}`,
        category: 'tab',
        itemName: tabName,
        itemLabel: tabName,
        source: sourceVisibility,
        target: targetVisibility,
        targetRecordId: targetRow?.id || null,
        sourceDisplay: missingInSource ? NOT_AVAILABLE_LABEL : formatTabVisibility(sourceVisibility),
        targetDisplay: missingInTarget ? NOT_AVAILABLE_LABEL : formatTabVisibility(targetVisibility),
        changeDisplay: missingInSource ? '' : `Set to ${formatTabVisibility(sourceVisibility)}`,
        blockedReason: getBlockedReason({
          targetReadOnlyReason: match.targetReadOnlyReason,
          missingInSource,
          missingInTarget,
          sourceGrantsAccess: !!sourceVisibility,
          missingInSourceReason: 'The tab does not exist in the source org, so there is nothing to align to',
          missingInTargetReason: 'The tab does not exist in the target org',
        }),
      };
      output.tab.push(row);
    });

    const sourceSystem = source.systemPermissionsByParentId[match.source.Id] || {};
    const targetSystem = target.systemPermissionsByParentId[match.target.Id] || {};
    systemPermissionNames.forEach((permissionName) => {
      const sourceEnabled = sourceSystemLabels.has(permissionName) ? !!sourceSystem[permissionName] : null;
      const targetEnabled = targetSystemLabels.has(permissionName) ? !!targetSystem[permissionName] : null;
      // A permission one org does not have at all is only worth reporting when the other org grants it
      if (sourceEnabled === targetEnabled || (!sourceEnabled && !targetEnabled)) {
        return;
      }
      let blockedReason = match.targetReadOnlyReason;
      if (!blockedReason && targetEnabled === null) {
        blockedReason = 'The target org does not have this permission';
      } else if (!blockedReason && sourceEnabled === null) {
        blockedReason = 'The source org does not have this permission, so there is nothing to align to';
      } else if (!blockedReason && targetReadOnlySystemPermissions.has(permissionName)) {
        blockedReason = 'The user connected to the target org is not allowed to change this permission';
      }
      // System permissions on a profile are written to the Profile record, which cannot be done without its id
      if (!blockedReason && match.type === 'Profile' && !targetProfileId) {
        blockedReason = 'The profile could not be identified in the target org';
      }
      const row: SystemPermissionDifference = {
        ...base,
        id: `system:${match.key}:${permissionName}`,
        category: 'system',
        itemName: permissionName,
        itemLabel: sourceSystemLabels.get(permissionName) || targetSystemLabels.get(permissionName) || permissionName,
        source: sourceEnabled,
        target: targetEnabled,
        targetProfileId,
        sourceDisplay: sourceEnabled === null ? NOT_AVAILABLE_LABEL : sourceEnabled ? 'Enabled' : 'Disabled',
        targetDisplay: targetEnabled === null ? NOT_AVAILABLE_LABEL : targetEnabled ? 'Enabled' : 'Disabled',
        // With no source value there is nothing to change the target to
        changeDisplay: sourceEnabled === null ? '' : sourceEnabled ? 'Enable' : 'Disable',
        blockedReason,
      };
      output.system.push(row);
    });
  });

  return output;
}
