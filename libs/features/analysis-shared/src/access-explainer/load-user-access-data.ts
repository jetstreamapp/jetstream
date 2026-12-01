import { describeSObject, query, queryAll } from '@jetstream/shared/data';
import { escapeSoqlString } from '@jetstream/shared/ui-utils';
import { splitArrayToMaxSize } from '@jetstream/shared/utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import {
  buildFieldPermissionsByParentSoql,
  buildObjectPermissionsByParentSoql,
  buildPermissionSetGroupComponentsByGroupSoql,
} from '../permission-export/soql-templates';
import type {
  AccessExplanation,
  AccessGroup,
  AccessQuestion,
  AccessSource,
  AccessTargetOption,
  AccessUser,
  SetupEntityQuestionType,
  UserAccessSnapshot,
} from './access-explainer.types';
import { AccessPermissionRows, explainUserAccess, getAccessOutcomes, getQuestionCaveats } from './explain-user-access';
import { getAllSourceIds } from './resolve-user-access';

// SOQL records with relationship fields (PermissionSet.Profile.Name), read by column name
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

function isMutingPermissionSetId(id: string): boolean {
  return id.startsWith(MUTING_PERMISSION_SET_ID_PREFIX);
}

const ID_CHUNK_SIZE = 200;
const USER_SEARCH_LIMIT = 50;
const SYSTEM_PERMISSION_FIELD_PREFIX = 'Permissions';
/** Key prefix of MutingPermissionSet ids, the only way to tell a muting component from a regular member */
const MUTING_PERMISSION_SET_ID_PREFIX = '0QM';

function inList(values: string[]): string {
  return values.map((value) => `'${escapeSoqlString(value)}'`).join(', ');
}

/** A blank search lists active users so the picker is populated before anything is typed */
export function buildUserSearchSoql(searchTerm: string): string {
  const term = escapeSoqlString(searchTerm.trim());
  const select = `SELECT Id, Name, Username, IsActive, Profile.Name FROM User`;
  if (!term) {
    return `${select} WHERE IsActive = true ORDER BY Name LIMIT ${USER_SEARCH_LIMIT}`;
  }
  const idFilter = /^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$/.test(term) ? ` OR Id = '${term}'` : '';
  return (
    `${select} WHERE Name LIKE '%${term}%' OR Username LIKE '%${term}%' OR Email LIKE '%${term}%'${idFilter} ` +
    `ORDER BY IsActive DESC, Name LIMIT ${USER_SEARCH_LIMIT}`
  );
}

export function buildUserAssignmentsSoql(userId: string): string {
  return (
    `SELECT PermissionSetId, PermissionSetGroupId, PermissionSet.Label, PermissionSet.IsOwnedByProfile, ` +
    `PermissionSet.Profile.Name, PermissionSetGroup.MasterLabel FROM PermissionSetAssignment ` +
    `WHERE AssigneeId = '${escapeSoqlString(userId)}'`
  );
}

export function buildPermissionSetLabelsSoql(ids: string[]): string {
  return `SELECT Id, Label, IsOwnedByProfile, Profile.Name FROM PermissionSet WHERE Id IN (${inList(ids)})`;
}

export function buildMutingSetLabelsSoql(ids: string[]): string {
  return `SELECT Id, MasterLabel FROM MutingPermissionSet WHERE Id IN (${inList(ids)})`;
}

/** Both `PermissionSet` and `MutingPermissionSet` expose the same `Permissions*` columns */
export function buildSystemPermissionSetsSoql(
  ids: string[],
  permissionFields: string[],
  sObject: 'PermissionSet' | 'MutingPermissionSet' = 'PermissionSet',
): string {
  return `SELECT ${['Id', ...permissionFields].join(', ')} FROM ${sObject} WHERE Id IN (${inList(ids)})`;
}

export function buildSetupEntityAccessSoql(parentIds: string[], entityIds: string[]): string {
  return `SELECT ParentId, SetupEntityId FROM SetupEntityAccess WHERE ParentId IN (${inList(parentIds)}) AND SetupEntityId IN (${inList(entityIds)})`;
}

