import {
  buildFieldPermissionsByParentSoql,
  buildObjectPermissionsByParentSoql,
  buildTabSettingsByParentSoql,
  getPermissionAllowList,
} from '@jetstream/feature/analysis-shared';
import { getQuerySystemPermissions } from '@jetstream/feature/manage-permissions';
import { logger } from '@jetstream/shared/client-logger';
import { describeSObject, queryAll, queryWithRecordBudget } from '@jetstream/shared/data';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { splitArrayToMaxSize } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import type {
  FieldPermissionSnapshotRow,
  ObjectPermissionSnapshotRow,
  PermissionCatalog,
  PermissionSnapshot,
  SystemPermissionField,
  TabSettingSnapshotRow,
  TabVisibility,
} from './permission-comparison-types';

const PARENT_ID_CHUNK_SIZE = 200;
/** Keeps `SobjectType IN (...)` within SOQL length limits when many objects are selected */
const SOBJECT_CHUNK_SIZE = 80;

/**
 * Row caps per org. The limit is browser memory, not Salesforce. Unlike Permission Analysis, a comparison cannot
 * work with a partial read - a row that was cut off would be reported as access the other org is missing - so
 * hitting a cap fails the comparison and asks for a narrower selection.
 */
const ROW_BUDGETS = {
  objectPermissions: 200_000,
  fieldPermissions: 500_000,
  tabSettings: 100_000,
} as const;

const ROW_BUDGET_LABELS: Record<keyof typeof ROW_BUDGETS, string> = {
  objectPermissions: 'object permissions',
  fieldPermissions: 'field permissions',
  tabSettings: 'tab settings',
};

export interface PermissionSnapshotProgress {
  /** What is being read right now */
  label: string;
  /** Queries finished so far, out of `totalSteps` */
  completedSteps: number;
  totalSteps: number;
}

export interface LoadPermissionSnapshotOptions {
  /** Limits object, field and tab permissions to these objects. Empty compares every object. */
  sobjects: string[];
  onProgress?: (progress: PermissionSnapshotProgress) => void;
  isCanceled?: () => boolean;
}

export class PermissionComparisonCanceledError extends Error {
  constructor() {
    super('Comparison canceled');
  }
}

function throwIfCanceled(isCanceled: LoadPermissionSnapshotOptions['isCanceled']) {
  if (isCanceled?.()) {
    throw new PermissionComparisonCanceledError();
  }
}

const STANDARD_TAB_PREFIX = 'standard-';

/**
 * The object a tab is for, used only to keep tabs inside the object scope of a comparison. `standard-Account` =>
 * `Account`, and custom object tabs are named after the object. Not every `standard-` tab is an object
 * (`standard-home`), which is harmless here because such a name never matches a selected object.
 */
export function getTabScopeObjectName(tabName: string): string | null {
  if (tabName.startsWith(STANDARD_TAB_PREFIX)) {
    return tabName.slice(STANDARD_TAB_PREFIX.length);
  }
  return tabName.endsWith('__c') || tabName.endsWith('__x') ? tabName : null;
}

/**
 * `ObjectPermissions.SobjectType` lists every object that accepts object permissions and `FieldPermissions.Field`
 * every field that accepts field permissions, so one describe answers "does this exist in the org" for every row.
 * The cache is skipped so a field or object created moments ago is not reported as missing.
 */
async function getAllowList(org: SalesforceOrgUi, sobject: string, fieldName: string): Promise<Set<string> | null> {
  const allowList = await getPermissionAllowList(org, sobject, fieldName, { skipCache: true });
  return allowList ? new Set(allowList) : null;
}

interface TabCatalogInfo {
  tabs: Set<string> | null;
  sobjectByTabName: Map<string, string>;
}

async function getTabCatalogInfo(org: SalesforceOrgUi): Promise<TabCatalogInfo> {
  try {
    const { queryResults } = await queryAll<{ Name: string; SobjectName?: string | null }>(
      org,
      'SELECT Name, SobjectName FROM TabDefinition',
    );
    const tabs = new Set<string>();
    const sobjectByTabName = new Map<string, string>();
    queryResults.records.forEach(({ Name, SobjectName }) => {
      tabs.add(Name);
      if (SobjectName) {
        sobjectByTabName.set(Name, SobjectName);
      }
    });
    return { tabs, sobjectByTabName };
  } catch (ex) {
    logger.warn('[PERMISSION COMPARISON] Unable to query TabDefinition', ex);
    return { tabs: null, sobjectByTabName: new Map() };
  }
}

