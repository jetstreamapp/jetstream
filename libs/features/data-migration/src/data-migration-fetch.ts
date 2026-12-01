import { logger } from '@jetstream/shared/client-logger';
import { describeGlobal, describeSObject, queryAll } from '@jetstream/shared/data';
import type { DescribeSObjectResult, SalesforceOrgUi } from '@jetstream/types';
import { getMatchRequests } from './data-migration-datasets';
import {
  MIGRATION_MAX_ROOT_RECORDS,
  MIGRATION_MAX_TOTAL_RECORDS,
  ROOT_NODE_ID,
  type MigrationData,
  type MigrationMatches,
  type MigrationObjectData,
  type MigrationObjectKind,
  type MigrationReferenceGroup,
  type MigrationSelectionNode,
  type MigrationSettings,
  type MigrationUserRecord,
} from './data-migration-types';
import {
  assertValidMigrationTarget,
  buildFilteredQueries,
  buildRootIdQuery,
  formatSoqlMatchValue,
  getFieldMapping,
  getMatchFieldOptions,
  getNameField,
  getSourceQueryFields,
  matchUsers,
  normalizeMatchValue,
  quoteSoqlValue,
  USER_KEY_PREFIX,
} from './data-migration-utils';

const KIND_PRIORITY: Record<MigrationObjectKind, number> = { root: 0, parent: 1, child: 2 };

type SourceRecord = Record<string, any>;

interface DescribePair {
  sourceDescribe: DescribeSObjectResult;
  targetDescribe: DescribeSObjectResult;
}

function throwTotalLimitExceeded(totalRecords: number): never {
  throw new Error(
    `This selection includes at least ${totalRecords.toLocaleString()} records, but a migration is limited to ${MIGRATION_MAX_TOTAL_RECORDS.toLocaleString()}. Select fewer records or remove related objects.`,
  );
}

/**
 * Runs the queries one after the other and merges the rows by Id, since a wide object is read as several queries
 * that each return a different slice of the fields.
 */
async function fetchAndMergeById(org: SalesforceOrgUi, queries: string[], recordsAlreadyFetched = 0): Promise<SourceRecord[]> {
  const recordsById = new Map<string, SourceRecord>();
  for (const soql of queries) {
    const { queryResults } = await queryAll<SourceRecord>(org, soql);
    queryResults.records.forEach((record) => {
      recordsById.set(record.Id, { ...recordsById.get(record.Id), ...record });
    });
    // Stop early rather than hold an oversized result set in the browser
    if (recordsAlreadyFetched + recordsById.size > MIGRATION_MAX_TOTAL_RECORDS) {
      throwTotalLimitExceeded(recordsAlreadyFetched + recordsById.size);
    }
  }
  return Array.from(recordsById.values());
}

async function describeBoth(sourceOrg: SalesforceOrgUi, targetOrg: SalesforceOrgUi, sobject: string): Promise<DescribePair> {
  const sourcePromise = describeSObject(sourceOrg, sobject);
  let targetDescribe: DescribeSObjectResult;
  try {
    targetDescribe = (await describeSObject(targetOrg, sobject)).data;
  } catch (ex) {
    logger.warn('[DATA MIGRATION] Target describe failed', sobject, ex);
    throw new Error(`${sobject} does not exist in the target org, or you do not have access to it there.`);
  }
  return { sourceDescribe: (await sourcePromise).data, targetDescribe };
}

export interface RootRecordsInput {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  sobject: string;
  where?: string;
  limit: number;
}

export interface RootRecordsResult extends DescribePair {
  sobject: string;
  records: SourceRecord[];
}

/** Reads the records the user can pick from. Nothing is written - both orgs are only described and queried. */
export async function fetchRootRecords({ sourceOrg, targetOrg, sobject, where, limit }: RootRecordsInput): Promise<RootRecordsResult> {
  assertValidMigrationTarget(sourceOrg, targetOrg);
  const describes = await describeBoth(sourceOrg, targetOrg, sobject);
  const cappedLimit = Math.max(1, Math.min(limit, MIGRATION_MAX_ROOT_RECORDS));
  const { queryResults } = await queryAll<SourceRecord>(sourceOrg, buildRootIdQuery(sobject, { where, limit: cappedLimit }));
  const recordIds = queryResults.records.slice(0, MIGRATION_MAX_ROOT_RECORDS).map(({ Id }) => Id as string);
  const records = recordIds.length
    ? await fetchAndMergeById(
        sourceOrg,
        buildFilteredQueries(
          sobject,
          getSourceQueryFields(describes.sourceDescribe, describes.targetDescribe),
          'Id',
          recordIds.map(quoteSoqlValue),
        ),
      )
    : [];
  // The Id query decides the order (the filter may include an ORDER BY), so the merged rows are put back in it
  const recordsById = new Map(records.map((record) => [record.Id as string, record]));
  return { sobject, ...describes, records: recordIds.map((recordId) => recordsById.get(recordId)).filter((record) => !!record) };
}

