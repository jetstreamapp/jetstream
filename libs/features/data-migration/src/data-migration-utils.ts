import type { DescribeSObjectResult, Field, SalesforceOrgUi } from '@jetstream/types';
import type {
  MigrationFieldMapping,
  MigrationFieldPlan,
  MigrationFieldRole,
  MigrationSelectionNode,
  MigrationUserRecord,
} from './data-migration-types';

const SOQL_VALUE_CHUNK_SIZE = 200;
/**
 * Salesforce rejects a query once the request URL passes roughly 16k characters, so queries stay well below it.
 * The limit applies to the URL-encoded query, where one non-Latin character takes up to nine.
 */
const SOQL_MAX_SECTION_LENGTH = 5000;
const UNCOPYABLE_FIELD_TYPES = new Set(['address', 'location', 'base64', 'anyType', 'complexvalue']);
const TEXT_MATCH_FIELD_TYPES = new Set(['string', 'email', 'url', 'phone', 'picklist']);
const NUMERIC_MATCH_FIELD_TYPES = new Set(['int', 'double', 'long']);
export const USER_KEY_PREFIX = '005';
/** Objects that hold system bookkeeping rather than business data are not useful to copy */
const IGNORED_CHILD_SUFFIXES = ['History', 'Share', 'Feed', 'ChangeEvent', 'Tag', 'ShareChange'];
const IGNORED_PARENT_OBJECTS = new Set(['User', 'Group', 'RecordType', 'Profile', 'UserRole']);

/**
 * The only hard rule: a migration can never write back into the org it reads from. Production targets are allowed,
 * and get extra confirmation in the UI.
 */
export function getTargetOrgBlockReason(sourceOrg: SalesforceOrgUi | null | undefined, targetOrg: SalesforceOrgUi | null | undefined) {
  if (!sourceOrg || !targetOrg) {
    return null;
  }
  if (sourceOrg.uniqueId === targetOrg.uniqueId) {
    return 'The target org must be different from the source org.';
  }
  return null;
}

/** Throws unless the pair is a valid migration: unlike the block reason, a missing org is also an error */
export function assertValidMigrationTarget(sourceOrg: SalesforceOrgUi | null | undefined, targetOrg: SalesforceOrgUi | null | undefined) {
  if (!sourceOrg || !targetOrg) {
    throw new Error('A source and target org are required for a migration.');
  }
  const blockReason = getTargetOrgBlockReason(sourceOrg, targetOrg);
  if (blockReason) {
    throw new Error(blockReason);
  }
}

export function getOrgLabel(org: SalesforceOrgUi) {
  return org.label || org.username;
}

/** Splits values so that no chunk has too many items or makes the URL-encoded query too long */
export function chunkValues<T>(values: T[], maxCount = SOQL_VALUE_CHUNK_SIZE, maxLength = SOQL_MAX_SECTION_LENGTH): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentLength = 0;
  values.forEach((value) => {
    const valueLength = encodeURIComponent(String(value)).length + 2;
    if (current.length && (current.length >= maxCount || currentLength + valueLength > maxLength)) {
      chunks.push(current);
      current = [];
      currentLength = 0;
    }
    current.push(value);
    currentLength += valueLength;
  });
  if (current.length) {
    chunks.push(current);
  }
  return chunks;
}

