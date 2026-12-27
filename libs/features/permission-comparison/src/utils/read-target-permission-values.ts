import {
  buildFieldPermissionsByParentSoql,
  buildObjectPermissionsByParentSoql,
  buildSetupEntityAccessByParentSoql,
  buildTabSettingsByParentSoql,
} from '@jetstream/feature/analysis-shared';
import { getQuerySystemPermissions } from '@jetstream/feature/manage-permissions';
import { queryAll } from '@jetstream/shared/data';
import { splitArrayToMaxSize } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { EMPTY_FIELD_ACCESS, EMPTY_OBJECT_ACCESS } from './compute-permission-differences';
import {
  getFieldAccessFromRecord,
  getObjectAccessFromRecord,
  getSetupEntityName,
  SETUP_ENTITY_QUERIES,
  SetupEntityRecord,
} from './load-permission-snapshot';
import { PermissionDifference, SETUP_ENTITY_TYPES, TabVisibility } from './permission-comparison-types';

const PARENT_ID_CHUNK_SIZE = 200;
const ITEM_CHUNK_SIZE = 80;
/** With more fields than this, reading every field of their objects takes fewer queries than asking for them by name */
const MAX_FIELDS_BY_NAME = ITEM_CHUNK_SIZE * 2;

export interface TargetPermissionValue {
  recordId: string | null;
  /** The access the target has right now, in the same shape as `target` on the row */
  value: PermissionDifference['target'];
}

function getItemKey(parentId: string, item: string): string {
  return `${parentId}:${item}`;
}

function getUnique(values: string[]): string[] {
  return Array.from(new Set(values));
}

/**
 * Reads what the target org has right now for the given rows. Used before writing, to notice changes made since the
 * comparison, and after writing, to report what the target really ended up with instead of trusting each response.
 */
