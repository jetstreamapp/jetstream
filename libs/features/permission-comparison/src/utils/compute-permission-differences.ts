import {
  FIELD_ACCESS_KEYS,
  FieldAccess,
  FieldPermissionDifference,
  OBJECT_ACCESS_KEYS,
  ObjectAccess,
  ObjectPermissionDifference,
  PermissionComparisonCoverage,
  PermissionDifferenceCategory,
  PermissionDifferencesByCategory,
  PermissionSetMatch,
  PermissionSnapshot,
  SETUP_ENTITY_TYPE_LABELS,
  SETUP_ENTITY_TYPES,
  SetupEntityAccessDifference,
  SetupEntityType,
  SystemPermissionDifference,
  TabVisibilityDifference,
} from './permission-comparison-types';
import { describePermissionChange, formatPermissionValue, NO_CHANGE, NOT_AVAILABLE_LABEL } from './permission-value-formatters';

/** Salesforce reports access it derives from something else with a placeholder id, which cannot be deleted to revoke it */
const PLACEHOLDER_ID_PREFIX = '000';

const UNVERIFIED_LABEL = 'Unverified';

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

function hasAnyAccess(access: Record<string, boolean>): boolean {
  return Object.values(access).some(Boolean);
}

type CatalogStatus = 'available' | 'missing' | 'unverified';

/**
 * Whether an org has the object, field or tab. A permission record is as good as a catalog entry when the catalog could
 * not be read, but having neither proves nothing.
 */
function getCatalogStatus(catalog: { has: (name: string) => boolean } | null, name: string, hasRecord: boolean): CatalogStatus {
  if (catalog) {
    return catalog.has(name) ? 'available' : 'missing';
  }
  return hasRecord ? 'available' : 'unverified';
}

/**
 * Why an object, field, tab or setup entity row cannot be applied, or null when it can.
 *
 * Something the source org does not have at all is never applied: the source grants no access to it only because it
 * has nothing to grant access to, and "aligning" would take access away in the target for a reason nobody chose. The
 * same goes for something that could not be confirmed to exist in the source.
 * Something missing in the target only matters when access would be granted, since there is nothing to grant it on.
 */
function getBlockedReason({
  itemType,
  targetReadOnlyReason,
  sourceStatus,
  targetStatus,
  sourceGrantsAccess,
}: {
  itemType: 'object' | 'field' | 'tab' | 'Apex class' | 'Visualforce page' | 'custom permission';
  targetReadOnlyReason: string | null;
  sourceStatus: CatalogStatus;
  targetStatus: CatalogStatus;
  sourceGrantsAccess: boolean;
}): string | null {
  // A field can exist without accepting field permissions (e.g. a required field), which looks the same from here
  const orCannotBeSet = itemType === 'field' ? ', or its access cannot be set there (for example, a required field)' : '';
  if (targetReadOnlyReason) {
    return targetReadOnlyReason;
  }
  if (sourceStatus === 'missing') {
    return `The ${itemType} does not exist in the source org${orCannotBeSet}. The access in the target org is left as it is.`;
  }
  if (sourceStatus === 'unverified') {
    return `Could not confirm that the ${itemType} exists in the source org. Refresh the comparison to try again.`;
  }
  return targetStatus === 'missing' && sourceGrantsAccess
    ? `The ${itemType} does not exist in the target org${orCannotBeSet}. Deploy it to the target org, then refresh the comparison.`
    : null;
}

/**
 * Access can be left over for something the target no longer lists. The access is what gets revoked, so it is shown as it is
 * and this explains why it is there.
 */
function getLeftoverAccessNote(targetStatus: CatalogStatus, hasTargetRecord: boolean, blockedReason: string | null): string | null {
  return !blockedReason && targetStatus === 'missing' && hasTargetRecord
    ? 'The target org still has this access, but does not list what it is for.'
    : null;
}

const SETUP_ENTITY_ITEM_TYPES = {
  ApexClass: 'Apex class',
  ApexPage: 'Visualforce page',
  CustomPermission: 'custom permission',
} as const satisfies Record<SetupEntityType, string>;

function getSetupItemKey(entityType: SetupEntityType, name: string): string {
  return `${entityType}:${name}`;
}

