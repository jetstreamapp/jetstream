import {
  buildDataGraph,
  type BuildDataGraphResult,
  type LoadMultiObjectData,
  type LoadMultiObjectRequestWithResult,
} from '@jetstream/feature/load-records-multi-object';
import { DATE_FORMATS, MAX_RECORDS_PER_GROUP } from '@jetstream/shared/constants';
import { generateCsv } from '@jetstream/shared/ui-utils';
import type { DescribeSObjectResult, Field, InsertUpdateUpsert } from '@jetstream/types';
import type {
  MigrationData,
  MigrationFieldPlan,
  MigrationMatches,
  MigrationObjectSettings,
  MigrationObjectSummary,
  MigrationRecordAction,
  MigrationRecordPlan,
  MigrationRecordResolution,
  MigrationReferencePlan,
  MigrationSettings,
  MigrationUserMaps,
  MigrationWarning,
} from './data-migration-types';
import { getFieldMapping, getNameField, getRecordName, mapRecordTypes, USER_KEY_PREFIX } from './data-migration-utils';

const REFERENCE_COLUMN_HEADER = 'Reference Id';
/** A string like `{abc}` is read by the load engine as a link to another record, so it cannot be copied as plain text */
const LOOKS_LIKE_REFERENCE_RGX = /^\{.+\}$/;

export const DEFAULT_OBJECT_SETTINGS: MigrationObjectSettings = { excludedFields: [], matchField: null, onMatch: 'update' };

export function getObjectSettings(settings: MigrationSettings, sobject: string): MigrationObjectSettings {
  return settings.objects[sobject] ?? DEFAULT_OBJECT_SETTINGS;
}

/**
 * Migrated records are created unless the user asks for matching. Records that are only referenced are matched by
 * name out of the box, because the alternative is losing every lookup to a record that is not being migrated.
 */
export function getDefaultSettings(data: MigrationData): MigrationSettings {
  return {
    objects: Object.fromEntries(data.objects.map(({ sobject }) => [sobject, DEFAULT_OBJECT_SETTINGS])),
    referenceMatchFields: Object.fromEntries(
      data.referenceGroups.map(({ sobject, nameField, matchFieldOptions }) => [
        sobject,
        (matchFieldOptions.find(({ name }) => name === nameField) ?? matchFieldOptions[0])?.name ?? null,
      ]),
    ),
    resolutions: {},
  };
}

export interface MigrationMatchRequest {
  sobject: string;
  field: Field;
  sourceRecords: Record<string, any>[];
}

/** Every "find this record in the target" lookup implied by the settings, for migrated and referenced records alike */
export function getMatchRequests(data: MigrationData, settings: MigrationSettings): MigrationMatchRequest[] {
  const requests: MigrationMatchRequest[] = [];
  data.objects.forEach(({ sobject, sourceDescribe, records }) => {
    const { matchField } = getObjectSettings(settings, sobject);
    const field = matchField ? sourceDescribe.fields.find(({ name }) => name === matchField) : undefined;
    if (field) {
      requests.push({ sobject, field, sourceRecords: records });
    }
  });
  data.referenceGroups.forEach(({ sobject, existsInTarget, matchFieldOptions, records }) => {
    const matchField = settings.referenceMatchFields[sobject];
    const field = matchField && existsInTarget ? matchFieldOptions.find(({ name }) => name === matchField) : undefined;
    if (field) {
      requests.push({ sobject, field, sourceRecords: records });
    }
  });
  return requests;
}

export interface BuildMigrationDatasetsResult {
  datasets: LoadMultiObjectData[];
  recordPlans: MigrationRecordPlan[];
  /** Only the records that are sent to the target have a reference Id */
  planByRefId: Record<string, MigrationRecordPlan>;
  referencePlans: MigrationReferencePlan[];
  warnings: MigrationWarning[];
  summaries: MigrationObjectSummary[];
}

type WarningAccumulator = Map<string, MigrationWarning>;

function addWarning(accumulator: WarningAccumulator, warning: Omit<MigrationWarning, 'count'>) {
  const key = `${warning.code}|${warning.sobject}|${warning.fieldName ?? ''}`;
  const existing = accumulator.get(key);
  if (existing) {
    existing.count += 1;
  } else {
    accumulator.set(key, { ...warning, count: 1 });
  }
}

