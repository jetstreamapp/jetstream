import { getFieldTypeLookup } from './batches';
import type { EngineContext } from './context';
import { getDescribe, pickTargetFields } from './context';
import { fetchCurrentValues } from './match';
import { canUpdate } from './modes';
import { getNameField, isFieldExcluded } from './plan';
import { getMatchFields } from './recipe';
import { createIdentityHider, getHiddenFields, queryIn } from './resolve';
import { getKeyPrefix, normalizeMatchValue, quoteSoqlValue, to15 } from './soql';
import { bindLookups, normalizeValue, readStagedRecords, transformRecord, valuesEqual } from './transform';
import type { LedgerRecord, ObjectPlan, SfRecord } from './types';

/** Why the value of the source record is not given */
export type HiddenValueReason = 'masked' | 'excluded' | 'notRead';

export interface ComparedValue {
  /** Null for blank */
  value: string | number | boolean | null;
  /** The name of the record a lookup points at, when it is known */
  label?: string;
}

export interface ComparedField {
  /** The field in the target org */
  name: string;
  label: string;
  type: string;
  isMatchKey: boolean;
  /** Not every candidate has the same value, so this field helps to choose */
  isDifferent: boolean;
  source: ComparedValue;
  hiddenReason?: HiddenValueReason;
  /** What an update writes, when the settings replace the source value. The candidates are compared with this one then. */
  written?: ComparedValue;
  /** Target record Id -> its value. Only has the candidates that were found. */
  candidates: Record<string, ComparedValue & { isSameAsSource: boolean }>;
}

export interface CandidateComparison {
  /** The name of the source record, or its Id when the name is masked or excluded */
  sourceName: string;
  /** The fields that say most about which candidate is the right one come first. Fields without any value are left out. */
  fields: ComparedField[];
  /** Candidates that were deleted, or that the user has no access to */
  missingIds: string[];
  /** Target record Id -> name */
  names: Record<string, string>;
}

export interface CompareCandidatesOptions {
  signal?: AbortSignal;
  /** Also finds the names of the records behind lookups that are not among the first fields, which takes more requests */
  namesAllLookups?: boolean;
}

/** More fields than this are only looked at when the first ones do not settle it */
export const COMPARED_FIELDS_SHOWN_AT_FIRST = 12;
/** Each object that lookups point at takes a describe and a query of its own */
const OBJECTS_NAMED_AT_ONCE = 4;

const AUDIT_FIELDS = ['CreatedDate', 'CreatedById', 'LastModifiedDate', 'LastModifiedById'];
const NAME_PARTS = ['FirstName', 'MiddleName', 'LastName'];
const ADDRESS_FIELD = /(Street|City|State|StateCode|PostalCode|Country|CountryCode)(__c|__pc)?$/;
/** Not values of their own (compound fields), or too large to look at */
const SKIPPED_TYPES = new Set(['address', 'location', 'base64', 'complexvalue']);

/** The order in which people recognize a record. Fields that are not listed come last. */
function getKindRank(name: string, type: string, nameField: string | null): number {
  const kinds = [
    name === nameField || NAME_PARTS.includes(name),
    type === 'email',
    type === 'phone',
    ADDRESS_FIELD.test(name),
    name === 'RecordTypeId',
    name === 'OwnerId',
    name.startsWith('Created') && AUDIT_FIELDS.includes(name),
    name.startsWith('LastModified') && AUDIT_FIELDS.includes(name),
  ];
  const rank = kinds.indexOf(true);
  return rank < 0 ? kinds.length : rank;
}

function toComparedValue(value: unknown): ComparedValue['value'] {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? value : JSON.stringify(value);
}