async function getCatalog(org: SalesforceOrgUi): Promise<{ catalog: PermissionCatalog; sobjectByTabName: Map<string, string> }> {
  const [objects, fields, { tabs, sobjectByTabName }] = await Promise.all([
    getAllowList(org, 'ObjectPermissions', 'SobjectType'),
    getAllowList(org, 'FieldPermissions', 'Field'),
    getTabCatalogInfo(org),
  ]);
  return { catalog: { objects, fields, tabs }, sobjectByTabName };
}

async function getSystemPermissions(
  org: SalesforceOrgUi,
  permissionSetIds: string[],
  isCanceled?: () => boolean,
): Promise<Pick<PermissionSnapshot, 'systemPermissionFields' | 'systemPermissionsByParentId'>> {
  // System permissions vary by edition, license and release, and selecting a column the org no longer has fails the
  // whole query, so the describe is always read fresh
  const describeResult = await describeSObject(org, 'PermissionSet', false, true);
  throwIfCanceled(isCanceled);
  // Every permission is read, including ones the connected user cannot change: the source org is only read, and a
  // permission left out here would look like one the org does not have
  const systemPermissionFields: SystemPermissionField[] = describeResult.data.fields
    .filter((field) => field.type === 'boolean' && field.name.startsWith('Permissions'))
    .map(({ name, label, updateable }) => ({ name, label: label.trim(), updateable }));
  const fieldNames = systemPermissionFields.map(({ name }) => name);

  const systemPermissionsByParentId: PermissionSnapshot['systemPermissionsByParentId'] = {};
  for (const soql of getQuerySystemPermissions(permissionSetIds, fieldNames)) {
    throwIfCanceled(isCanceled);
    const { queryResults } = await queryAll<Record<string, unknown> & { Id: string }>(org, soql);
    queryResults.records.forEach((record) => {
      systemPermissionsByParentId[record.Id] = fieldNames.reduce((permissions: Record<string, boolean>, fieldName) => {
        permissions[fieldName] = record[fieldName] === true;
        return permissions;
      }, {});
    });
  }
  throwIfCanceled(isCanceled);
  // A profile or permission set that did not come back would otherwise be compared as if it had no system permissions
  const missingCount = permissionSetIds.filter((id) => !systemPermissionsByParentId[id]).length;
  if (missingCount > 0) {
    throw new Error(
      `${org.label} did not return ${formatNumber(missingCount)} of the selected profiles and permission sets. ` +
        `Refresh the lists on the previous page and try again.`,
    );
  }
  return { systemPermissionFields, systemPermissionsByParentId };
}

/**
 * Reads the object, field, tab and system permissions of the given profiles and permission sets from one org.
 *
 * @param permissionSetIds Permission set ids - for a profile, the id of the permission set it owns
 */