/**
 * A decision is only asked for while a record needs one. Once the match settings change and it no longer does, or
 * the chosen target is no longer one of the candidates, the decision stops applying - otherwise it would keep
 * steering the record with nothing on screen to show or undo it.
 */
function getApplicableResolution(
  resolution: MigrationRecordResolution | undefined,
  candidateTargetIds: string[],
  needsDecision: boolean,
): MigrationRecordResolution | undefined {
  if (!resolution || !needsDecision) {
    return undefined;
  }
  if (resolution.type === 'target' && !candidateTargetIds.includes(resolution.targetId)) {
    return undefined;
  }
  return resolution;
}

function getRecordPlans(data: MigrationData, settings: MigrationSettings, matches: MigrationMatches, warnings: WarningAccumulator) {
  let refCounter = 0;
  const planBySourceId = new Map<string, MigrationRecordPlan>();
  data.objects.forEach(({ sobject, sourceDescribe, records }) => {
    const { matchField, onMatch } = getObjectSettings(settings, sobject);
    const nameField = getNameField(sourceDescribe);
    const getCandidateTargetIds = (sourceId: string) => (matchField ? (matches.targetIdsBySourceId[sourceId] ?? []) : []);

    // An update copies values onto the target, so a target matched by several source records would be written once
    // per record and keep whichever came last. Linking to an existing record changes nothing, so sharing one is fine.
    const sourceCountByTargetId = new Map<string, number>();
    if (onMatch === 'update') {
      records.forEach(({ Id }) => {
        getCandidateTargetIds(Id).forEach((targetId) =>
          sourceCountByTargetId.set(targetId, (sourceCountByTargetId.get(targetId) ?? 0) + 1),
        );
      });
    }
    const updatedTargetIds = new Set<string>();
    const warnSharedTarget = () =>
      addWarning(warnings, {
        code: 'SHARED_TARGET',
        sobject,
        fieldName: matchField ?? undefined,
        message: `Several of these records match the same record in the target, so they are left out until you choose which one updates it`,
      });

    records.forEach((record) => {
      const sourceId = record.Id as string;
      const candidateTargetIds = getCandidateTargetIds(sourceId);
      const hasSharedTarget = candidateTargetIds.some((targetId) => (sourceCountByTargetId.get(targetId) ?? 0) > 1);
      const needsDecision = candidateTargetIds.length > 1 || hasSharedTarget;
      const resolution = getApplicableResolution(settings.resolutions[sourceId], candidateTargetIds, needsDecision);
      let action: MigrationRecordAction = 'create';
      let targetId: string | null = null;
      if (resolution?.type === 'skip') {
        action = 'skip';
      } else if (resolution?.type === 'target' && onMatch === 'update' && updatedTargetIds.has(resolution.targetId)) {
        // Another record was already chosen to update this target
        action = 'unresolved';
        warnSharedTarget();
      } else if (resolution?.type === 'target') {
        action = onMatch;
        targetId = resolution.targetId;
      } else if (resolution?.type === 'create') {
        action = 'create';
      } else if (candidateTargetIds.length > 1) {
        action = 'unresolved';
        addWarning(warnings, {
          code: 'AMBIGUOUS_MATCH',
          sobject,
          fieldName: matchField ?? undefined,
          message: `Several records in the target have the same value, so these records are left out until you choose which one to use`,
        });
      } else if (hasSharedTarget) {
        action = 'unresolved';
        warnSharedTarget();
      } else if (candidateTargetIds.length === 1) {
        action = onMatch;
        targetId = candidateTargetIds[0];
      }
      if (action === 'update' && targetId) {
        updatedTargetIds.add(targetId);
      }
      planBySourceId.set(sourceId, {
        sobject,
        sourceId,
        name: getRecordName(record, nameField),
        action,
        targetId,
        candidateTargetIds,
        needsDecision,
        refId: action === 'create' || action === 'update' ? `r${++refCounter}` : null,
        values: {},
      });
    });
  });
  return planBySourceId;
}

