import { matchesLedgerFilter } from './adapters/memory-adapters';
import type { EngineContext } from './context';
import { BLOCKED_CODE } from './error-groups';
import { getReferencePolicy } from './recipe';
import { to15, to18 } from './soql';
import type { FieldPlan, LedgerFilter, LedgerRecord, LedgerReference, MigrationRecipe, ObjectPlan, RecordState, SfRecord } from './types';
import { BOUND_STATES } from './types';

/** What a lookup value in the source turns into */
export type Binding =
  | {
      kind: 'target';
      id: string;
      /** Set for a record of the migration itself: whether it is new in the target or was there before */
      migrated?: 'created' | 'existing';
    }
  /** The record it points at is in the migration but has not been written yet */
  | { kind: 'wait'; state: RecordState }
  /** Preview only: the record will exist by the time this one is written, but has no Id yet */
  | { kind: 'assumed'; id: string }
  /** The record it points at is in the migration and was not written (failed, blocked or skipped) */
  | { kind: 'dead'; state: string }
  /** It points outside the migration and no target record was found */
  | {
      kind: 'unresolved';
      sobject: string;
      /** The user was found, but is inactive */
      isInactive?: boolean;
    };

const ID_TOKEN = /\b[a-zA-Z0-9]{18}\b|\b[a-zA-Z0-9]{15}\b/g;
const WAITING_STATES = new Set<RecordState>(['pending', 'needsDecision', 'unknown']);
/** States a retry puts back in line, so a lookup to such a record may still be filled in later */
const RETRYABLE_STATES = new Set(['failed', 'blocked']);

const ASSUMED_PREFIX = 'new:';
/** Stands in for the Id of a record a preview expects to be created. Never part of a query. */
export const getAssumedId = (sourceId: string) => `${ASSUMED_PREFIX}${sourceId}`;
export const getAssumedSourceId = (assumedId: string) => assumedId.slice(ASSUMED_PREFIX.length);
export const isAssumedId = (value: unknown) => typeof value === 'string' && value.startsWith(ASSUMED_PREFIX);

/** Only used for record owners. Other user fields that get a fallback are not a change of ownership. */
const OWNER_REPLACED = 'replaced with the';
export const isOwnerReplacedNote = (note: string) => note.includes(OWNER_REPLACED);
/** Ends the note of every lookup that is left out: blank on a new record, unchanged on an existing one */
const NOT_COPIED = ', not copied';
export const isLookupNotCopiedNote = (note: string) => note.endsWith(NOT_COPIED);
const PARENT_KEPT = ': stays under its current parent, which cannot be changed';
export const isParentKeptNote = (note: string) => note.endsWith(PARENT_KEPT);
export const parentKeptNote = (fieldName: string) => `${fieldName}${PARENT_KEPT}`;
export const unwrittenParentNote = (fieldName: string) => `${fieldName}: the related record was not written${NOT_COPIED}`;

/** A new record without an owner is given to the running user by Salesforce, so its owner is replaced, not left out */
export function noteDefaultOwner({ fields }: ObjectPlan, notes: string[]): string[] {
  const owner = fields.find(({ target }) => target === 'OwnerId')?.source;
  return notes.map((note) =>
    owner && note.startsWith(`${owner}: `) && isLookupNotCopiedNote(note)
      ? `${note.slice(0, -NOT_COPIED.length)}, ${OWNER_REPLACED} user running the migration`
      : note,
  );
}

const STATE_LABELS: Partial<Record<string, string>> = {
  needsDecision: 'needs decision',
  unknown: 'outcome unknown',
  undoFailed: 'undo failed',
};
const getStateLabel = (state: string) => STATE_LABELS[state] ?? state;

/** What a preview expects to become of records it has already looked at, keyed by source Id */
export type PredictedBindings = Map<string, Binding>;

/** Whether lookups to this outside record are written with the target record that was found for it */
export function isUsableReference({ targetId, state, sobject }: LedgerReference, { users }: MigrationRecipe): boolean {
  return !!targetId && (state === 'resolved' || (state === 'inactive' && sobject === 'User' && users.onInactive === 'keep'));
}

