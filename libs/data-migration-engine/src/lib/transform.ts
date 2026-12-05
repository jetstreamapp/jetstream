import type { EngineContext } from './context';
import { getReferencePolicy } from './recipe';
import type { FieldPlan, LedgerRecord, ObjectPlan, SfRecord } from './types';
import { BOUND_STATES } from './types';

/** What a lookup value in the source turns into */
export type Binding =
  | { kind: 'target'; id: string }
  /** The record it points at is in the migration but has not been written yet */
  | { kind: 'wait' }
  /** The record it points at is in the migration and was not written (failed, blocked or skipped) */
  | { kind: 'dead'; state: string }
  /** It points outside the migration and no target record was found */
  | { kind: 'unresolved'; sobject: string };

const ID_TOKEN = /\b[a-zA-Z0-9]{18}\b|\b[a-zA-Z0-9]{15}\b/g;
const WAITING_STATES = new Set(['pending', 'needsDecision', 'unknown']);
/** States a retry puts back in line, so a lookup to such a record may still be filled in later */
const RETRYABLE_STATES = new Set(['failed', 'blocked']);

/**
 * Late binding: works out, at the moment a record is about to be written, what each of its lookup values points at
 * in the target. This one rule gives correct ordering, circular references, failed-parent handling and retries.
 */
export async function bindLookups(context: EngineContext, sourceIds: string[]): Promise<Map<string, Binding>> {
  const output = new Map<string, Binding>();
  const ids = Array.from(new Set(sourceIds));
  if (!ids.length) {
    return output;
  }
  const records = await context.ledger.getRecords(ids);
  const notRecords: string[] = [];
  ids.forEach((id, i) => {
    const record = records[i];
    if (!record) {
      notRecords.push(id);
    } else if (record.targetId && BOUND_STATES.includes(record.state)) {
      output.set(id, { kind: 'target', id: record.targetId });
    } else if (WAITING_STATES.has(record.state)) {
      output.set(id, { kind: 'wait' });
    } else {
      output.set(id, { kind: 'dead', state: record.state });
    }
  });
  const references = await context.ledger.getReferences(notRecords);
  notRecords.forEach((id, i) => {
    const reference = references[i];
    const sobject = reference?.sobject ?? context.plan.keyPrefixes[id.slice(0, 3)] ?? 'Unknown';
    const usable =
      reference?.targetId &&
      (reference.state === 'resolved' ||
        (reference.state === 'inactive' && sobject === 'User' && context.recipe.users.onInactive === 'keep'));
    output.set(id, usable ? { kind: 'target', id: reference.targetId as string } : { kind: 'unresolved', sobject });
  });
  return output;
}

/** Every Id a set of staged records refers to, including Ids inside text fields that are set to be remapped */
export function collectLookupValues(objectPlan: ObjectPlan, records: SfRecord[]): string[] {
  const values = new Set<string>();
  const lookupFields = objectPlan.fields.filter(({ role }) => role !== 'value');
  const remapFields = objectPlan.settings.remapIdsInFields;
  records.forEach((record) => {
    lookupFields.forEach(({ source }) => {
      // Any text counts, not only real Ids: rows added to a package by hand refer to each other with made-up Ids
      if (typeof record[source] === 'string' && record[source]) {
        values.add(record[source]);
      }
    });
    remapFields.forEach((fieldName) => {
      if (typeof record[fieldName] === 'string') {
        (record[fieldName].match(ID_TOKEN) ?? []).forEach((token: string) => values.add(token));
      }
    });
  });
  return Array.from(values);
}

export interface TransformResult {
  /** Target field name -> value. Null means "clear the field" and is only sent on update. */
  payload: SfRecord;
  pendingPatch: string[];
  droppedLookups: string[];
  /** Set when the record cannot be written */
  blocked?: { by: string; message: string };
}

function isEmpty(value: unknown) {
  return value === null || value === undefined || value === '';
}

/**
 * Turns one staged source record into the values written to the target. Pure given the bindings.
 * `onlyFields` limits the output to some source fields, which is how the patch pass fills in deferred lookups.
 */