export interface MigrationDataInput {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  root: RootRecordsResult;
  /** The root records the user picked */
  selectedRootIds: Set<string>;
  /** Related objects to bring along, in the order they were added */
  relatedNodes: MigrationSelectionNode[];
  onProgress?: (message: string) => void;
}

/**
 * Reads everything the migration needs from both orgs: the related records, the users to remap, and the records
 * that are looked up to but not migrated. Nothing is written to either org.
 */
export async function fetchMigrationData(input: MigrationDataInput): Promise<MigrationData> {
  const { sourceOrg, targetOrg, root, selectedRootIds, relatedNodes, onProgress } = input;
  assertValidMigrationTarget(sourceOrg, targetOrg);

  const describesBySobject = new Map<string, DescribePair>([[root.sobject, root]]);
  const getDescribes = async (sobject: string) => {
    const describes = describesBySobject.get(sobject) ?? (await describeBoth(sourceOrg, targetOrg, sobject));
    describesBySobject.set(sobject, describes);
    return describes;
  };

  const recordsByNodeId = new Map<string, SourceRecord[]>([[ROOT_NODE_ID, root.records.filter(({ Id }) => selectedRootIds.has(Id))]]);
  const objectsBySobject = new Map<string, MigrationObjectData>();
  const seenSourceIds = new Set<string>();

  /** The same record can be reached several ways (two lookups to one object, a self lookup), but is only migrated once */
  const addRecords = (sobject: string, kind: MigrationObjectKind, describes: DescribePair, records: SourceRecord[]) => {
    const object = objectsBySobject.get(sobject) ?? { sobject, kind, ...describes, records: [] };
    if (KIND_PRIORITY[kind] < KIND_PRIORITY[object.kind]) {
      object.kind = kind;
    }
    records.forEach((record) => {
      if (!seenSourceIds.has(record.Id)) {
        seenSourceIds.add(record.Id);
        object.records.push(record);
      }
    });
    objectsBySobject.set(sobject, object);
  };

  addRecords(root.sobject, 'root', root, recordsByNodeId.get(ROOT_NODE_ID) ?? []);

  for (const node of relatedNodes) {
    const baseRecords = recordsByNodeId.get(node.relativeToNodeId) ?? [];
    const { viaField } = node;
    onProgress?.(`Reading related ${node.sobject} records`);
    const describes = await getDescribes(node.sobject);
    const filter =
      node.kind === 'parent'
        ? { field: 'Id', values: baseRecords.map((record) => record[viaField]).filter(Boolean) }
        : { field: viaField, values: baseRecords.map(({ Id }) => Id) };
    const queries = buildFilteredQueries(
      node.sobject,
      getSourceQueryFields(describes.sourceDescribe, describes.targetDescribe),
      filter.field,
      filter.values.map(quoteSoqlValue),
    );
    const records = filter.values.length ? await fetchAndMergeById(sourceOrg, queries, seenSourceIds.size) : [];
    recordsByNodeId.set(node.id, records);
    addRecords(node.sobject, node.kind, describes, records);
    if (seenSourceIds.size > MIGRATION_MAX_TOTAL_RECORDS) {
      throwTotalLimitExceeded(seenSourceIds.size);
    }
  }

  const objects = Array.from(objectsBySobject.values());

  onProgress?.('Matching users');
  if (!targetOrg.userId) {
    throw new Error('The target org is missing the running user Id. Reconnect the org and try again.');
  }
  const { userIds, referencesBySobject } = await collectOutsideReferences(sourceOrg, objects, seenSourceIds);
  const sourceUsers = userIds.size
    ? await fetchAndMergeById(sourceOrg, buildFilteredQueries('User', ['Username', 'Email'], 'Id', Array.from(userIds).map(quoteSoqlValue)))
    : [];
  const targetUsers = userIds.size
    ? (await queryAll<MigrationUserRecord>(targetOrg, 'SELECT Id, Username, Email FROM User WHERE IsActive = true')).queryResults.records
    : [];

  const referenceGroups: MigrationReferenceGroup[] = [];
  for (const [sobject, { recordIds, usedBy }] of referencesBySobject) {
    onProgress?.(`Reading referenced ${sobject} records`);
    referenceGroups.push(await fetchReferenceGroup(sourceOrg, targetOrg, sobject, recordIds, usedBy));
  }

  return {
    objects,
    referenceGroups: referenceGroups.sort((groupA, groupB) => groupA.label.localeCompare(groupB.label)),
    userMaps: { matches: matchUsers(sourceUsers as MigrationUserRecord[], targetUsers), fallbackUserId: targetOrg.userId },
    totalRecords: seenSourceIds.size,
  };
}

interface OutsideReference {
  recordIds: Set<string>;
  usedBy: Map<string, { sobject: string; fieldName: string; recordCount: number }>;
}

/**
 * Walks every lookup value and sorts the ones that point outside the migration into users (remapped by username)
 * and everything else (matched to a target record by a field the user picks).
 */