/**
 * Late binding: works out, at the moment a record is about to be written, what each of its lookup values points at
 * in the target. This one rule gives correct ordering, circular references, failed-parent handling and retries.
 */
export async function bindLookups(
  context: EngineContext,
  sourceIds: string[],
  predicted?: PredictedBindings,
): Promise<Map<string, Binding>> {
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
      output.set(id, { kind: 'target', id: record.targetId, migrated: record.state === 'created' ? 'created' : 'existing' });
    } else if (predicted && (WAITING_STATES.has(record.state) || RETRYABLE_STATES.has(record.state))) {
      // Not looked at yet: a record of the same object or of a cycle, which the run writes or patches later
      output.set(id, predicted.get(id) ?? { kind: 'assumed', id: getAssumedId(id) });
    } else if (WAITING_STATES.has(record.state)) {
      output.set(id, { kind: 'wait', state: record.state });
    } else {
      output.set(id, { kind: 'dead', state: record.state });
    }
  });
  const references = await context.ledger.getReferences(notRecords);
  notRecords.forEach((id, i) => {
    const reference = references[i];
    const sobject = reference?.sobject ?? context.plan.keyPrefixes[id.slice(0, 3)] ?? 'Unknown';
    output.set(
      id,
      reference && isUsableReference(reference, context.recipe)
        ? { kind: 'target', id: reference.targetId as string }
        : { kind: 'unresolved', sobject, ...(reference?.state === 'inactive' ? { isInactive: true } : {}) },
    );
  });
  return output;
}

/** Every Id a set of staged records refers to, including Ids inside text fields that are set to be remapped */
export function collectLookupValues(objectPlan: ObjectPlan, records: SfRecord[]): string[] {
  const values = new Set<string>();
  const lookupFields = [
    ...objectPlan.fields.filter(({ role }) => role !== 'value'),
    // The lookup a record was reached through decides whether it is written, even when the lookup itself is not copied
    ...objectPlan.scopeLookups.map((source) => ({ source })),
  ];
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
        (record[fieldName].match(ID_TOKEN) ?? []).forEach((token: string) => values.add(to18(token)));
      }
    });
  });
  return Array.from(values);
}

interface BlockedReason {
  by: string;
  message: string;
  /** Held back by another record of the migration, or by a lookup that was not found in the target */
  code: typeof BLOCKED_CODE | 'LOOKUP_NOT_FOUND';
}

export interface TransformResult {
  /** Target field name -> value. Null means "clear the field" and is only sent on update. */
  payload: SfRecord;
  /**
   * What identifies a value of the payload when the value itself depends on how far the run has got: a lookup to a
   * record the run creates has no Id yet on the review and has one when it is written. Only holds such fields.
   */
  stableValues: SfRecord;
  pendingPatch: string[];
  droppedLookups: string[];
  /** A user or queue was not found. What is written instead is only for new records: an existing one keeps what it has. */
  usesFallback?: boolean;
  /** Set when the record cannot be written */
  blocked?: BlockedReason;
}

function isEmpty(value: unknown) {
  return value === null || value === undefined || value === '';
}

/**
 * A record that was only included because of a parent has no place in the target without it. Held back when every
 * parent it was reached through was not written, or is waiting for the user to decide.
 */
function findLostScopeParent(objectPlan: ObjectPlan, record: SfRecord, bindings: Map<string, Binding>) {
  const getLabel = (fieldName: string) => objectPlan.candidateFields.find(({ source }) => source === fieldName)?.label ?? fieldName;
  let lost: BlockedReason | null = null;
  for (const fieldName of objectPlan.scopeLookups) {
    const value = record[fieldName];
    const binding = typeof value === 'string' ? bindings.get(value) : undefined;
    if (!binding || binding.kind === 'unresolved') {
      continue;
    }
    const state = binding.kind === 'dead' || (binding.kind === 'wait' && binding.state !== 'pending') ? binding.state : null;
    if (!state) {
      return null;
    }
    lost ??= {
      by: value,
      code: BLOCKED_CODE,
      message: `Parent record was not written: ${getStateLabel(state)} (${getLabel(fieldName)})`,
    };
  }
  return lost;
}