export function transformRecord(
  context: Pick<EngineContext, 'recipe' | 'targetInfo' | 'plan'>,
  objectPlan: ObjectPlan,
  record: SfRecord,
  bindings: Map<string, Binding>,
  onlyFields?: string[],
): TransformResult {
  const { settings } = objectPlan;
  const result: TransformResult = { payload: {}, pendingPatch: [], droppedLookups: [] };
  const block = (by: string, message: string) => {
    result.blocked = result.blocked ?? { by, message };
  };

  const bindLookup = (field: FieldPlan, value: string) => {
    const binding = bindings.get(value) ?? { kind: 'unresolved', sobject: 'Unknown' };
    if (binding.kind === 'target') {
      result.payload[field.target] = binding.id;
    } else if (binding.kind === 'wait') {
      if (field.deferrable) {
        result.pendingPatch.push(field.source);
      } else {
        block(value, `${field.label} points at a record that has not been written yet, and it cannot be left empty`);
      }
    } else if (binding.kind === 'dead') {
      if (field.required) {
        block(value, `${field.label} points at a record that was not written (${binding.state})`);
      } else if (field.deferrable && RETRYABLE_STATES.has(binding.state)) {
        // Left empty for now and reported by the patch pass, which fills it in once a retry writes the parent
        result.pendingPatch.push(field.source);
      } else {
        result.droppedLookups.push(`${field.source}: the record it points at was not written (${binding.state})`);
      }
    } else if (binding.sobject === 'User') {
      const { onUnresolved, fixedTargetId } = context.recipe.users;
      if (onUnresolved === 'block') {
        block(value, `${field.label} points at a user that was not found in the target org`);
      } else if (onUnresolved === 'fixed' && fixedTargetId) {
        result.payload[field.target] = fixedTargetId;
        result.droppedLookups.push(`${field.source}: user not found, replaced with the fallback user`);
      } else if (onUnresolved === 'runningUser' && (field.source === 'OwnerId' || field.required)) {
        result.payload[field.target] = context.targetInfo.userId;
        result.droppedLookups.push(`${field.source}: user not found, replaced with the user running the migration`);
      } else {
        result.droppedLookups.push(`${field.source}: user not found in the target org`);
      }
    } else if (field.role === 'recordType') {
      result.droppedLookups.push(`${field.source}: record type not found, the target default is used`);
    } else {
      const policy = getReferencePolicy(context.recipe, binding.sobject);
      if (policy.onUnresolved === 'fixed' && policy.fixedTargetId) {
        result.payload[field.target] = policy.fixedTargetId;
      } else if (policy.onUnresolved === 'keep') {
        result.payload[field.target] = value;
      } else if (policy.onUnresolved === 'block' || field.required) {
        block(value, `${field.label} points at a ${binding.sobject} record that was not found in the target org`);
      } else {
        result.droppedLookups.push(`${field.source}: ${binding.sobject} record not found in the target org`);
      }
    }
  };

  objectPlan.fields.forEach((field) => {
    if (onlyFields && !onlyFields.includes(field.source)) {
      return;
    }
    let value = record[field.source];
    if (isEmpty(value)) {
      if (settings.blanks === 'clear') {
        result.payload[field.target] = null;
      }
      return;
    }
    if (field.role !== 'value') {
      bindLookup(field, String(value));
      return;
    }
    const valueMap = settings.valueMap[field.source];
    if (valueMap && typeof value === 'string' && value in valueMap) {
      value = valueMap[value];
    }
    if (settings.remapIdsInFields.includes(field.source) && typeof value === 'string') {
      value = value.replace(ID_TOKEN, (token) => {
        const binding = bindings.get(token);
        return binding?.kind === 'target' ? binding.id : token;
      });
    }
    result.payload[field.target] = value;
  });

  if (!onlyFields) {
    Object.entries(settings.constants).forEach(([fieldName, value]) => {
      result.payload[fieldName] = value;
    });
  }
  return result;
}

const NUMERIC_TYPES = new Set(['int', 'double', 'long', 'currency', 'percent']);

/** Compares a value about to be written with the value the target record has now */
export function valuesEqual(next: unknown, current: unknown, fieldType: string): boolean {
  if (isEmpty(next) || isEmpty(current)) {
    return isEmpty(next) && isEmpty(current);
  }
  if (NUMERIC_TYPES.has(fieldType)) {
    return Number(next) === Number(current);
  }
  if (fieldType === 'boolean') {
    return String(next) === String(current);
  }
  if (fieldType === 'datetime') {
    return Date.parse(String(next)) === Date.parse(String(current));
  }
  if (fieldType === 'multipicklist') {
    return String(next).split(';').sort().join(';') === String(current).split(';').sort().join(';');
  }
  if (fieldType === 'reference' || fieldType === 'id') {
    return String(next).slice(0, 15) === String(current).slice(0, 15);
  }
  // Salesforce drops trailing whitespace and stores line breaks as \r\n
  const normalize = (value: unknown) => String(value).replace(/\r\n/g, '\n').trimEnd();
  return normalize(next) === normalize(current);
}

/** Reads the staged values of ledger rows, one staging chunk at a time */
export async function readStagedRecords(context: EngineContext, sobject: string, rows: LedgerRecord[]): Promise<Map<string, SfRecord>> {
  const output = new Map<string, SfRecord>();
  const byChunk = new Map<number, LedgerRecord[]>();
  rows.forEach((row) => byChunk.set(row.chunk, [...(byChunk.get(row.chunk) ?? []), row]));
  for (const [chunk, chunkRows] of byChunk) {
    const records = await context.staging.readChunk('source', sobject, chunk);
    chunkRows.forEach((row) => {
      if (records[row.row]) {
        output.set(row.sourceId, records[row.row]);
      }
    });
  }
  return output;
}