export function buildSetupEntityOptionsSoql(type: SetupEntityQuestionType): string {
  switch (type) {
    case 'apex-class': {
      return `SELECT Id, Name, NamespacePrefix FROM ApexClass`;
    }
    case 'visualforce-page': {
      return `SELECT Id, Name, MasterLabel, NamespacePrefix FROM ApexPage`;
    }
    case 'custom-permission': {
      return `SELECT Id, DeveloperName, MasterLabel, NamespacePrefix FROM CustomPermission`;
    }
  }
}

async function queryRecords(org: SalesforceOrgUi, soql: string, isTooling = false): Promise<Row[]> {
  const { queryResults } = await queryAll<Row>(org, soql, isTooling);
  return queryResults.records;
}

/** Runs an `IN (...)` query in id chunks so large group/member lists stay under the SOQL length limit */
async function queryInChunks(org: SalesforceOrgUi, ids: string[], buildSoql: (chunk: string[]) => string): Promise<Row[]> {
  if (ids.length === 0) {
    return [];
  }
  const chunks = splitArrayToMaxSize(ids, ID_CHUNK_SIZE);
  const results = await Promise.all(chunks.map((chunk) => queryRecords(org, buildSoql(chunk))));
  return results.flat();
}

export async function searchUsers(org: SalesforceOrgUi, searchTerm: string): Promise<AccessUser[]> {
  const { queryResults } = await query<Row>(org, buildUserSearchSoql(searchTerm));
  return queryResults.records.map((record) => ({
    id: record.Id,
    name: record.Name,
    username: record.Username,
    isActive: record.IsActive === true,
    profileName: record.Profile?.Name,
  }));
}

/** Sorted by what the picker shows; the query order ignores the namespace prefix that is added to the label */
function sortOptionsByLabel(options: AccessTargetOption[]): AccessTargetOption[] {
  return options.sort((first, second) => first.label.localeCompare(second.label, undefined, { sensitivity: 'base' }));
}

function withNamespace(namespace: string | null | undefined, name: string): string {
  return namespace ? `${namespace}__${name}` : name;
}

/** Every Apex class, Visualforce page or custom permission in the org, for the picker */
export async function loadSetupEntityOptions(org: SalesforceOrgUi, type: SetupEntityQuestionType): Promise<AccessTargetOption[]> {
  const records = await queryRecords(org, buildSetupEntityOptionsSoql(type));
  return sortOptionsByLabel(
    records.map((record) => {
      const apiName = withNamespace(record.NamespacePrefix, record.DeveloperName ?? record.Name);
      return { id: record.Id, label: record.MasterLabel ?? apiName, apiName };
    }),
  );
}

async function getSystemPermissionFields(org: SalesforceOrgUi, sObject: 'PermissionSet' | 'MutingPermissionSet') {
  const { data } = await describeSObject(org, sObject);
  return data.fields.filter(({ name, type }) => type === 'boolean' && name.startsWith(SYSTEM_PERMISSION_FIELD_PREFIX));
}

/** Every system permission the org exposes, read from the PermissionSet describe so new permissions show up automatically */
export async function loadSystemPermissionOptions(org: SalesforceOrgUi): Promise<AccessTargetOption[]> {
  const fields = await getSystemPermissionFields(org, 'PermissionSet');
  return fields
    .map(({ name, label }) => ({ id: name, label, apiName: name }))
    .sort((first, second) => first.label.localeCompare(second.label));
}

/**
 * Builds the list of everything that feeds the user's access: profile, directly assigned permission sets
 * and permission set groups (expanded into members and muting sets).
 *
 * A group assignment shows up as an assignment of the group's generated aggregate permission set, which
 * already has muting baked in, so it is replaced by the group's components to keep muting attributable.
 */