/**
 * Turns one staged source record into the values written to the target. Pure given the bindings.
 * `onlyFields` limits the output to some source fields, which is how the patch pass fills in deferred lookups.
 * With `isExisting` the record is in the target already.
 */
export function transformRecord(
  context: Pick<EngineContext, 'recipe' | 'targetInfo' | 'plan' | 'targetDescribes'>,
  objectPlan: ObjectPlan,
  record: SfRecord,
  bindings: Map<string, Binding>,
  { onlyFields, isExisting = false }: { onlyFields?: string[]; isExisting?: boolean } = {},
): TransformResult {
  const { settings } = objectPlan;
  const result: TransformResult = { payload: {}, stableValues: {}, pendingPatch: [], droppedLookups: [] };
  const block = (by: string, message: string, code: BlockedReason['code'] = BLOCKED_CODE) => {
    result.blocked = result.blocked ?? { by, message, code };
  };
  const blockNotFound = (by: string, message: string) => block(by, message, 'LOOKUP_NOT_FOUND');

  const bindLookup = (field: FieldPlan, value: string) => {
    const binding = bindings.get(value) ?? { kind: 'unresolved', sobject: 'Unknown' };
    const isOwner = field.target === 'OwnerId';
    if (binding.kind === 'target') {
      result.payload[field.target] = binding.id;
      if (binding.migrated === 'created') {
        result.stableValues[field.target] = getAssumedId(value);
      }
    } else if (binding.kind === 'wait' || binding.kind === 'assumed') {
      if (field.deferrable) {
        result.pendingPatch.push(field.source);
      } else if (binding.kind === 'assumed') {
        result.payload[field.target] = binding.id;
      } else {
        block(value, `Required related record was not written: ${getStateLabel(binding.state)} (${field.label})`);
      }
    } else if (binding.kind === 'dead') {
      if (field.required) {
        block(value, `Required related record was not written: ${getStateLabel(binding.state)} (${field.label})`);
      } else if (field.deferrable && RETRYABLE_STATES.has(binding.state)) {
        // Left empty for now and reported by the patch pass, which fills it in once a retry writes the parent
        result.pendingPatch.push(field.source);
      } else {
        result.droppedLookups.push(`${field.source}: the related record was not written (${getStateLabel(binding.state)})${NOT_COPIED}`);
      }
    } else if (binding.sobject === 'User') {
      const { onUnresolved, fixedTargetId } = context.recipe.users;
      const problem = binding.isInactive ? 'user is inactive' : 'user not found';
      const blockProblem = binding.isInactive ? 'User is inactive' : 'User not found';
      if (onUnresolved === 'block') {
        blockNotFound(value, `${blockProblem} in the target org (${field.label})`);
        return;
      }
      result.usesFallback = true;
      if (isExisting) {
        result.droppedLookups.push(`${field.source}: ${problem}${NOT_COPIED}`);
      } else if (onUnresolved === 'fixed' && !fixedTargetId) {
        blockNotFound(value, `${blockProblem}, and no fallback user is selected (${field.label})`);
      } else if (onUnresolved === 'fixed') {
        result.payload[field.target] = fixedTargetId;
        result.droppedLookups.push(`${field.source}: ${problem}, ${isOwner ? OWNER_REPLACED : 'set to the'} fallback user`);
      } else if (onUnresolved === 'runningUser' && (isOwner || field.required)) {
        result.payload[field.target] = context.targetInfo.userId;
        result.droppedLookups.push(`${field.source}: ${problem}, ${isOwner ? OWNER_REPLACED : 'set to the'} user running the migration`);
      } else if (field.required) {
        blockNotFound(value, `${blockProblem}, and the field is required (${field.label})`);
      } else {
        result.droppedLookups.push(`${field.source}: ${problem}${NOT_COPIED}`);
      }
    } else if (field.role === 'recordType') {
      const { onUnresolved, fixedTargetId } = getReferencePolicy(context.recipe, 'RecordType');
      const isUsable = context.targetDescribes[objectPlan.sobject]?.recordTypeInfos?.some(
        ({ recordTypeId, available }) => available && recordTypeId === fixedTargetId,
      );
      result.usesFallback ||= onUnresolved !== 'block';
      if (onUnresolved === 'block') {
        blockNotFound(value, 'Record type not found in the target org');
      } else if (isExisting) {
        result.droppedLookups.push(`${field.source}: record type not found${NOT_COPIED}`);
      } else if (onUnresolved === 'fixed' && !fixedTargetId) {
        blockNotFound(value, 'Record type not found, and no fallback record type is selected');
      } else if (onUnresolved === 'fixed' && isUsable) {
        // A record type belongs to one object, so the chosen one only applies where it exists
        result.payload[field.target] = fixedTargetId;
        result.droppedLookups.push(`${field.source}: record type not found, set to the fallback record type`);
      } else {
        result.droppedLookups.push(`${field.source}: record type not found, set to the default record type`);
      }
    } else {
      const policy = getReferencePolicy(context.recipe, binding.sobject);
      const notFound = `${binding.sobject === 'Unknown' ? 'Record' : binding.sobject === 'Group' && isOwner ? 'Queue' : binding.sobject} not found`;
      const isFallback = binding.sobject === 'Group' && policy.onUnresolved !== 'block';
      result.usesFallback ||= isFallback;
      if (isFallback && isExisting) {
        result.droppedLookups.push(`${field.source}: ${notFound}${NOT_COPIED}`);
      } else if (policy.onUnresolved === 'fixed' && !policy.fixedTargetId) {
        blockNotFound(value, `${notFound}, and no fallback record is selected (${field.label})`);
      } else if (policy.onUnresolved === 'fixed') {
        result.payload[field.target] = policy.fixedTargetId;
        result.droppedLookups.push(`${field.source}: ${notFound}, ${isOwner ? OWNER_REPLACED : 'set to the'} fallback record`);
      } else if (policy.onUnresolved === 'keep') {
        result.payload[field.target] = value;
      } else if (policy.onUnresolved === 'block' || field.required) {
        blockNotFound(value, `${notFound} in the target org (${field.label})`);
      } else {
        result.droppedLookups.push(`${field.source}: ${notFound}${NOT_COPIED}`);
      }
    }
  };

  objectPlan.fields.forEach((field) => {
    if (onlyFields && !onlyFields.includes(field.source)) {
      return;
    }
    let value = record[field.source];
    if (isEmpty(value)) {
      if (settings.blanks === 'clear' && field.clearable) {
        result.payload[field.target] = null;
      }
      return;
    }
    if (field.role !== 'value') {
      bindLookup(field, String(value));
      return;
    }
    const valueMap = settings.valueMap[field.source];
    if (valueMap && typeof value === 'string') {
      const mapValue = (item: string) => (Object.hasOwn(valueMap, item) ? valueMap[item] : item);
      value =
        field.type === 'multipicklist' ? Array.from(new Set(value.split(';').map(mapValue).filter(Boolean))).join(';') : mapValue(value);
      if (value === '') {
        // Replaced with blank. As an empty text the Bulk API would leave the field of an existing record as it is.
        result.payload[field.target] = null;
        return;
      }
    }
    if (settings.remapIdsInFields.includes(field.source) && typeof value === 'string') {
      // Whether a record of the migration is there yet decides if its Id is replaced, so it counts as the source Id
      result.stableValues[field.target] = value.replace(ID_TOKEN, (token) => {
        const binding = bindings.get(to18(token));
        return binding?.kind === 'target' && !binding.migrated ? binding.id.slice(0, token.length) : token;
      });
      value = value.replace(ID_TOKEN, (token) => {
        const binding = bindings.get(to18(token));
        if (binding?.kind === 'wait' || binding?.kind === 'dead') {
          result.droppedLookups.push(`${field.source}: contains the Id of a record that was not written, which was kept`);
        }
        return binding?.kind === 'target' ? binding.id.slice(0, token.length) : token;
      });
    }
    result.payload[field.target] = value;
  });

  if (!onlyFields) {
    objectPlan.constants.forEach(({ target, value }) => {
      result.payload[target] = value;
    });
    const lostParent = findLostScopeParent(objectPlan, record, bindings);
    if (lostParent) {
      block(lostParent.by, lostParent.message);
    }
  }
  result.droppedLookups = Array.from(new Set(result.droppedLookups));
  return result;
}

