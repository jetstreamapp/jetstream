import {
  buildFieldPermissionCountsByParentSoql,
  buildFieldPermissionsByParentSoql,
  buildObjectPermissionsByParentSoql,
  buildSetupEntityAccessByParentSoql,
  buildTabSettingsByParentSoql,
  getPermissionAllowList,
} from '@jetstream/feature/analysis-shared';
import { getQualifiedApiName, getQuerySystemPermissions } from '@jetstream/feature/manage-permissions';
import { logger } from '@jetstream/shared/client-logger';
import { describeSObject, queryAll, queryWithRecordBudget } from '@jetstream/shared/data';
import { formatNumber } from '@jetstream/shared/ui-utils';
import { createConcurrencyLimiter, splitArrayToMaxSize } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import sumBy from 'lodash/sumBy';
import {
  FieldAccess,
  FieldPermissionSnapshotRow,
  ObjectAccess,
  ObjectPermissionSnapshotRow,
  PermissionCatalog,
  PermissionDifferenceCategory,
  PermissionSnapshot,
  SETUP_ENTITY_TYPE_LABELS,
  SETUP_ENTITY_TYPES,
  SetupEntityAccessSnapshotRow,
  SetupEntityCatalogItem,
  SetupEntityType,
  SystemPermissionField,
  TabSettingSnapshotRow,
  TabVisibility,
} from './permission-comparison-types';
import { assertPermissionSetsUnchanged, ExpectedPermissionSet } from './permission-set-identity';

const PARENT_ID_CHUNK_SIZE = 200;
/** Keeps `SobjectType IN (...)` within SOQL length limits when many objects are selected */
const SOBJECT_CHUNK_SIZE = 80;
const TAB_NAME_CHUNK_SIZE = 200;
/** Per org. Both orgs are read at the same time, so twice as many requests can be open. */
const MAX_CONCURRENT_QUERIES = 5;
/**
 * Pages of one query are read in order, so a large read is only faster when it is split into several queries. Four
 * full pages of 2,000 keeps the partly filled last page of each query from adding many extra requests.
 */
const FIELD_PERMISSION_ROWS_PER_QUERY = 8_000;

/**
 * Row caps per org. The limit is browser memory, not Salesforce. Unlike Permission Analysis, a comparison cannot
 * work with a partial read - a row that was cut off would be reported as access the other org is missing - so
 * hitting a cap fails the comparison and asks for a narrower selection.
 */
const ROW_BUDGETS = {
  objectPermissions: 200_000,
  fieldPermissions: 500_000,
  tabSettings: 100_000,
  setupEntityAccess: 200_000,
} as const;

const ROW_BUDGET_LABELS: Record<keyof typeof ROW_BUDGETS, string> = {
  objectPermissions: 'object permissions',
  fieldPermissions: 'field permissions',
  tabSettings: 'tab settings',
  setupEntityAccess: 'class, page and custom permission access records',
};

export interface PermissionSnapshotProgress {
  /** What is being read right now */
  label: string;
  /**
   * Queries finished so far, out of `totalSteps`. Fractional while a query is being paged through, so the slowest one
   * (field permissions) does not look stuck.
   */
  completedSteps: number;
  totalSteps: number;
  /** Set once one query turns out to be large enough that narrowing the selection is worth suggesting */
  isLarge?: boolean;
}