/** Source fields whose values must not be shown, by the settings of now and by what was done when they were stored */
async function getHiddenReasons(context: EngineContext, objectPlan: ObjectPlan): Promise<(field: string) => HiddenValueReason | undefined> {
  const { sobject, settings, masks, composedFields, candidateFields } = objectPlan;
  const stored = (await context.ledger.getRun()).extract.masked?.[sobject];
  const masked = new Set([
    ...[...masks, ...(stored?.masks ?? [])].map(({ field }) => field),
    ...Object.keys({ ...composedFields, ...stored?.composedFields }),
  ]);
  const { hidden } = await getHiddenFields(context, sobject);
  const selectable = new Set(candidateFields.map(({ source }) => source));
  return (field) => {
    if (masked.has(field)) {
      return 'masked';
    }
    // In a list of the only fields to copy, one that can never be copied is not missing because the user left it out
    const isChoosable = settings.fields.mode === 'allExcept' || selectable.has(field);
    const isExcluded = isChoosable && isFieldExcluded(settings, field);
    return isExcluded || (hidden.has(field) && (isChoosable || field === objectPlan.nameField)) ? 'excluded' : undefined;
  };
}

/** Names of the records in the source that lookups point at. One with a hidden name is left out. */
async function getSourceLabels(context: EngineContext, ids: string[]): Promise<Map<string, string>> {
  const { ledger, plan } = context;
  const labels = new Map<string, string>();
  const records = await ledger.getRecords(ids);
  const hiddenNames = new Map<string, boolean>();
  for (const { sobject, sourceId, name } of records.filter((record): record is LedgerRecord => !!record)) {
    const objectPlan = plan.objects[sobject];
    if (!hiddenNames.has(sobject)) {
      const nameField = objectPlan?.nameField;
      hiddenNames.set(sobject, !nameField || !!(await getHiddenReasons(context, objectPlan))(nameField));
    }
    if (!hiddenNames.get(sobject)) {
      labels.set(sourceId, name);
    }
  }
  const hideIdentity = createIdentityHider(context);
  for (const reference of await ledger.getReferences(ids.filter((_, i) => !records[i]))) {
    if (reference) {
      const { identity, sourceId } = await hideIdentity(reference);
      const label = identity.Name ?? identity.DeveloperName ?? identity.Username;
      if (label) {
        labels.set(sourceId, String(label));
      }
    }
  }
  return labels;
}

/** Names of the records in the target that lookups point at, with one query per object. They only make Ids readable. */
async function getTargetLabels(
  context: EngineContext,
  lookups: { referenceTo: string[]; ids: string[] }[],
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const prefixes = new Map<string, string>([
    ['005', 'User'],
    ['00G', 'Group'],
    ...Object.entries(context.targetDescribes).map(([sobject, { keyPrefix }]): [string, string] => [keyPrefix ?? '', sobject]),
  ]);
  const idsByObject = new Map<string, Set<string>>();
  lookups.forEach(({ referenceTo, ids }) =>
    ids.forEach((id) => {
      const sobject = referenceTo.length === 1 ? referenceTo[0] : prefixes.get(getKeyPrefix(id));
      if (sobject) {
        idsByObject.set(sobject, (idsByObject.get(sobject) ?? new Set()).add(id));
      }
    }),
  );
  const labels = new Map<string, string>();
  async function addLabels(sobject: string, ids: Set<string>) {
    const describe = await getDescribe(context, 'target', sobject);
    const nameField = describe && getNameField(describe);
    if (!nameField) {
      return;
    }
    const literals = Array.from(ids, (id) => quoteSoqlValue(id));
    const records = await queryIn(context.target, sobject, [nameField], 'Id', literals, signal).catch((): SfRecord[] => []);
    records.filter((record) => record[nameField]).forEach((record) => labels.set(to15(record.Id), String(record[nameField])));
  }
  const objects = Array.from(idsByObject);
  for (let i = 0; i < objects.length && !signal.aborted; i += OBJECTS_NAMED_AT_ONCE) {
    await Promise.all(objects.slice(i, i + OBJECTS_NAMED_AT_ONCE).map(([sobject, ids]) => addLabels(sobject, ids)));
  }
  return labels;
}

/**
 * Puts a record next to the target records it could be matched to. Its own values come from this device and the others
 * are read now. Nothing is stored, and what is matched does not depend on it.
 */