async function collectOutsideReferences(sourceOrg: SalesforceOrgUi, objects: MigrationObjectData[], migratedIds: Set<string>) {
  const userIds = new Set<string>();
  const referencesBySobject = new Map<string, OutsideReference>();
  let sobjectByKeyPrefix: Map<string, string> | null = null;

  for (const { sobject, sourceDescribe, targetDescribe, records } of objects) {
    const lookupFields = getFieldMapping(sourceDescribe, targetDescribe).copy.filter(({ role }) => role === 'lookup' || role === 'user');
    for (const { field } of lookupFields) {
      for (const record of records) {
        const value = record[field.name] as string | null;
        if (!value || migratedIds.has(value)) {
          continue;
        }
        if (value.startsWith(USER_KEY_PREFIX)) {
          userIds.add(value);
          continue;
        }
        let referencedSobject: string | undefined = field.referenceTo?.length === 1 ? field.referenceTo[0] : undefined;
        if (!referencedSobject) {
          // A polymorphic lookup (e.g. Task.WhatId) only says which object it points at through the Id prefix
          sobjectByKeyPrefix =
            sobjectByKeyPrefix ??
            new Map(
              (await describeGlobal(sourceOrg)).data.sobjects
                .filter(({ keyPrefix }) => !!keyPrefix)
                .map(({ keyPrefix, name }) => [keyPrefix as string, name]),
            );
          referencedSobject = sobjectByKeyPrefix.get(value.substring(0, 3));
        }
        if (!referencedSobject) {
          continue;
        }
        const reference = referencesBySobject.get(referencedSobject) ?? { recordIds: new Set(), usedBy: new Map() };
        reference.recordIds.add(value);
        const usedByKey = `${sobject}.${field.name}`;
        const usedBy = reference.usedBy.get(usedByKey) ?? { sobject, fieldName: field.name, recordCount: 0 };
        usedBy.recordCount += 1;
        reference.usedBy.set(usedByKey, usedBy);
        referencesBySobject.set(referencedSobject, reference);
      }
    }
  }
  return { userIds, referencesBySobject };
}

async function fetchReferenceGroup(
  sourceOrg: SalesforceOrgUi,
  targetOrg: SalesforceOrgUi,
  sobject: string,
  recordIds: Set<string>,
  usedBy: OutsideReference['usedBy'],
): Promise<MigrationReferenceGroup> {
  const sourceDescribe = (await describeSObject(sourceOrg, sobject)).data;
  const nameField = getNameField(sourceDescribe);
  let targetDescribe: DescribeSObjectResult | null = null;
  try {
    targetDescribe = (await describeSObject(targetOrg, sobject)).data;
  } catch (ex) {
    logger.warn('[DATA MIGRATION] Referenced object is not available in the target', sobject, ex);
  }
  const matchFieldOptions = targetDescribe ? getMatchFieldOptions(sourceDescribe, targetDescribe) : [];
  const fieldNames = [...(nameField ? [nameField] : []), ...matchFieldOptions.map(({ name }) => name)];
  return {
    sobject,
    label: sourceDescribe.label,
    existsInTarget: !!targetDescribe,
    nameField,
    matchFieldOptions,
    records: await fetchAndMergeById(sourceOrg, buildFilteredQueries(sobject, fieldNames, 'Id', Array.from(recordIds).map(quoteSoqlValue))),
    usedBy: Array.from(usedBy.values()),
  };
}

/**
 * Looks in the TARGET org for records with the same match value as each source record. This only reads: it is what
 * tells the review whether a record will be created, updated, or needs a decision.
 */
export async function fetchMatches(
  { sourceOrg, targetOrg }: { sourceOrg: SalesforceOrgUi; targetOrg: SalesforceOrgUi },
  data: MigrationData,
  settings: MigrationSettings,
  onProgress?: (message: string) => void,
): Promise<MigrationMatches> {
  assertValidMigrationTarget(sourceOrg, targetOrg);
  const targetIdsBySourceId: Record<string, string[]> = {};

  for (const { sobject, field, sourceRecords } of getMatchRequests(data, settings)) {
    onProgress?.(`Looking for existing ${sobject} records in the target`);
    const formattedValues = sourceRecords
      .map((record) => formatSoqlMatchValue(field, record[field.name]))
      .filter((value): value is string => value !== null);
    if (!formattedValues.length) {
      continue;
    }
    const targetIdsByValue = new Map<string, string[]>();
    for (const soql of buildFilteredQueries(sobject, [field.name], field.name, formattedValues)) {
      const { queryResults } = await queryAll<SourceRecord>(targetOrg, soql);
      queryResults.records.forEach((record) => {
        const matchValue = normalizeMatchValue(record[field.name]);
        if (matchValue !== null) {
          targetIdsByValue.set(matchValue, [...(targetIdsByValue.get(matchValue) ?? []), record.Id]);
        }
      });
    }
    sourceRecords.forEach((record) => {
      const matchValue = normalizeMatchValue(record[field.name]);
      const targetIds = matchValue !== null ? targetIdsByValue.get(matchValue) : undefined;
      if (targetIds?.length) {
        targetIdsBySourceId[record.Id] = targetIds;
      }
    });
  }
  return { targetIdsBySourceId };
}