export async function readTargetPermissionValues(
  targetOrg: SalesforceOrgUi,
  rows: PermissionDifference[],
): Promise<Map<string, TargetPermissionValue>> {
  const output = new Map<string, TargetPermissionValue>();

  /** Reads the child records for some rows and matches them back up, a row without a record gets `emptyValue` */
  const readCategory = async <Row extends PermissionDifference>(
    categoryRows: Row[],
    {
      getItem,
      getQueryItems = (rowsToRead) => getUnique(rowsToRead.map(getItem)),
      buildSoql,
      getRecordItem,
      getValue,
      emptyValue,
    }: {
      getItem: (row: Row) => string;
      getQueryItems?: (rowsToRead: Row[]) => string[];
      buildSoql: (parentIds: string[], items: string[]) => string;
      getRecordItem: (record: Record<string, unknown>) => string;
      getValue: (record: Record<string, unknown>) => TargetPermissionValue['value'];
      emptyValue: TargetPermissionValue['value'];
    },
  ) => {
    if (!categoryRows.length) {
      return;
    }
    const valueByItemKey = new Map<string, TargetPermissionValue>();
    const wantedItemKeys = new Set(categoryRows.map((row) => getItemKey(row.targetParentId, getItem(row))));
    for (const parentIds of splitArrayToMaxSize(
      getUnique(categoryRows.map(({ targetParentId }) => targetParentId)),
      PARENT_ID_CHUNK_SIZE,
    )) {
      const parentIdSet = new Set(parentIds);
      const queryItems = getQueryItems(categoryRows.filter(({ targetParentId }) => parentIdSet.has(targetParentId)));
      for (const items of splitArrayToMaxSize(queryItems, ITEM_CHUNK_SIZE)) {
        const { queryResults } = await queryAll<Record<string, unknown>>(targetOrg, buildSoql(parentIds, items));
        queryResults.records.forEach((record) => {
          const itemKey = getItemKey(record.ParentId as string, getRecordItem(record));
          if (wantedItemKeys.has(itemKey)) {
            valueByItemKey.set(itemKey, { recordId: record.Id as string, value: getValue(record) });
          }
        });
      }
    }
    categoryRows.forEach((row) => {
      output.set(row.id, valueByItemKey.get(getItemKey(row.targetParentId, getItem(row))) || { recordId: null, value: emptyValue });
    });
  };

  await readCategory(
    rows.filter((row) => row.category === 'object'),
    {
      getItem: ({ itemName }) => itemName,
      buildSoql: buildObjectPermissionsByParentSoql,
      getRecordItem: (record) => record.SobjectType as string,
      getValue: getObjectAccessFromRecord,
      emptyValue: EMPTY_OBJECT_ACCESS,
    },
  );

  const fieldRows = rows.filter((row) => row.category === 'field');
  const readFieldsByName = new Set(fieldRows.map(({ itemName }) => itemName)).size <= MAX_FIELDS_BY_NAME;
  await readCategory(fieldRows, {
    getItem: ({ itemName }) => itemName,
    getQueryItems: (rowsToRead) => getUnique(rowsToRead.map(({ itemName, sobject }) => (readFieldsByName ? itemName : sobject))),
    buildSoql: (parentIds, items) =>
      readFieldsByName
        ? buildFieldPermissionsByParentSoql(parentIds, undefined, items)
        : buildFieldPermissionsByParentSoql(parentIds, items),
    getRecordItem: (record) => record.Field as string,
    getValue: getFieldAccessFromRecord,
    emptyValue: EMPTY_FIELD_ACCESS,
  });

  await readCategory(
    rows.filter((row) => row.category === 'tab'),
    {
      getItem: ({ itemName }) => itemName,
      buildSoql: buildTabSettingsByParentSoql,
      getRecordItem: (record) => record.Name as string,
      getValue: (record) => record.Visibility as TabVisibility,
      emptyValue: null,
    },
  );

  await readCategory(
    rows.filter((row) => row.category === 'setup'),
    {
      getItem: ({ targetSetupEntityId }) => targetSetupEntityId || '',
      buildSoql: (parentIds, items) => buildSetupEntityAccessByParentSoql(parentIds, SETUP_ENTITY_TYPES, items),
      getRecordItem: (record) => record.SetupEntityId as string,
      getValue: () => true,
      emptyValue: false,
    },
  );

  const systemRows = rows.filter((row) => row.category === 'system');
  const systemRecordById = new Map<string, Record<string, unknown>>();
  // The permission set a profile owns carries the profile's system permissions, so one query covers both
  const systemQueries = getQuerySystemPermissions(
    getUnique(systemRows.map(({ targetParentId }) => targetParentId)),
    getUnique(systemRows.map(({ itemName }) => itemName)),
  );
  for (const soql of systemQueries) {
    const { queryResults } = await queryAll<Record<string, unknown>>(targetOrg, soql);
    queryResults.records.forEach((record) => systemRecordById.set(record.Id as string, record));
  }
  systemRows.forEach((row) => {
    const record = systemRecordById.get(row.targetParentId);
    output.set(row.id, { recordId: row.targetProfileId || row.targetParentId, value: record ? record[row.itemName] === true : null });
  });

  return output;
}

/**
 * Ids of the rows whose class, page or custom permission was renamed or removed in the target since the comparison. Access
 * is written by id, so without this it would be granted to something other than what was reviewed.
 */
export async function findChangedSetupEntityRowIds(targetOrg: SalesforceOrgUi, rows: PermissionDifference[]): Promise<Set<string>> {
  const changedRowIds = new Set<string>();
  for (const setupEntityType of SETUP_ENTITY_TYPES) {
    const typeRows = rows.flatMap((row) =>
      row.category === 'setup' && row.entityType === setupEntityType && row.targetSetupEntityId ? [row] : [],
    );
    const currentNameById = new Map<string, string>();
    const entityIds = getUnique(typeRows.flatMap(({ targetSetupEntityId }) => (targetSetupEntityId ? [targetSetupEntityId] : [])));
    for (const ids of splitArrayToMaxSize(entityIds, PARENT_ID_CHUNK_SIZE)) {
      if (!ids.length) {
        continue;
      }
      const { queryResults } = await queryAll<SetupEntityRecord>(
        targetOrg,
        `${SETUP_ENTITY_QUERIES[setupEntityType]} WHERE Id IN ('${ids.join(`','`)}')`,
      );
      queryResults.records.forEach((record) => currentNameById.set(record.Id, getSetupEntityName(record)));
    }
    typeRows.forEach(({ id, itemName, targetSetupEntityId }) => {
      if (currentNameById.get(targetSetupEntityId || '') !== itemName) {
        changedRowIds.add(id);
      }
    });
  }
  return changedRowIds;
}