export async function loadUserAccessSnapshot(org: SalesforceOrgUi, userId: string): Promise<UserAccessSnapshot> {
  const assignments = await queryRecords(org, buildUserAssignmentsSoql(userId));

  const directSources: AccessSource[] = [];
  const groupLabels = new Map<string, string>();
  for (const assignment of assignments) {
    if (assignment.PermissionSetGroupId) {
      groupLabels.set(assignment.PermissionSetGroupId, assignment.PermissionSetGroup?.MasterLabel ?? assignment.PermissionSetGroupId);
      continue;
    }
    const permissionSet = assignment.PermissionSet ?? {};
    const isProfile = permissionSet.IsOwnedByProfile === true;
    directSources.push({
      id: assignment.PermissionSetId,
      label: isProfile ? (permissionSet.Profile?.Name ?? permissionSet.Label) : permissionSet.Label,
      kind: isProfile ? 'profile' : 'permission-set',
    });
  }

  const groupIds = [...groupLabels.keys()];
  const components = await queryInChunks(org, groupIds, buildPermissionSetGroupComponentsByGroupSoql);

  const mutingIds = new Set<string>();
  const memberIds = new Set<string>();
  for (const { PermissionSetId } of components) {
    (isMutingPermissionSetId(PermissionSetId) ? mutingIds : memberIds).add(PermissionSetId);
  }

  const [memberRows, mutingRows] = await Promise.all([
    queryInChunks(org, [...memberIds], buildPermissionSetLabelsSoql),
    queryInChunks(org, [...mutingIds], buildMutingSetLabelsSoql),
  ]);
  const memberLabels = new Map(
    memberRows.map(({ Id, Label, IsOwnedByProfile, Profile }) => [Id, IsOwnedByProfile ? (Profile?.Name ?? Label) : Label] as const),
  );
  const mutingLabels = new Map(mutingRows.map(({ Id, MasterLabel }) => [Id, MasterLabel] as const));

  const groups: AccessGroup[] = groupIds.map((groupId) => {
    const groupComponents = components.filter((component) => component.PermissionSetGroupId === groupId);
    const members: AccessSource[] = [];
    const mutingSets: AccessSource[] = [];
    for (const { PermissionSetId } of groupComponents) {
      if (isMutingPermissionSetId(PermissionSetId)) {
        mutingSets.push({
          id: PermissionSetId,
          label: mutingLabels.get(PermissionSetId) ?? PermissionSetId,
          kind: 'muting-permission-set',
        });
      } else {
        members.push({ id: PermissionSetId, label: memberLabels.get(PermissionSetId) ?? PermissionSetId, kind: 'permission-set' });
      }
    }
    return { id: groupId, label: groupLabels.get(groupId) ?? groupId, members, mutingSets };
  });

  return { directSources, groups };
}

/**
 * System permission columns for every source. Muting sets live in their own sobject, so they are
 * queried separately and merged into the same row shape (keyed by `Id`) the resolver reads.
 */
async function loadSystemPermissionRows(org: SalesforceOrgUi, sourceIds: string[], permissionFields: string[]): Promise<Row[]> {
  const mutingIds = sourceIds.filter(isMutingPermissionSetId);
  const permissionSetIds = sourceIds.filter((id) => !isMutingPermissionSetId(id));
  // A few permissions cannot be muted and have no column on MutingPermissionSet; selecting them would fail the query
  const mutableFields =
    mutingIds.length > 0
      ? new Set((await getSystemPermissionFields(org, 'MutingPermissionSet')).map(({ name }) => name))
      : new Set<string>();
  const mutingFields = permissionFields.filter((field) => mutableFields.has(field));
  const [permissionSetRows, mutingRows] = await Promise.all([
    queryInChunks(org, permissionSetIds, (chunk) => buildSystemPermissionSetsSoql(chunk, permissionFields)),
    mutingFields.length > 0
      ? queryInChunks(org, mutingIds, (chunk) => buildSystemPermissionSetsSoql(chunk, mutingFields, 'MutingPermissionSet'))
      : Promise.resolve([]),
  ]);
  return [...permissionSetRows, ...mutingRows];
}