function getReferencePlans(data: MigrationData, settings: MigrationSettings, matches: MigrationMatches): MigrationReferencePlan[] {
  return data.referenceGroups.flatMap(({ sobject, nameField, existsInTarget, records }) => {
    const matchingEnabled = existsInTarget && !!settings.referenceMatchFields[sobject];
    return records.map((record) => {
      const candidateTargetIds = matchingEnabled ? (matches.targetIdsBySourceId[record.Id] ?? []) : [];
      const resolution = settings.resolutions[record.Id];
      const targetId = resolution?.type === 'target' ? resolution.targetId : candidateTargetIds.length === 1 ? candidateTargetIds[0] : null;
      return { sobject, sourceId: record.Id as string, name: getRecordName(record, nameField), targetId, candidateTargetIds };
    });
  });
}

function buildDataset(
  worksheet: string,
  operation: InsertUpdateUpsert,
  sobject: string,
  targetDescribe: DescribeSObjectResult,
  rows: Record<string, unknown>[],
): LoadMultiObjectData {
  return {
    worksheet,
    sobject,
    operation,
    data: rows,
    dataById: Object.fromEntries(rows.map((row) => [row[REFERENCE_COLUMN_HEADER] as string, row])),
    referenceColumnHeader: REFERENCE_COLUMN_HEADER,
    headers: [...new Set(rows.flatMap((row) => Object.keys(row)).filter((header) => header !== REFERENCE_COLUMN_HEADER))],
    referenceHeaders: new Set<string>(),
    metadata: targetDescribe,
    fieldsByName: Object.fromEntries(targetDescribe.fields.map((field) => [field.name.toLowerCase(), field])),
    fieldsByRelationshipName: Object.fromEntries(
      targetDescribe.fields
        .filter(({ relationshipName }) => relationshipName)
        .map((field) => [field.relationshipName?.toLowerCase(), field]),
    ),
    errors: [],
  };
}

type ResolvedLookup = { refId: string } | { targetId: string } | null;

interface FieldTranslationContext {
  isUpdate: boolean;
  userMaps: MigrationUserMaps;
  /** Source record type Id -> target record type Id */
  recordTypeMap: Record<string, string>;
  targetFieldsByName: Map<string, Field>;
  /** Returns the reference Id of a record being created, the Id of a record that exists in the target, or nothing */
  resolveLookup: (sourceId: string) => ResolvedLookup;
}

/** What one source value becomes in the target: a value to write, a link to a record being created, or nothing */
interface FieldTranslation {
  value?: unknown;
  parentRefId?: string;
  warning?: Pick<MigrationWarning, 'code' | 'message'>;
}

/**
 * Source Ids mean nothing in the target, so user, record type and lookup values are rewritten. Everything else is
 * copied as it is.
 */
function translateFieldValue(
  { field, role }: MigrationFieldPlan,
  rawValue: unknown,
  { isUpdate, userMaps, recordTypeMap, targetFieldsByName, resolveLookup }: FieldTranslationContext,
): FieldTranslation {
  if (role === 'user' && String(rawValue).startsWith(USER_KEY_PREFIX)) {
    const targetUserId = userMaps.matches[rawValue as string];
    if (targetUserId) {
      return { value: targetUserId };
    }
    return {
      value: userMaps.fallbackUserId,
      warning: { code: 'USER_FALLBACK', message: `No matching user in the target org, so the user running the migration is used` },
    };
  }

  if (role === 'recordType') {
    const targetRecordTypeId = recordTypeMap[rawValue as string];
    if (targetRecordTypeId) {
      return { value: targetRecordTypeId };
    }
    return {
      warning: {
        code: 'RECORD_TYPE_UNMATCHED',
        message: `The record type does not exist or is not available in the target org, so the default is used`,
      },
    };
  }

  if (role === 'lookup' || role === 'user') {
    const resolved = resolveLookup(rawValue as string);
    if (resolved && 'refId' in resolved) {
      return { parentRefId: resolved.refId };
    }
    if (resolved) {
      return { value: resolved.targetId };
    }
    if (!field.nillable && !targetFieldsByName.get(field.name)?.nillable && !isUpdate) {
      return {
        warning: {
          code: 'REQUIRED_LOOKUP_UNRESOLVED',
          message: `This required lookup points at a record that could not be found in the target, so these records will fail to load`,
        },
      };
    }
    return {
      warning: { code: 'LOOKUP_DROPPED', message: `The related record could not be found in the target, so the lookup is left empty` },
    };
  }

  if (typeof rawValue === 'string' && LOOKS_LIKE_REFERENCE_RGX.test(rawValue.trim())) {
    return { warning: { code: 'VALUE_LOOKS_LIKE_REFERENCE', message: `The value looks like a record reference, so it is not copied` } };
  }

  return { value: rawValue };
}