const NUMERIC_TYPES = new Set(['int', 'double', 'long', 'currency', 'percent']);

/** The form in which two values Salesforce would store the same way are the same text. Null for blank. */
export function normalizeValue(value: unknown, fieldType: string): string | null {
  if (isEmpty(value)) {
    return null;
  }
  if (NUMERIC_TYPES.has(fieldType)) {
    // Text that is no number stays as it is, so it is only the same as itself
    return Number.isNaN(Number(value)) ? String(value) : String(Number(value));
  }
  switch (fieldType) {
    case 'boolean':
      return String(value);
    case 'datetime': {
      const time = Date.parse(String(value));
      return Number.isNaN(time) ? String(value) : String(time);
    }
    case 'multipicklist':
      return String(value).split(';').sort().join(';');
    case 'reference':
    case 'id':
      return isAssumedId(value) ? String(value) : to15(String(value));
    default:
      // Salesforce drops trailing whitespace and stores line breaks as \r\n
      return String(value).replace(/\r\n/g, '\n').trimEnd();
  }
}

/** Compares a value about to be written with the value the target record has now */
export function valuesEqual(next: unknown, current: unknown, fieldType: string): boolean {
  return normalizeValue(next, fieldType) === normalizeValue(current, fieldType);
}

const PAGE_SIZE = 2000;