/** Loads only the permission rows the question needs, for the sources in the snapshot */
export async function loadAccessPermissionRows(
  org: SalesforceOrgUi,
  snapshot: UserAccessSnapshot,
  question: AccessQuestion,
): Promise<AccessPermissionRows> {
  const sourceIds = getAllSourceIds(snapshot);
  const rows: AccessPermissionRows = { objectPermissions: [], fieldPermissions: [], permissionSets: [], setupEntityAccess: [] };
  if (sourceIds.length === 0) {
    return rows;
  }

  switch (question.type) {
    case 'object':
    case 'field': {
      const [objectPermissions, fieldPermissions, permissionSets] = await Promise.all([
        queryInChunks(org, sourceIds, (chunk) => buildObjectPermissionsByParentSoql(chunk, [question.sobject])),
        question.type === 'field'
          ? queryInChunks(org, sourceIds, (chunk) => buildFieldPermissionsByParentSoql(chunk, [question.sobject]))
          : Promise.resolve([]),
        // Modify All Data / View All Data override object permissions
        loadSystemPermissionRows(org, sourceIds, ['PermissionsModifyAllData', 'PermissionsViewAllData']),
      ]);
      return {
        ...rows,
        objectPermissions,
        fieldPermissions:
          question.type === 'field' ? fieldPermissions.filter(({ Field }) => Field.toLowerCase() === question.field.toLowerCase()) : [],
        permissionSets,
      };
    }
    case 'system-permission': {
      const permissionSets = await loadSystemPermissionRows(org, sourceIds, [question.permissionField]);
      return { ...rows, permissionSets };
    }
    default: {
      const setupEntityAccess = await queryInChunks(org, sourceIds, (chunk) => buildSetupEntityAccessSoql(chunk, [question.id]));
      return { ...rows, setupEntityAccess };
    }
  }
}

/**
 * Canonicalizes the typed object/field names against the org's describe so a case mismatch does not read
 * as "Denied", and rejects names that do not exist instead of answering for them.
 */
async function resolveQuestion(
  org: SalesforceOrgUi,
  question: AccessQuestion,
): Promise<{ question: AccessQuestion; caveats: string[]; hasFieldLevelSecurity?: boolean }> {
  if (question.type !== 'object' && question.type !== 'field') {
    return { question, caveats: [] };
  }
  let describe;
  try {
    describe = (await describeSObject(org, question.sobject)).data;
  } catch {
    throw new Error(`Could not find object "${question.sobject}" in this org`);
  }
  if (question.type === 'object') {
    return { question: { type: 'object', sobject: describe.name }, caveats: [] };
  }
  const fieldName = question.field.slice(question.sobject.length + 1).toLowerCase();
  const field = describe.fields.find(({ name }) => name.toLowerCase() === fieldName);
  if (!field) {
    throw new Error(`Could not find field "${question.field.slice(question.sobject.length + 1)}" on ${describe.name}`);
  }
  const caveats = field.permissionable
    ? []
    : [`${field.name} is not governed by field-level security, so it is always accessible when the object is.`];
  return {
    question: { type: 'field', sobject: describe.name, field: `${describe.name}.${field.name}` },
    caveats,
    hasFieldLevelSecurity: field.permissionable,
  };
}

export async function explainAccessForUser(
  org: SalesforceOrgUi,
  user: AccessUser,
  requestedQuestion: AccessQuestion,
): Promise<AccessExplanation> {
  const { question, caveats: questionCaveats, hasFieldLevelSecurity = true } = await resolveQuestion(org, requestedQuestion);
  const snapshot = await loadUserAccessSnapshot(org, user.id);
  const rows = await loadAccessPermissionRows(org, snapshot, question);
  const allVerdicts = explainUserAccess(snapshot, question, rows);
  // Without field-level security there are no FieldPermissions rows, so the field verdicts would read as a false "Denied"
  const verdicts = hasFieldLevelSecurity ? allVerdicts : allVerdicts.filter(({ permission }) => !permission.startsWith('Field: '));
  return {
    user,
    question,
    snapshot,
    verdicts,
    outcomes: getAccessOutcomes(question, verdicts),
    caveats: [...questionCaveats, ...getQuestionCaveats(question)],
  };
}