interface PlannedRow {
  plan: MigrationRecordPlan;
  refId: string;
  row: Record<string, unknown>;
}

/**
 * Turns the fetched source records into the in-memory worksheet format the Load to Multiple Objects engine
 * understands, so grouping, dependency ordering and composite graph building are all reused as-is.
 *
 * Source Ids mean nothing in the target, so every lookup is rewritten:
 * - to a `{reference}` when it points at a record this migration creates
 * - to the target Id when it points at a record that already exists there (matched, or chosen by the user)
 * - otherwise it is left empty and reported
 */
export function buildMigrationDatasets(
  data: MigrationData,
  settings: MigrationSettings,
  matches: MigrationMatches,
): BuildMigrationDatasetsResult {
  const warnings: WarningAccumulator = new Map();
  const planBySourceId = getRecordPlans(data, settings, matches, warnings);
  const referencePlans = getReferencePlans(data, settings, matches);
  const referenceTargetBySourceId = new Map(referencePlans.map(({ sourceId, targetId }) => [sourceId, targetId]));
  const planByRefId: Record<string, MigrationRecordPlan> = {};
  planBySourceId.forEach((plan) => {
    if (plan.refId) {
      planByRefId[plan.refId] = plan;
    }
  });

  const resolveLookup = (sourceId: string): ResolvedLookup => {
    const plan = planBySourceId.get(sourceId);
    if (plan) {
      if (plan.action === 'create' && plan.refId) {
        return { refId: plan.refId };
      }
      return plan.targetId ? { targetId: plan.targetId } : null;
    }
    const targetId = referenceTargetBySourceId.get(sourceId);
    return targetId ? { targetId } : null;
  };

  // refId -> (field name -> parent refId), used to find and break loops before any row is finished
  const lookupEdges = new Map<string, Map<string, string>>();
  const sobjectByRefId: Record<string, string> = {};

  const rowsByObject = data.objects.map((object) => {
    const { sobject, sourceDescribe, targetDescribe, records } = object;
    const fieldMapping = getFieldMapping(sourceDescribe, targetDescribe);
    const excludedFields = new Set(getObjectSettings(settings, sobject).excludedFields);
    const selectedFields = fieldMapping.copy.filter(({ field }) => !excludedFields.has(field.name));
    const recordTypeMap = mapRecordTypes(sourceDescribe, targetDescribe);
    const targetFieldsByName = new Map(targetDescribe.fields.map((field) => [field.name, field]));
    const insertRows: PlannedRow[] = [];
    const updateRows: PlannedRow[] = [];

    records.forEach((record) => {
      const plan = planBySourceId.get(record.Id);
      if (!plan?.refId) {
        return;
      }
      const { refId } = plan;
      const isUpdate = plan.action === 'update';
      sobjectByRefId[refId] = sobject;
      const row: Record<string, unknown> = { [REFERENCE_COLUMN_HEADER]: refId };
      if (isUpdate) {
        row.Id = plan.targetId;
      }
      const edges = new Map<string, string>();
      const context: FieldTranslationContext = { isUpdate, userMaps: data.userMaps, recordTypeMap, targetFieldsByName, resolveLookup };

      selectedFields.forEach((fieldPlan) => {
        const fieldName = fieldPlan.field.name;
        const rawValue = record[fieldName];
        if (rawValue === null || rawValue === undefined || rawValue === '' || (isUpdate && !fieldPlan.updateable)) {
          return;
        }
        const { value, parentRefId, warning } = translateFieldValue(fieldPlan, rawValue, context);
        if (warning) {
          addWarning(warnings, { ...warning, sobject, fieldName });
        }
        if (parentRefId) {
          edges.set(fieldName, parentRefId);
        } else if (value !== undefined) {
          row[fieldName] = value;
        }
      });

      lookupEdges.set(refId, edges);
      (isUpdate ? updateRows : insertRows).push({ plan, refId, row });
    });

    return { object, selectedFields, skippedFields: fieldMapping.skipped, insertRows, updateRows };
  });

  breakReferenceCycles(lookupEdges, sobjectByRefId, warnings);

  const datasets: LoadMultiObjectData[] = [];
  const summaries: MigrationObjectSummary[] = [];
  rowsByObject.forEach(({ object, selectedFields, skippedFields, insertRows, updateRows }) => {
    const { sobject, kind, targetDescribe, records } = object;
    [...insertRows, ...updateRows].forEach(({ plan, refId, row }) => {
      const { [REFERENCE_COLUMN_HEADER]: _refId, ...values } = row;
      lookupEdges.get(refId)?.forEach((parentRefId, fieldName) => {
        row[fieldName] = `{${parentRefId}}`;
        values[fieldName] = `New record: ${planByRefId[parentRefId].name}`;
      });
      plan.values = values;
    });

    if (insertRows.length) {
      datasets.push(
        buildDataset(
          sobject,
          'INSERT',
          sobject,
          targetDescribe,
          insertRows.map(({ row }) => row),
        ),
      );
    }
    if (updateRows.length) {
      datasets.push(
        buildDataset(
          `${sobject} (update)`,
          'UPDATE',
          sobject,
          targetDescribe,
          updateRows.map(({ row }) => row),
        ),
      );
    }

    const actionCounts: Record<MigrationRecordAction, number> = { create: 0, update: 0, useExisting: 0, skip: 0, unresolved: 0 };
    records.forEach(({ Id }) => {
      const action = planBySourceId.get(Id)?.action;
      if (action) {
        actionCounts[action] += 1;
      }
    });
    summaries.push({ sobject, kind, recordCount: records.length, actionCounts, copiedFieldCount: selectedFields.length, skippedFields });
  });

  return {
    datasets,
    recordPlans: Array.from(planBySourceId.values()),
    planByRefId,
    referencePlans,
    warnings: Array.from(warnings.values()),
    summaries,
  };
}