export async function loadPermissionSnapshot(
  org: SalesforceOrgUi,
  permissionSetIds: string[],
  { sobjects, onProgress, isCanceled }: LoadPermissionSnapshotOptions,
): Promise<PermissionSnapshot> {
  const objectPermissions: ObjectPermissionSnapshotRow[] = [];
  const fieldPermissions: FieldPermissionSnapshotRow[] = [];
  const tabSettings: TabSettingSnapshotRow[] = [];
  const budgets = {
    objectPermissions: { remaining: ROW_BUDGETS.objectPermissions },
    fieldPermissions: { remaining: ROW_BUDGETS.fieldPermissions },
    tabSettings: { remaining: ROW_BUDGETS.tabSettings },
  };

  const failIfTruncated = (truncated: boolean, category: keyof typeof ROW_BUDGETS) => {
    if (truncated) {
      throw new Error(
        `${org.label} has more than ${formatNumber(ROW_BUDGETS[category])} ${ROW_BUDGET_LABELS[category]} for this selection. ` +
          `Select fewer profiles and permission sets, or limit the comparison to specific objects.`,
      );
    }
  };

  const parentIdChunks = splitArrayToMaxSize(permissionSetIds, PARENT_ID_CHUNK_SIZE);
  const sobjectChunks: (string[] | undefined)[] = sobjects.length ? splitArrayToMaxSize(sobjects, SOBJECT_CHUNK_SIZE) : [undefined];
  const sobjectScope = sobjects.length ? new Set(sobjects) : null;

  // One step for the system permissions, two per object chunk (object + field) and one per parent chunk (tabs)
  const totalSteps = 1 + parentIdChunks.length * (sobjectChunks.length * 2 + 1);
  let completedSteps = 0;
  const reportProgress = (label: string) => onProgress?.({ label, completedSteps, totalSteps });

  reportProgress('Reading system permissions');
  const [{ catalog, sobjectByTabName }, systemPermissions] = await Promise.all([
    getCatalog(org),
    getSystemPermissions(org, permissionSetIds, isCanceled),
  ]);
  completedSteps++;

  for (const parentIds of parentIdChunks) {
    for (const sobjectChunk of sobjectChunks) {
      throwIfCanceled(isCanceled);
      reportProgress('Reading object permissions');
      const objectResult = await queryWithRecordBudget<Record<string, unknown>>(
        org,
        buildObjectPermissionsByParentSoql(parentIds, sobjectChunk),
        false,
        budgets.objectPermissions,
        (records) => {
          throwIfCanceled(isCanceled);
          records.forEach((record) => {
            objectPermissions.push({
              id: record.Id as string,
              parentId: record.ParentId as string,
              sobject: record.SobjectType as string,
              access: {
                read: record.PermissionsRead === true,
                create: record.PermissionsCreate === true,
                edit: record.PermissionsEdit === true,
                delete: record.PermissionsDelete === true,
                viewAll: record.PermissionsViewAllRecords === true,
                modifyAll: record.PermissionsModifyAllRecords === true,
                viewAllFields: record.PermissionsViewAllFields === true,
              },
            });
          });
        },
      );
      failIfTruncated(objectResult.truncated, 'objectPermissions');
      completedSteps++;

      throwIfCanceled(isCanceled);
      reportProgress(`Reading field permissions (${formatNumber(fieldPermissions.length)} so far)`);
      const fieldResult = await queryWithRecordBudget<Record<string, unknown>>(
        org,
        buildFieldPermissionsByParentSoql(parentIds, sobjectChunk),
        false,
        budgets.fieldPermissions,
        (records) => {
          throwIfCanceled(isCanceled);
          records.forEach((record) => {
            fieldPermissions.push({
              id: record.Id as string,
              parentId: record.ParentId as string,
              sobject: record.SobjectType as string,
              field: record.Field as string,
              access: { read: record.PermissionsRead === true, edit: record.PermissionsEdit === true },
            });
          });
          reportProgress(`Reading field permissions (${formatNumber(fieldPermissions.length)} so far)`);
        },
      );
      failIfTruncated(fieldResult.truncated, 'fieldPermissions');
      completedSteps++;
    }

    throwIfCanceled(isCanceled);
    reportProgress('Reading tab visibility');
    const tabResult = await queryWithRecordBudget<Record<string, unknown>>(
      org,
      buildTabSettingsByParentSoql(parentIds),
      false,
      budgets.tabSettings,
      (records) => {
        throwIfCanceled(isCanceled);
        records.forEach((record) => {
          const name = record.Name as string;
          // Tab settings cannot be filtered by object in SOQL, so the object scope is applied here
          const sobject = sobjectByTabName.get(name) ?? getTabScopeObjectName(name);
          if (sobjectScope && (!sobject || !sobjectScope.has(sobject))) {
            return;
          }
          tabSettings.push({
            id: record.Id as string,
            parentId: record.ParentId as string,
            name,
            visibility: record.Visibility as TabVisibility,
          });
        });
      },
    );
    failIfTruncated(tabResult.truncated, 'tabSettings');
    completedSteps++;
  }

  return { objectPermissions, fieldPermissions, tabSettings, catalog, ...systemPermissions };
}