export async function compareCandidates(
  context: EngineContext,
  sourceId: string,
  targetIds: string[],
  { signal = context.signal, namesAllLookups = false }: CompareCandidatesOptions = {},
): Promise<CandidateComparison> {
  const [row] = await context.ledger.getRecords([sourceId]);
  const objectPlan = row && context.plan.objects[row.sobject];
  const targetDescribe = objectPlan && context.targetDescribes[row.sobject];
  if (!objectPlan || !targetDescribe) {
    throw new Error('The settings of this record are not available.');
  }
  const { sobject, settings, queryFields, constants } = objectPlan;
  const nameField = getNameField(targetDescribe);
  const sourceNames = new Map(queryFields.map((field) => [settings.fieldMap[field] ?? field, field]));
  const updates = canUpdate(settings.writeMode);
  const fixedFields = new Set(updates ? constants.map(({ target }) => target) : []);
  const isRecognizable = (name: string, type: string) => getKindRank(name, type, nameField) < getKindRank('', '', null);
  const describedFields = targetDescribe.fields.filter(
    ({ name, type }) =>
      name !== 'Id' && !SKIPPED_TYPES.has(type) && (sourceNames.has(name) || fixedFields.has(name) || isRecognizable(name, type)),
  );
  const [staged, found, getHiddenReason] = await Promise.all([
    readStagedRecords(context, sobject, [row]),
    fetchCurrentValues(
      { ...context, signal },
      sobject,
      targetIds,
      pickTargetFields(
        context,
        sobject,
        describedFields.map(({ name }) => name),
      ),
    ),
    getHiddenReasons(context, objectPlan),
  ]);
  const record = staged.get(sourceId) ?? {};
  const matchFields = new Set(getMatchFields(settings));
  const getType = getFieldTypeLookup(context, sobject);

  const fields = describedFields.map((described) => {
    const { name } = described;
    const sourceName = sourceNames.get(name) ?? name;
    const hiddenReason = getHiddenReason(sourceName) ?? (sourceName in record ? undefined : ('notRead' as const));
    return { described, name, sourceName, hiddenReason, sourceValue: hiddenReason ? null : toComparedValue(record[sourceName]) };
  });
  const lookups = fields.filter(({ described }) => described.type === 'reference');
  const sourceLookupIds = Array.from(new Set(lookups.flatMap(({ sourceValue }) => (sourceValue ? [String(sourceValue)] : []))));
  const bindings = await bindLookups(context, sourceLookupIds);
  const { payload } = transformRecord(context, objectPlan, record, bindings, { isExisting: true });

  /** The value an update writes when that is another one than the source value, or than the record its lookup leads to */
  function getReplacement({ described, name, hiddenReason, sourceValue }: (typeof fields)[number]): ComparedValue | undefined {
    if (!updates || !described.updateable || !(name in payload)) {
      return undefined;
    }
    if (hiddenReason) {
      // Only a fixed value does not say anything about the hidden one
      return fixedFields.has(name) ? { value: toComparedValue(payload[name]) } : undefined;
    }
    const binding = described.type === 'reference' ? bindings.get(String(sourceValue)) : undefined;
    const expected = binding?.kind === 'target' ? binding.id : sourceValue;
    return valuesEqual(payload[name], expected, getType(name)) ? undefined : { value: toComparedValue(payload[name]) };
  }

  function isSame({ name, sourceName, sourceValue }: (typeof fields)[number], written: ComparedValue | undefined, value: unknown): boolean {
    const type = getType(name);
    // Two blanks say nothing about whether it is the same record
    if (toComparedValue(value) === null) {
      return false;
    }
    if (written) {
      return written.value !== null && valuesEqual(written.value, value, type);
    }
    if (sourceValue === null) {
      return false;
    }
    if (type === 'reference') {
      const binding = bindings.get(String(sourceValue));
      // The source Id is kept, which is right for a sandbox made from the source org
      const isKept = valuesEqual(payload[name], sourceValue, type) && valuesEqual(sourceValue, value, type);
      return isKept || (binding?.kind === 'target' && to15(binding.id) === to15(String(value)));
    }
    return (
      valuesEqual(sourceValue, value, type) ||
      (matchFields.has(sourceName) && normalizeMatchValue(sourceValue) === normalizeMatchValue(value))
    );
  }

  const compared = fields.map((field): ComparedField => {
    const { described, name, sourceName, hiddenReason, sourceValue } = field;
    const written = getReplacement(field);
    const candidates = Object.fromEntries(
      targetIds.flatMap((targetId) => {
        const candidate = found.get(to15(targetId));
        return candidate
          ? [[targetId, { value: toComparedValue(candidate[name]), isSameAsSource: isSame(field, written, candidate[name]) }]]
          : [];
      }),
    );
    return {
      name,
      label: described.label,
      type: described.type,
      isMatchKey: settings.writeMode !== 'create' && matchFields.has(sourceName),
      isDifferent: new Set(Object.values(candidates).map(({ value }) => normalizeValue(value, described.type))).size > 1,
      source: { value: sourceValue },
      ...(hiddenReason ? { hiddenReason } : {}),
      ...(written ? { written } : {}),
      candidates,
    };
  });

  /** Only some candidates have the value of the source, then any difference, then what they were matched on */
  function getGroup({ isDifferent, isMatchKey, candidates }: ComparedField) {
    if (isDifferent) {
      return Object.values(candidates).some(({ isSameAsSource }) => isSameAsSource) ? 0 : 1;
    }
    return isMatchKey ? 2 : 3;
  }
  const hasValue = ({ source, written, candidates }: ComparedField) =>
    source.value !== null || (written?.value ?? null) !== null || Object.values(candidates).some(({ value }) => value !== null);
  const sorted = compared
    .filter(hasValue)
    .sort(
      (fieldA, fieldB) =>
        getGroup(fieldA) - getGroup(fieldB) ||
        getKindRank(fieldA.name, fieldA.type, nameField) - getKindRank(fieldB.name, fieldB.type, nameField) ||
        fieldA.label.localeCompare(fieldB.label),
    );

  const referenceTo = new Map(lookups.map(({ name, described }) => [name, described.referenceTo ?? []]));
  const namedLookups = (namesAllLookups ? sorted : sorted.slice(0, COMPARED_FIELDS_SHOWN_AT_FIRST)).filter(({ name }) =>
    referenceTo.has(name),
  );
  const [sourceLabels, targetLabels] = await Promise.all([
    getSourceLabels(context, sourceLookupIds),
    getTargetLabels(
      context,
      namedLookups.map(({ name, written, candidates }) => ({
        referenceTo: referenceTo.get(name) ?? [],
        ids: [written, ...Object.values(candidates)].flatMap((compared) => (compared?.value ? [String(compared.value)] : [])),
      })),
      signal,
    ),
  ]);
  const addLabel = <T extends ComparedValue>(comparedValue: T, label: string | undefined): T => ({
    ...comparedValue,
    ...(label ? { label } : {}),
  });
  const getTargetLabel = ({ value }: ComparedValue) => (value ? targetLabels.get(to15(String(value))) : undefined);

  return {
    sourceName: objectPlan.nameField && !getHiddenReason(objectPlan.nameField) ? row.name : sourceId,
    fields: sorted.map((field) =>
      referenceTo.has(field.name)
        ? {
            ...field,
            source: addLabel(field.source, sourceLabels.get(String(field.source.value))),
            ...(field.written ? { written: addLabel(field.written, getTargetLabel(field.written)) } : {}),
            candidates: Object.fromEntries(
              Object.entries(field.candidates).map(([targetId, candidate]) => [targetId, addLabel(candidate, getTargetLabel(candidate))]),
            ),
          }
        : field,
    ),
    missingIds: targetIds.filter((targetId) => !found.has(to15(targetId))),
    names: Object.fromEntries(
      targetIds.flatMap((targetId) => {
        const name = nameField && found.get(to15(targetId))?.[nameField];
        return name ? [[targetId, String(name)]] : [];
      }),
    ),
  };
}