/** In the order the records are stored, which `readStagedRecords` needs to unpack each chunk only once */
export const byChunk = (rowA: Pick<LedgerRecord, 'chunk'>, rowB: Pick<LedgerRecord, 'chunk'>) => rowA.chunk - rowB.chunk;

/**
 * Like `iterateRecords`, but in the order the records are stored. The ledger goes through them by Id, which has nothing
 * to do with the order they were read in: every page would need values from almost every chunk. What an update stored
 * about a record is in this order too, because records are written in it.
 */
export async function forEachPageByChunk(
  { ledger }: Pick<EngineContext, 'ledger'>,
  filter: LedgerFilter,
  onPage: (rows: LedgerRecord[]) => Promise<void>,
  pageSize = PAGE_SIZE,
): Promise<void> {
  const positions: Pick<LedgerRecord, 'sourceId' | 'chunk'>[] = [];
  await ledger.iterateRecords(
    filter,
    async (rows) => {
      rows.forEach(({ sourceId, chunk }) => positions.push({ sourceId, chunk }));
    },
    pageSize,
  );
  positions.sort(byChunk);
  for (let i = 0; i < positions.length; i += pageSize) {
    const rows = await ledger.getRecords(positions.slice(i, i + pageSize).map(({ sourceId }) => sourceId));
    // The callback may have changed records of a later page
    const matching = rows.filter((row): row is LedgerRecord => !!row && matchesLedgerFilter(row, filter));
    if (matching.length) {
      await onPage(matching);
    }
  }
}

/** Reads the staged values of ledger rows, one staging chunk at a time */
export async function readStagedRecords(context: EngineContext, sobject: string, rows: LedgerRecord[]): Promise<Map<string, SfRecord>> {
  const output = new Map<string, SfRecord>();
  const rowsByChunk = new Map<number, LedgerRecord[]>();
  rows.forEach((row) => rowsByChunk.set(row.chunk, [...(rowsByChunk.get(row.chunk) ?? []), row]));
  for (const [chunk, chunkRows] of rowsByChunk) {
    const records = await context.staging.readChunk('source', sobject, chunk);
    chunkRows.forEach((row) => {
      if (records[row.row]) {
        output.set(row.sourceId, records[row.row]);
      }
    });
  }
  return output;
}