export function quoteSoqlValue(value: string) {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Numbers are compared unquoted in SOQL, and anything that is not a valid number is dropped rather than sent */
export function formatSoqlMatchValue(field: Pick<Field, 'type'>, value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (NUMERIC_MATCH_FIELD_TYPES.has(field.type)) {
    return Number.isFinite(Number(value)) ? String(Number(value)) : null;
  }
  return quoteSoqlValue(String(value));
}

/** SOQL compares text without regard to case, so match values are compared the same way here */
export function normalizeMatchValue(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  return String(value).trim().toLowerCase();
}

/**
 * Builds `SELECT ... FROM sobject WHERE filterField IN (...)` queries. Wide objects are split over several field
 * lists (each one includes the Id, so the caller can merge the results) and long value lists over several queries.
 */
export function buildFilteredQueries(sobject: string, fieldNames: string[], filterField: string, formattedValues: string[]): string[] {
  const otherFields = Array.from(new Set(fieldNames.filter((fieldName) => fieldName !== 'Id')));
  const fieldChunks = otherFields.length ? chunkValues(otherFields, Number.MAX_SAFE_INTEGER) : [[]];
  const valueChunks = chunkValues(Array.from(new Set(formattedValues)));
  return fieldChunks.flatMap((fieldChunk) =>
    valueChunks.map(
      (valueChunk) => `SELECT ${['Id', ...fieldChunk].join(', ')} FROM ${sobject} WHERE ${filterField} IN (${valueChunk.join(', ')})`,
    ),
  );
}

/** The query that decides which root records are offered to the user. Only Ids, the fields are fetched afterwards. */
export function buildRootIdQuery(sobject: string, { where, limit }: { where?: string; limit: number }) {
  const clauses = [`SELECT Id FROM ${sobject}`];
  if (where?.trim()) {
    clauses.push(`WHERE ${where.trim().replace(/^where\s+/i, '')}`);
  }
  // A filter that ends with its own LIMIT is left alone
  if (!/\blimit\s+\d+\s*$/i.test(where ?? '')) {
    clauses.push(`LIMIT ${limit}`);
  }
  return clauses.join(' ');
}

function getFieldRole(field: Field): MigrationFieldRole {
  if (field.name === 'RecordTypeId') {
    return 'recordType';
  }
  if (field.type === 'reference' && field.referenceTo?.includes('User')) {
    return 'user';
  }
  if (field.type === 'reference') {
    return 'lookup';
  }
  return 'value';
}

/**
 * Decides which source fields can be copied to the target, and how each one is treated.
 * A field can only be copied when the target has a field with the same name and type that can be set on create.
 */
export function getFieldMapping(sourceDescribe: DescribeSObjectResult, targetDescribe: DescribeSObjectResult): MigrationFieldMapping {
  const targetFields = new Map(targetDescribe.fields.map((field) => [field.name.toLowerCase(), field]));
  const copy: MigrationFieldPlan[] = [];
  const skipped: MigrationFieldMapping['skipped'] = [];

  sourceDescribe.fields.forEach((field) => {
    // Ids are remapped rather than copied, and read-only fields (formulas, audit fields) never reach the target
    if (field.name === 'Id' || !field.createable) {
      return;
    }
    const skip = (reason: string) => skipped.push({ fieldName: field.name, label: field.label, reason });
    // Only the compound field itself is skipped. Its parts (BillingStreet, LastName) are ordinary writable fields.
    if (UNCOPYABLE_FIELD_TYPES.has(field.type)) {
      skip('Compound and binary fields are not copied');
      return;
    }
    const targetField = targetFields.get(field.name.toLowerCase());
    if (!targetField) {
      skip('Field does not exist in the target org');
      return;
    }
    if (!targetField.createable) {
      skip('Field is read-only in the target org');
      return;
    }
    if (targetField.type !== field.type) {
      skip(`Field type differs (${field.type} in source, ${targetField.type} in target)`);
      return;
    }
    copy.push({ field, role: getFieldRole(field), updateable: targetField.updateable });
  });

  return { copy, skipped };
}

/** Lookups to a single business object, which is what makes the object they point at available as a parent */
function getParentLookupFields(describe: DescribeSObjectResult): Field[] {
  return describe.fields.filter(
    ({ type, createable, referenceTo }) =>
      type === 'reference' && createable && referenceTo?.length === 1 && !IGNORED_PARENT_OBJECTS.has(referenceTo[0]),
  );
}

export function getNameField(describe: DescribeSObjectResult): string | null {
  return describe.fields.find(({ nameField }) => nameField)?.name ?? null;
}

/**
 * Fields that can identify the same record in both orgs: external Ids first, then the name, then anything else
 * Salesforce treats as an identifier (e.g. a Contact email).
 */
export function getMatchFieldOptions(sourceDescribe: DescribeSObjectResult, targetDescribe: DescribeSObjectResult): Field[] {
  const targetFieldNames = new Set(targetDescribe.fields.filter(({ filterable }) => filterable).map(({ name }) => name.toLowerCase()));
  const getRank = ({ externalId, nameField }: Field) => (externalId ? 0 : nameField ? 1 : 2);
  return sourceDescribe.fields
    .filter(
      (field) =>
        field.name !== 'Id' &&
        field.filterable &&
        targetFieldNames.has(field.name.toLowerCase()) &&
        (field.externalId || field.nameField || field.idLookup || field.unique) &&
        (TEXT_MATCH_FIELD_TYPES.has(field.type) || NUMERIC_MATCH_FIELD_TYPES.has(field.type)),
    )
    .sort((fieldA, fieldB) => getRank(fieldA) - getRank(fieldB) || fieldA.label.localeCompare(fieldB.label));
}

/**
 * Everything read from the source for one object: the copyable fields, plus whatever identifies and names a record.
 * Lookups to possible parent objects are read even when they cannot be copied to the target, because a parent the
 * user brings along is found by following them.
 */
export function getSourceQueryFields(sourceDescribe: DescribeSObjectResult, targetDescribe: DescribeSObjectResult): string[] {
  const nameField = getNameField(sourceDescribe);
  return Array.from(
    new Set([
      'Id',
      ...(nameField ? [nameField] : []),
      ...getParentLookupFields(sourceDescribe).map(({ name }) => name),
      ...getFieldMapping(sourceDescribe, targetDescribe).copy.map(({ field }) => field.name),
      ...getMatchFieldOptions(sourceDescribe, targetDescribe).map(({ name }) => name),
    ]),
  );
}

export function getRecordName(record: Record<string, any>, nameField: string | null): string {
  return (nameField && record[nameField] ? String(record[nameField]) : '') || record.Id;
}

/** Usernames in a sandbox are the production username plus `.sandboxname`, so one can be a prefix of the other */
function isSameUsername(sourceUsername: string, targetUsername: string) {
  const source = sourceUsername.toLowerCase();
  const target = targetUsername.toLowerCase();
  return source === target || target.startsWith(`${source}.`) || source.startsWith(`${target}.`);
}

/**
 * Finds the target user for each source user. Matches on username first (accounting for the sandbox suffix),
 * then on email, ignoring the `.invalid` addresses Salesforce writes into sandboxes.
 */
export function matchUsers(sourceUsers: MigrationUserRecord[], targetUsers: MigrationUserRecord[]): Record<string, string> {
  const matches: Record<string, string> = {};
  sourceUsers.forEach((sourceUser) => {
    const usernameMatch = sourceUser.Username
      ? targetUsers.find((targetUser) => targetUser.Username && isSameUsername(sourceUser.Username as string, targetUser.Username))
      : undefined;
    // Sandboxes often have several users sharing one email, so an email is only trusted when it identifies exactly one user
    const emailMatches =
      !usernameMatch && sourceUser.Email && !sourceUser.Email.endsWith('.invalid')
        ? targetUsers.filter((targetUser) => targetUser.Email?.toLowerCase() === sourceUser.Email?.toLowerCase())
        : [];
    const match = usernameMatch ?? (emailMatches.length === 1 ? emailMatches[0] : undefined);
    if (match) {
      matches[sourceUser.Id] = match.Id;
    }
  });
  return matches;
}

/** Maps source record type Ids to target record type Ids using the developer name, which is stable across orgs */
export function mapRecordTypes(sourceDescribe: DescribeSObjectResult, targetDescribe: DescribeSObjectResult): Record<string, string> {
  const targetByDeveloperName = new Map(
    (targetDescribe.recordTypeInfos || [])
      .filter(({ developerName, available }) => developerName && available)
      .map(({ developerName, recordTypeId }) => [developerName as string, recordTypeId]),
  );
  const output: Record<string, string> = {};
  (sourceDescribe.recordTypeInfos || []).forEach(({ developerName, recordTypeId }) => {
    const targetId = developerName ? targetByDeveloperName.get(developerName) : undefined;
    if (targetId) {
      output[recordTypeId] = targetId;
    }
  });
  return output;
}

export interface RelatedObjectOption {
  node: MigrationSelectionNode;
  label: string;
}

export function getRelatedNodeId(relativeToNodeId: string, kind: MigrationSelectionNode['kind'], sobject: string, viaField: string) {
  return `${relativeToNodeId}>${kind}:${sobject}.${viaField}`;
}

/** The parents (lookups from this object) and children (objects that look up to it) that can be brought along */
export function getRelatedObjectOptions(describe: DescribeSObjectResult, relativeToNodeId: string) {
  const parents: RelatedObjectOption[] = getParentLookupFields(describe).map(({ name, label, referenceTo }) => {
    const sobject = referenceTo?.[0] as string;
    return {
      label: `${label} (${sobject})`,
      node: {
        id: getRelatedNodeId(relativeToNodeId, 'parent', sobject, name),
        sobject,
        kind: 'parent' as const,
        viaField: name,
        relativeToNodeId,
      },
    };
  });
  const children: RelatedObjectOption[] = describe.childRelationships
    .filter(
      ({ childSObject, deprecatedAndHidden, relationshipName }) =>
        relationshipName && !deprecatedAndHidden && !IGNORED_CHILD_SUFFIXES.some((suffix) => childSObject.endsWith(suffix)),
    )
    .map(({ childSObject, field }) => ({
      label: `${childSObject} (via ${field})`,
      node: {
        id: getRelatedNodeId(relativeToNodeId, 'child', childSObject, field),
        sobject: childSObject,
        kind: 'child' as const,
        viaField: field,
        relativeToNodeId,
      },
    }))
    .sort((optionA, optionB) => optionA.label.localeCompare(optionB.label));
  return { parents, children };
}

/** Removing an object also removes everything that was reached through it */
export function removeSelectionNode(nodes: MigrationSelectionNode[], nodeId: string): MigrationSelectionNode[] {
  const removedIds = new Set([nodeId]);
  // Nodes are stored in the order they were added, so a node always comes after the node it hangs off
  return nodes.filter((node) => {
    if (removedIds.has(node.id) || removedIds.has(node.relativeToNodeId)) {
      removedIds.add(node.id);
      return false;
    }
    return true;
  });
}