/**
 * The load engine rejects records that link to each other in a loop. Self lookups (an Account's parent account)
 * are the usual cause, so the lookup that closes each loop is cleared instead of failing the whole migration.
 */
function breakReferenceCycles(
  lookupEdges: Map<string, Map<string, string>>,
  sobjectByRefId: Record<string, string>,
  warnings: WarningAccumulator,
) {
  const VISITING = 1;
  const DONE = 2;
  const state = new Map<string, number>();

  const visit = (refId: string) => {
    state.set(refId, VISITING);
    const edges = lookupEdges.get(refId);
    edges?.forEach((parentRefId, fieldName) => {
      if (state.get(parentRefId) === VISITING) {
        edges.delete(fieldName);
        addWarning(warnings, {
          code: 'CYCLE_BROKEN',
          sobject: sobjectByRefId[refId],
          fieldName,
          message: `These records link to each other in a loop, so the lookup is left empty to allow the load`,
        });
      } else if (!state.has(parentRefId)) {
        visit(parentRefId);
      }
    });
    state.set(refId, DONE);
  };

  Array.from(lookupEdges.keys()).forEach((refId) => {
    if (!state.has(refId)) {
      visit(refId);
    }
  });
}

export interface MigrationPlan extends BuildMigrationDatasetsResult {
  graph: BuildDataGraphResult;
  /** Number of records that will be created or updated in the target */
  writeCount: number;
  /** Problems that block the migration, described in terms of the records rather than the load engine's worksheets */
  errors: string[];
}

/**
 * Records that are linked to each other are written as one all-or-nothing group, and the load engine caps a group.
 * Its own message talks about worksheet rows and Reference Ids, which mean nothing here, so it is replaced.
 */