export interface LoadPermissionSnapshotOptions {
  /** What to read. Categories left out come back empty. */
  categories: readonly PermissionDifferenceCategory[];
  /** Limits object, field and tab permissions to these objects. Empty compares every object. */
  sobjects: string[];
  /** Reuses what an earlier read of the same org found to exist, for a refresh right after permissions were changed */
  previousCatalog?: PermissionSnapshotCatalog;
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

/** Where a read is slow enough that narrowing the selection is worth suggesting */
const LARGE_QUERY_ROW_COUNT = 60_000;

const STANDARD_TAB_PREFIX = 'standard-';

export function getObjectAccessFromRecord(record: Record<string, unknown>): ObjectAccess {
  return {
    read: record.PermissionsRead === true,
    create: record.PermissionsCreate === true,
    edit: record.PermissionsEdit === true,
    delete: record.PermissionsDelete === true,
    viewAll: record.PermissionsViewAllRecords === true,
    modifyAll: record.PermissionsModifyAllRecords === true,
    viewAllFields: record.PermissionsViewAllFields === true,
  };
}

export function getFieldAccessFromRecord(record: Record<string, unknown>): FieldAccess {
  return { read: record.PermissionsRead === true, edit: record.PermissionsEdit === true };
}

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

export interface PermissionSnapshotCatalog {
  catalog: PermissionCatalog;
  sobjectByTabName: Map<string, string>;
}

async function getTabCatalog(
  org: SalesforceOrgUi,
): Promise<Pick<PermissionSnapshotCatalog, 'sobjectByTabName'> & Pick<PermissionCatalog, 'tabs'>> {
  try {
    const { queryResults } = await queryAll<{ Name: string; Label: string; SobjectName?: string | null }>(
      org,
      'SELECT Name, Label, SobjectName FROM TabDefinition',
    );
    const tabs = new Map<string, string>();
    const sobjectByTabName = new Map<string, string>();
    queryResults.records.forEach(({ Name, Label, SobjectName }) => {
      tabs.set(Name, Label || Name);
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

export interface SetupEntityRecord {
  Id: string;
  Name?: string;
  DeveloperName?: string;
  MasterLabel?: string;
  NamespacePrefix: string | null;
}

export const SETUP_ENTITY_QUERIES: Record<SetupEntityType, string> = {
  ApexClass: 'SELECT Id, Name, NamespacePrefix FROM ApexClass',
  ApexPage: 'SELECT Id, Name, NamespacePrefix FROM ApexPage',
  CustomPermission: 'SELECT Id, DeveloperName, MasterLabel, NamespacePrefix FROM CustomPermission',
};

/** Api name including the namespace, which is what identifies a class, page or custom permission across orgs */
export function getSetupEntityName({ Id, Name, DeveloperName, NamespacePrefix }: SetupEntityRecord): string {
  return getQualifiedApiName(Name || DeveloperName || Id, NamespacePrefix);
}

/** Ids differ between orgs, so access is only comparable once every id is translated to an api name */
async function getSetupEntityCatalog(
  org: SalesforceOrgUi,
  entityType: SetupEntityType,
): Promise<Map<string, SetupEntityCatalogItem> | null> {
  try {
    const { queryResults } = await queryAll<SetupEntityRecord>(org, SETUP_ENTITY_QUERIES[entityType]);
    return new Map(
      queryResults.records.map((record) => {
        const name = getSetupEntityName(record);
        return [name, { id: record.Id, name, label: record.MasterLabel || name }];
      }),
    );
  } catch (ex) {
    logger.warn(`[PERMISSION COMPARISON] Unable to query ${entityType}`, ex);
    return null;
  }
}

const EMPTY_SETUP_ENTITIES: PermissionCatalog['setupEntities'] = { ApexClass: null, ApexPage: null, CustomPermission: null };

/** A category that is not compared is `null` in the catalog, the same as one that could not be read */
async function getCatalog(org: SalesforceOrgUi, categories: ReadonlySet<PermissionDifferenceCategory>): Promise<PermissionSnapshotCatalog> {
  const [objects, fields, { tabs, sobjectByTabName }, setupEntityCatalogs] = await Promise.all([
    categories.has('object') ? getAllowList(org, 'ObjectPermissions', 'SobjectType') : null,
    categories.has('field') ? getAllowList(org, 'FieldPermissions', 'Field') : null,
    categories.has('tab') ? getTabCatalog(org) : { tabs: null, sobjectByTabName: new Map<string, string>() },
    categories.has('setup') ? Promise.all(SETUP_ENTITY_TYPES.map((entityType) => getSetupEntityCatalog(org, entityType))) : null,
  ]);
  const setupEntities = { ...EMPTY_SETUP_ENTITIES };
  setupEntityCatalogs?.forEach((entities, i) => (setupEntities[SETUP_ENTITY_TYPES[i]] = entities));
  return { catalog: { objects, fields, tabs, setupEntities }, sobjectByTabName };
}

function getCatalogWarnings(
  org: SalesforceOrgUi,
  { objects, fields, tabs, setupEntities }: PermissionCatalog,
  categories: ReadonlySet<PermissionDifferenceCategory>,
): string[] {
  const unread = [
    categories.has('object') && !objects ? 'objects' : null,
    categories.has('field') && !fields ? 'fields' : null,
    categories.has('tab') && !tabs ? 'tabs' : null,
  ].filter(Boolean);
  const warnings: string[] = [];
  if (unread.length) {
    warnings.push(
      `The list of ${unread.join(' and ')} in ${org.label} could not be read. Differences that depend on it are locked or may be rejected.`,
    );
  }
  const unreadSetupTypes = categories.has('setup') ? SETUP_ENTITY_TYPES.filter((entityType) => !setupEntities[entityType]) : [];
  if (unreadSetupTypes.length) {
    const labels = unreadSetupTypes.map((entityType) => SETUP_ENTITY_TYPE_LABELS[entityType]);
    warnings.push(`${labels.join(' and ')} access was not compared because the list could not be read from ${org.label}.`);
  }
  return warnings;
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
  return { systemPermissionFields, systemPermissionsByParentId };
}

/** Tabs to ask for when a comparison is limited to some objects, or undefined when every tab is wanted */
function getTabNamesInScope(sobjects: string[], sobjectByTabName: Map<string, string>): string[] | undefined {
  if (!sobjects.length) {
    return undefined;
  }
  const sobjectScope = new Set(sobjects);
  const tabNames = new Set(sobjects.flatMap((sobject) => [`${STANDARD_TAB_PREFIX}${sobject}`, sobject]));
  sobjectByTabName.forEach((sobject, tabName) => {
    if (sobjectScope.has(sobject)) {
      tabNames.add(tabName);
    }
  });
  return Array.from(tabNames);
}

/**
 * Groups parents so each group has about `rowsPerQuery` rows. Parents without a count are kept, so a parent is never
 * left out of the comparison because of what the count query returned.
 */
export function groupParentsByRowCount(parentIds: string[], rowCountByParentId: Map<string, number>, rowsPerQuery: number): string[][] {
  const groups: string[][] = [];
  let currentRowCount = 0;
  parentIds.forEach((parentId) => {
    const rowCount = rowCountByParentId.get(parentId) ?? 0;
    const currentGroup = groups.at(-1);
    if (!currentGroup || (currentRowCount > 0 && currentRowCount + rowCount > rowsPerQuery)) {
      groups.push([parentId]);
      currentRowCount = rowCount;
    } else {
      currentGroup.push(parentId);
      currentRowCount += rowCount;
    }
  });
  return groups;
}

export interface PermissionSnapshotResult {
  snapshot: PermissionSnapshot;
  /** Pass back as `previousCatalog` to skip reading it again */
  catalog: PermissionSnapshotCatalog;
}

/**
 * Reads the object, field, tab, setup entity and system permissions of the given profiles and permission sets from one
 * org. Fails rather than returning part of the data, and fails when any of them is no longer what it was matched on.
 */
export async function loadPermissionSnapshot(
  org: SalesforceOrgUi,
  permissionSets: ExpectedPermissionSet[],
  { categories: categoryList, sobjects, previousCatalog, onProgress, isCanceled }: LoadPermissionSnapshotOptions,
): Promise<PermissionSnapshotResult> {
  const categories = new Set(categoryList);
  const permissionSetIds = permissionSets.map(({ id }) => id);
  const objectPermissions: ObjectPermissionSnapshotRow[] = [];
  const fieldPermissions: FieldPermissionSnapshotRow[] = [];
  const tabSettings: TabSettingSnapshotRow[] = [];
  const setupEntityAccess: SetupEntityAccessSnapshotRow[] = [];
  const budgets = {
    objectPermissions: { remaining: ROW_BUDGETS.objectPermissions },
    fieldPermissions: { remaining: ROW_BUDGETS.fieldPermissions },
    tabSettings: { remaining: ROW_BUDGETS.tabSettings },
    setupEntityAccess: { remaining: ROW_BUDGETS.setupEntityAccess },
  };

  const parentIdChunks = splitArrayToMaxSize(permissionSetIds, PARENT_ID_CHUNK_SIZE);
  const sobjectChunks: (string[] | undefined)[] = sobjects.length ? splitArrayToMaxSize(sobjects, SOBJECT_CHUNK_SIZE) : [undefined];
  const sobjectScope = sobjects.length ? new Set(sobjects) : null;

  const queriesPerParentChunk =
    (categories.has('object') ? sobjectChunks.length : 0) +
    (categories.has('field') ? sobjectChunks.length : 0) +
    (categories.has('tab') ? 1 : 0) +
    (categories.has('setup') ? 1 : 0);
  // The first step covers the names, system permissions and what exists in the org
  const totalSteps = 1 + parentIdChunks.length * queriesPerParentChunk;
  let completedSteps = 0;
  let isLarge = false;
  const reportProgress = (label: string, stepFraction = 0) =>
    onProgress?.({ label, completedSteps: completedSteps + stepFraction, totalSteps, isLarge });

  const getTooManyRowsError = (category: keyof typeof ROW_BUDGETS) => {
    // Class, page and custom permission access has nothing to do with objects, so narrowing those would not help
    const objectAdvice =
      category === 'setupEntityAccess' ? '' : sobjects.length ? ' or fewer objects' : ', or limit the comparison to specific objects';
    return new Error(
      `${org.label} has more than ${formatNumber(ROW_BUDGETS[category])} ${ROW_BUDGET_LABELS[category]} for this selection. ` +
        `Select fewer profiles and permission sets${objectAdvice}.`,
    );
  };

  /**
   * Runs some queries at the same time as one progress step, failing before a query is paged through when it has more
   * rows than the budget allows. Records arrive in no particular order.
   */
  const readRows = async (
    category: keyof typeof ROW_BUDGETS,
    label: string,
    soqlQueries: string[],
    onRecord: (record: Record<string, unknown>) => void,
    expectedRows?: number,
  ) => {
    throwIfCanceled(isCanceled);
    reportProgress(label);
    const limitConcurrency = createConcurrencyLimiter(MAX_CONCURRENT_QUERIES);
    const readProgress = soqlQueries.map(() => ({ rowsRead: 0, totalRows: 0 }));
    let hasFailed = false;

    const reportRowsRead = () => {
      const rowsRead = sumBy(readProgress, 'rowsRead');
      // The counts can be slightly out of date by the time the rows are read
      const totalRows = Math.max(rowsRead, expectedRows ?? sumBy(readProgress, 'totalRows'));
      if (totalRows > 0) {
        const stepFraction = expectedRows
          ? rowsRead / totalRows
          : sumBy(readProgress, (query) => (query.totalRows ? query.rowsRead / query.totalRows : 0)) / soqlQueries.length;
        reportProgress(`${label} (${formatNumber(rowsRead)} of ${formatNumber(totalRows)})`, Math.min(1, stepFraction));
      }
    };

    const readQuery = async (soql: string, i: number) => {
      // One failure fails the comparison, so queries that are still waiting are not worth sending
      if (hasFailed) {
        return;
      }
      try {
        throwIfCanceled(isCanceled);
        const { truncated } = await queryWithRecordBudget<Record<string, unknown>>(
          org,
          soql,
          false,
          budgets[category],
          (records) => {
            throwIfCanceled(isCanceled);
            if (hasFailed) {
              throw new Error('Stopped because another query failed');
            }
            records.forEach(onRecord);
            readProgress[i].rowsRead += records.length;
            reportRowsRead();
          },
          (totalSize) => {
            readProgress[i].totalRows = totalSize;
            isLarge = isLarge || totalSize >= LARGE_QUERY_ROW_COUNT;
            if (totalSize > budgets[category].remaining) {
              throw getTooManyRowsError(category);
            }
          },
        );
        if (truncated) {
          throw getTooManyRowsError(category);
        }
      } catch (ex) {
        hasFailed = true;
        throw ex;
      }
    };

    // Rejects with the first failure, which is the one worth showing
    await Promise.all(soqlQueries.map((soql, i) => limitConcurrency(() => readQuery(soql, i))));
    completedSteps++;
  };

  /**
   * Field permissions are most of the rows in a comparison. Counting them first fails an oversized comparison before
   * anything is downloaded and allows the rows to be split evenly between queries that run at the same time.
   */
  const readFieldPermissions = async (parentIds: string[], sobjectChunk: string[] | undefined) => {
    const label = 'Reading field permissions';
    throwIfCanceled(isCanceled);
    reportProgress(label);

    let parentIdGroups = [parentIds];
    let expectedRows: number | undefined;
    try {
      const { queryResults } = await queryAll<{ ParentId: string; rowCount: number }>(
        org,
        buildFieldPermissionCountsByParentSoql(parentIds, sobjectChunk),
      );
      const rowCountByParentId = new Map(queryResults.records.map(({ ParentId, rowCount }) => [ParentId, rowCount]));
      parentIdGroups = groupParentsByRowCount(parentIds, rowCountByParentId, FIELD_PERMISSION_ROWS_PER_QUERY);
      expectedRows = sumBy(queryResults.records, 'rowCount');
    } catch (ex) {
      // Counting only makes the read faster, everything can still be read with one query
      logger.warn('[PERMISSION COMPARISON] Unable to count field permissions', ex);
    }
    if (expectedRows !== undefined) {
      isLarge = isLarge || expectedRows >= LARGE_QUERY_ROW_COUNT;
      if (expectedRows > budgets.fieldPermissions.remaining) {
        throw getTooManyRowsError('fieldPermissions');
      }
    }

    await readRows(
      'fieldPermissions',
      label,
      parentIdGroups.map((parentIdGroup) => buildFieldPermissionsByParentSoql(parentIdGroup, sobjectChunk)),
      (record) =>
        fieldPermissions.push({
          id: record.Id as string,
          parentId: record.ParentId as string,
          sobject: record.SobjectType as string,
          field: record.Field as string,
          access: getFieldAccessFromRecord(record),
        }),
      expectedRows,
    );
  };

  reportProgress('Reading profiles and permission sets');
  const [snapshotCatalog, systemPermissions] = await Promise.all([
    previousCatalog || getCatalog(org, categories),
    categories.has('system')
      ? getSystemPermissions(org, permissionSetIds, isCanceled)
      : { systemPermissionFields: [], systemPermissionsByParentId: {} },
    assertPermissionSetsUnchanged(org, permissionSets),
  ]);
  const { catalog, sobjectByTabName } = snapshotCatalog;
  completedSteps++;

  const setupEntityNameById = new Map<string, string>();
  SETUP_ENTITY_TYPES.forEach((entityType) =>
    catalog.setupEntities[entityType]?.forEach(({ id, name }) => setupEntityNameById.set(id, name)),
  );
  const setupEntityTypesToRead = SETUP_ENTITY_TYPES.filter((entityType) => !!catalog.setupEntities[entityType]);
  let unresolvedSetupEntityCount = 0;

  for (const parentIds of parentIdChunks) {
    for (const sobjectChunk of sobjectChunks) {
      if (categories.has('object')) {
        await readRows(
          'objectPermissions',
          'Reading object permissions',
          [buildObjectPermissionsByParentSoql(parentIds, sobjectChunk)],
          (record) =>
            objectPermissions.push({
              id: record.Id as string,
              parentId: record.ParentId as string,
              sobject: record.SobjectType as string,
              access: getObjectAccessFromRecord(record),
            }),
        );
      }
      if (categories.has('field')) {
        await readFieldPermissions(parentIds, sobjectChunk);
      }
    }

    if (categories.has('tab')) {
      const tabNames = getTabNamesInScope(sobjects, sobjectByTabName);
      const tabNameChunks: (string[] | undefined)[] = tabNames ? splitArrayToMaxSize(tabNames, TAB_NAME_CHUNK_SIZE) : [undefined];
      await readRows(
        'tabSettings',
        'Reading tab visibility',
        tabNameChunks.map((tabNameChunk) => buildTabSettingsByParentSoql(parentIds, tabNameChunk)),
        (record) => {
          const name = record.Name as string;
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
        },
      );
    }

    if (categories.has('setup')) {
      await readRows(
        'setupEntityAccess',
        'Reading class, page and custom permission access',
        setupEntityTypesToRead.length ? [buildSetupEntityAccessByParentSoql(parentIds, setupEntityTypesToRead)] : [],
        (record) => {
          const name = setupEntityNameById.get(record.SetupEntityId as string);
          if (!name) {
            unresolvedSetupEntityCount++;
            return;
          }
          setupEntityAccess.push({
            id: record.Id as string,
            parentId: record.ParentId as string,
            entityType: record.SetupEntityType as SetupEntityType,
            name,
          });
        },
      );
    }
  }

  const warnings = getCatalogWarnings(org, catalog, categories);
  if (unresolvedSetupEntityCount) {
    warnings.push(
      `${formatNumber(unresolvedSetupEntityCount)} class, page or custom permission access records in ${org.label} were left out because ` +
        `the connected user cannot see what they refer to.`,
    );
  }

  return {
    snapshot: {
      objectPermissions,
      fieldPermissions,
      tabSettings,
      setupEntityAccess,
      catalog,
      unresolvedSetupEntityCount,
      warnings,
      ...systemPermissions,
    },
    catalog: snapshotCatalog,
  };
}