function getAccessDisplay(status: CatalogStatus, value: Parameters<typeof formatPermissionValue>[0]): string {
  if (status === 'missing') {
    return NOT_AVAILABLE_LABEL;
  }
  return status === 'unverified' ? UNVERIFIED_LABEL : formatPermissionValue(value);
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
 * Compares the permissions of each matched profile and permission set and returns one row per object, field, tab, setup
 * entity and system permission whose access is not the same in both orgs.
 *
 * A missing permission record and a record that grants nothing are the same thing to Salesforce, so they never
 * count as a difference.
 *
 * @param objectLabels Object api name => label, for objects whose label is known
 */
export function computePermissionDifferences(
  matches: PermissionSetMatch[],
  source: PermissionSnapshot,
  target: PermissionSnapshot,
  objectLabels: ReadonlyMap<string, string> = new Map(),
): PermissionDifferencesByCategory {
  const sourceObjects = indexByParentAndItem(source.objectPermissions, ({ sobject }) => sobject);
  const targetObjects = indexByParentAndItem(target.objectPermissions, ({ sobject }) => sobject);
  const sourceFields = indexByParentAndItem(source.fieldPermissions, ({ field }) => field);
  const targetFields = indexByParentAndItem(target.fieldPermissions, ({ field }) => field);
  const sourceTabs = indexByParentAndItem(source.tabSettings, ({ name }) => name);
  const targetTabs = indexByParentAndItem(target.tabSettings, ({ name }) => name);
  const sourceSetup = indexByParentAndItem(source.setupEntityAccess, ({ entityType, name }) => getSetupItemKey(entityType, name));
  const targetSetup = indexByParentAndItem(target.setupEntityAccess, ({ entityType, name }) => getSetupItemKey(entityType, name));

  // Without the names from both orgs, access cannot be told apart from access that could not be read
  const comparableSetupTypes = new Set<SetupEntityType>(
    SETUP_ENTITY_TYPES.filter((entityType) => source.catalog.setupEntities[entityType] && target.catalog.setupEntities[entityType]),
  );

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

  const output: PermissionDifferencesByCategory = { object: [], field: [], tab: [], setup: [], system: [] };

  matches.forEach((match) => {
    const targetProfileId = match.type === 'Profile' ? match.target.ProfileId || null : null;
    const base = {
      matchKey: match.key,
      parentLabel: match.label,
      parentName: match.name,
      targetParentLabel: match.type === 'Profile' ? match.target.Profile?.Name || match.label : match.target.Label || match.label,
      parentType: match.type,
      targetParentId: match.target.Id,
      targetProfileId,
    };

    const sourceObjectRows = sourceObjects.get(match.source.Id);
    const targetObjectRows = targetObjects.get(match.target.Id);
    unionKeys(sourceObjectRows, targetObjectRows).forEach((sobject) => {
      const sourceRow = sourceObjectRows?.get(sobject);
      const targetRow = targetObjectRows?.get(sobject);
      const access = {
        category: 'object' as const,
        source: sourceRow?.access || EMPTY_OBJECT_ACCESS,
        target: targetRow?.access || EMPTY_OBJECT_ACCESS,
      };
      if (OBJECT_ACCESS_KEYS.every((key) => access.source[key] === access.target[key])) {
        return;
      }
      const sourceStatus = getCatalogStatus(source.catalog.objects, sobject, !!sourceRow);
      const targetStatus = getCatalogStatus(target.catalog.objects, sobject, !!targetRow);
      const blockedReason = getBlockedReason({
        itemType: 'object',
        targetReadOnlyReason: match.targetReadOnlyReason,
        sourceStatus,
        targetStatus,
        sourceGrantsAccess: hasAnyAccess(access.source),
      });
      const row: ObjectPermissionDifference = {
        ...base,
        ...access,
        ...(sourceStatus === 'available' ? describePermissionChange(access) : NO_CHANGE),
        id: `object:${match.key}:${sobject}`,
        itemName: sobject,
        itemLabel: objectLabels.get(sobject) || sobject,
        targetRecordId: targetRow?.id || null,
        sourceDisplay: getAccessDisplay(sourceStatus, access),
        targetDisplay: getAccessDisplay(targetRow ? 'available' : targetStatus, { ...access, source: access.target }),
        blockedReason,
        note: getLeftoverAccessNote(targetStatus, !!targetRow, blockedReason),
      };
      output.object.push(row);
    });

    const sourceFieldRows = sourceFields.get(match.source.Id);
    const targetFieldRows = targetFields.get(match.target.Id);
    unionKeys(sourceFieldRows, targetFieldRows).forEach((field) => {
      const sourceRow = sourceFieldRows?.get(field);
      const targetRow = targetFieldRows?.get(field);
      const access = {
        category: 'field' as const,
        source: sourceRow?.access || EMPTY_FIELD_ACCESS,
        target: targetRow?.access || EMPTY_FIELD_ACCESS,
      };
      if (FIELD_ACCESS_KEYS.every((key) => access.source[key] === access.target[key])) {
        return;
      }
      const sourceStatus = getCatalogStatus(source.catalog.fields, field, !!sourceRow);
      const targetStatus = getCatalogStatus(target.catalog.fields, field, !!targetRow);
      const blockedReason = getBlockedReason({
        itemType: 'field',
        targetReadOnlyReason: match.targetReadOnlyReason,
        sourceStatus,
        targetStatus,
        sourceGrantsAccess: hasAnyAccess(access.source),
      });
      const row: FieldPermissionDifference = {
        ...base,
        ...access,
        ...(sourceStatus === 'available' ? describePermissionChange(access) : NO_CHANGE),
        id: `field:${match.key}:${field}`,
        sobject: sourceRow?.sobject || targetRow?.sobject || field.split('.')[0],
        itemName: field,
        itemLabel: field.slice(field.indexOf('.') + 1),
        targetRecordId: targetRow?.id || null,
        sourceDisplay: getAccessDisplay(sourceStatus, access),
        targetDisplay: getAccessDisplay(targetRow ? 'available' : targetStatus, { ...access, source: access.target }),
        blockedReason,
        note: getLeftoverAccessNote(targetStatus, !!targetRow, blockedReason),
      };
      output.field.push(row);
    });

    const sourceTabRows = sourceTabs.get(match.source.Id);
    const targetTabRows = targetTabs.get(match.target.Id);
    unionKeys(sourceTabRows, targetTabRows).forEach((tabName) => {
      const sourceRow = sourceTabRows?.get(tabName);
      const targetRow = targetTabRows?.get(tabName);
      const access = { category: 'tab' as const, source: sourceRow?.visibility || null, target: targetRow?.visibility || null };
      if (access.source === access.target) {
        return;
      }
      const sourceStatus = getCatalogStatus(source.catalog.tabs, tabName, !!sourceRow);
      const targetStatus = getCatalogStatus(target.catalog.tabs, tabName, !!targetRow);
      const blockedReason = getBlockedReason({
        itemType: 'tab',
        targetReadOnlyReason: match.targetReadOnlyReason,
        sourceStatus,
        targetStatus,
        sourceGrantsAccess: !!access.source,
      });
      const row: TabVisibilityDifference = {
        ...base,
        ...access,
        ...(sourceStatus === 'available' ? describePermissionChange(access) : NO_CHANGE),
        id: `tab:${match.key}:${tabName}`,
        itemName: tabName,
        itemLabel: source.catalog.tabs?.get(tabName) || target.catalog.tabs?.get(tabName) || tabName,
        targetRecordId: targetRow?.id || null,
        sourceDisplay: getAccessDisplay(sourceStatus, access),
        targetDisplay: getAccessDisplay(targetRow ? 'available' : targetStatus, { ...access, source: access.target }),
        blockedReason,
        note: getLeftoverAccessNote(targetStatus, !!targetRow, blockedReason),
      };
      output.tab.push(row);
    });

    const sourceSetupRows = sourceSetup.get(match.source.Id);
    const targetSetupRows = targetSetup.get(match.target.Id);
    unionKeys(sourceSetupRows, targetSetupRows).forEach((setupItemKey) => {
      const sourceRow = sourceSetupRows?.get(setupItemKey);
      const targetRow = targetSetupRows?.get(setupItemKey);
      const { entityType, name } = (sourceRow || targetRow) as NonNullable<typeof sourceRow>;
      // The record exists only when access is granted, so having one on each side means there is no difference
      if ((sourceRow && targetRow) || !comparableSetupTypes.has(entityType)) {
        return;
      }
      const access = { category: 'setup' as const, source: !!sourceRow, target: !!targetRow };
      const sourceItem = source.catalog.setupEntities[entityType]?.get(name);
      const targetItem = target.catalog.setupEntities[entityType]?.get(name);
      const sourceStatus: CatalogStatus = sourceItem ? 'available' : 'missing';
      const targetStatus: CatalogStatus = targetItem ? 'available' : 'missing';
      let blockedReason = getBlockedReason({
        itemType: SETUP_ENTITY_ITEM_TYPES[entityType],
        targetReadOnlyReason: match.targetReadOnlyReason,
        sourceStatus,
        targetStatus,
        sourceGrantsAccess: access.source,
      });
      if (!blockedReason && targetRow?.id.startsWith(PLACEHOLDER_ID_PREFIX)) {
        blockedReason = 'The access comes from another permission in the target org, so it cannot be removed on its own.';
      }
      const row: SetupEntityAccessDifference = {
        ...base,
        ...access,
        ...(sourceStatus === 'available' ? describePermissionChange(access) : NO_CHANGE),
        id: `setup:${match.key}:${setupItemKey}`,
        entityType,
        itemName: name,
        itemLabel: sourceItem?.label || targetItem?.label || name,
        targetSetupEntityId: targetItem?.id || null,
        targetRecordId: targetRow?.id || null,
        sourceDisplay: getAccessDisplay(sourceStatus, access),
        targetDisplay: getAccessDisplay(targetRow ? 'available' : targetStatus, { ...access, source: access.target }),
        blockedReason,
      };
      output.setup.push(row);
    });

    const sourceSystem = source.systemPermissionsByParentId[match.source.Id] || {};
    const targetSystem = target.systemPermissionsByParentId[match.target.Id] || {};
    systemPermissionNames.forEach((permissionName) => {
      const access = {
        category: 'system' as const,
        source: sourceSystemLabels.has(permissionName) ? !!sourceSystem[permissionName] : null,
        target: targetSystemLabels.has(permissionName) ? !!targetSystem[permissionName] : null,
      };
      // A permission one org does not have at all is only worth reporting when the other org grants it
      if (access.source === access.target || (!access.source && !access.target)) {
        return;
      }
      let blockedReason = match.targetReadOnlyReason || match.targetSystemPermissionsReadOnlyReason;
      if (!blockedReason && access.target === null) {
        blockedReason = 'The target org does not have this permission, usually because of its edition, licenses or release.';
      } else if (!blockedReason && access.source === null) {
        blockedReason = 'The source org does not have this permission. The access in the target org is left as it is.';
      } else if (!blockedReason && targetReadOnlySystemPermissions.has(permissionName)) {
        blockedReason = 'The user connected to the target org is not allowed to change this permission.';
      }
      // System permissions on a profile are written to the Profile record, which cannot be done without its id
      if (!blockedReason && match.type === 'Profile' && !targetProfileId) {
        blockedReason = 'The profile could not be identified in the target org.';
      }
      const row: SystemPermissionDifference = {
        ...base,
        ...access,
        ...describePermissionChange(access),
        id: `system:${match.key}:${permissionName}`,
        itemName: permissionName,
        itemLabel: sourceSystemLabels.get(permissionName) || targetSystemLabels.get(permissionName) || permissionName,
        targetProfileId,
        sourceDisplay: formatPermissionValue(access),
        targetDisplay: formatPermissionValue({ category: 'system', source: access.target }),
        blockedReason,
      };
      output.system.push(row);
    });
  });

  // Rows of one parent are grouped by type of entity, which reads better than one alphabetical run across all of them
  output.setup.sort(
    (first, second) =>
      first.parentLabel.localeCompare(second.parentLabel) ||
      SETUP_ENTITY_TYPE_LABELS[first.entityType].localeCompare(SETUP_ENTITY_TYPE_LABELS[second.entityType]) ||
      first.itemLabel.localeCompare(second.itemLabel),
  );

  return output;
}

/** Only setup entity access is left out when it cannot be read, every other type is compared from the permission records alone */
export function getComparisonCoverage(
  categories: readonly PermissionDifferenceCategory[],
  source: PermissionSnapshot,
  target: PermissionSnapshot,
): Map<PermissionDifferenceCategory, PermissionComparisonCoverage> {
  const coverage = new Map(
    categories.map((category): [PermissionDifferenceCategory, PermissionComparisonCoverage] => [category, 'complete']),
  );
  if (coverage.has('setup')) {
    const comparedTypeCount = SETUP_ENTITY_TYPES.filter(
      (entityType) => source.catalog.setupEntities[entityType] && target.catalog.setupEntities[entityType],
    ).length;
    const isPartial =
      comparedTypeCount < SETUP_ENTITY_TYPES.length || source.unresolvedSetupEntityCount > 0 || target.unresolvedSetupEntityCount > 0;
    coverage.set('setup', comparedTypeCount === 0 ? 'none' : isPartial ? 'partial' : 'complete');
  }
  return coverage;
}