function getPlanErrors({ errors, groupsByRefId }: BuildDataGraphResult, planByRefId: Record<string, MigrationRecordPlan>): string[] {
  const refIdsByOversizeGraphId = new Map<string, string[]>();
  Object.entries(groupsByRefId).forEach(([refId, { graphId, size }]) => {
    if (size > MAX_RECORDS_PER_GROUP) {
      refIdsByOversizeGraphId.set(graphId, [...(refIdsByOversizeGraphId.get(graphId) ?? []), refId]);
    }
  });
  const groupErrors = Array.from(refIdsByOversizeGraphId.values()).map((refIds) => {
    const countBySobject = new Map<string, number>();
    refIds.forEach((refId) => {
      const { sobject } = planByRefId[refId];
      countBySobject.set(sobject, (countBySobject.get(sobject) ?? 0) + 1);
    });
    const breakdown = Array.from(countBySobject, ([sobject, count]) => `${count.toLocaleString()} ${sobject}`).join(', ');
    return `${refIds.length.toLocaleString()} records (${breakdown}) are linked to each other. Linked records are written together as one all-or-nothing group, which is limited to ${MAX_RECORDS_PER_GROUP} records. Select fewer records, or go back and match the record they have in common to one that already exists in the target so that it is not created by this migration.`;
  });
  const otherErrors = errors
    .filter(({ severity, code }) => severity !== 'warning' && code !== 'GROUP_TOO_LARGE')
    .map(({ message }) => message);
  return [...groupErrors, ...otherErrors];
}

/** Pure, so the review can rebuild the plan instantly whenever the user resolves a record */
export function buildMigrationPlan(
  data: MigrationData,
  settings: MigrationSettings,
  matches: MigrationMatches,
  apiVersion: string,
): MigrationPlan {
  const result = buildMigrationDatasets(data, settings, matches);
  const graph = buildDataGraph(result.datasets, apiVersion, { insertNulls: false, dateFormat: DATE_FORMATS.MM_DD_YYYY });
  return { ...result, graph, writeCount: Object.keys(result.planByRefId).length, errors: getPlanErrors(graph, result.planByRefId) };
}

export interface MigrationIdMapRow {
  sobject: string;
  name: string;
  action: MigrationRecordAction;
  sourceId: string;
  targetId: string | null;
  success: boolean;
  error: string | null;
}

/**
 * One row per record the migration knows the target for: everything that was sent, paired with whatever Salesforce
 * did with it, plus the existing records that were only linked to.
 */
export function buildIdMap(
  requests: LoadMultiObjectRequestWithResult[],
  { planByRefId, recordPlans }: Pick<BuildMigrationDatasetsResult, 'planByRefId' | 'recordPlans'>,
): MigrationIdMapRow[] {
  const sentRows = requests.flatMap((request) =>
    Object.entries(request.recordWithResponseByRefId).map(([refId, { response }]): MigrationIdMapRow => {
      const { sobject, name, action, sourceId, targetId } = planByRefId[refId];
      const body = Array.isArray(response?.body) ? response?.body[0] : response?.body;
      const isSuccessStatus = !!response && response.httpStatusCode >= 200 && response.httpStatusCode < 300;
      // An update answers with an empty body, so the target Id comes from the plan instead of the response
      const resultTargetId = action === 'update' ? targetId : (body?.id ?? null);
      const success = isSuccessStatus && !!resultTargetId;
      return {
        sobject,
        name,
        action,
        sourceId,
        targetId: success ? resultTargetId : null,
        success,
        error: success
          ? null
          : (body?.message ?? request.errorMessage ?? (response ? 'Rolled back because a related record failed' : 'Not processed')),
      };
    }),
  );
  const existingRows = recordPlans
    .filter(({ action }) => action === 'useExisting')
    .map(({ sobject, name, action, sourceId, targetId }): MigrationIdMapRow => ({
      sobject,
      name,
      action,
      sourceId,
      targetId,
      success: true,
      error: null,
    }));
  return [...sentRows, ...existingRows];
}

export const ACTION_LABELS: Record<MigrationRecordAction, string> = {
  create: 'Create',
  update: 'Update existing',
  useExisting: 'Use existing',
  skip: 'Skipped',
  unresolved: 'Needs a decision',
};

export function idMapToCsv(rows: MigrationIdMapRow[]): string {
  return generateCsv(
    rows.map(({ sobject, name, action, sourceId, targetId, success, error }) => ({
      Object: sobject,
      Name: name,
      Action: ACTION_LABELS[action],
      'Source Id': sourceId,
      'Target Id': targetId,
      Status: success ? 'Success' : 'Failed',
      Error: error,
    })),
  );
}
