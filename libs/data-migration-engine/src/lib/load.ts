import type { EngineContext } from './context';
import { checkpoint } from './context';
import { toCsv } from './csv';
import { fetchBeforeImages, findMatches } from './match';
import { to15 } from './soql';
import type { Binding } from './transform';
import { bindLookups, collectLookupValues, readStagedRecords, transformRecord, valuesEqual } from './transform';
import type { CollectionResult, FieldPlan, LedgerBatch, LedgerRecord, ObjectPlan, RecordError, RecordState, SfRecord } from './types';
import { LOADABLE_STATES, MigrationPausedError } from './types';

const PREPARE_GROUP_SIZE = 200;
const MAX_COLLECTION_BODY_CHARS = 6_000_000;
const MAX_BULK_BODY_CHARS = 9_000_000;
const MAX_CONSECUTIVE_REQUEST_FAILURES = 5;
const MAX_ROUNDS_PER_OBJECT = 6;
const MAX_ROW_ATTEMPTS = 4;
const RECONCILE_SKEW_MS = 10 * 60 * 1000;
const RECONCILE_MAX_CANDIDATES = 20_000;
const MAX_FINGERPRINT_FIELDS = 12;
const FINGERPRINT_TYPES = new Set([
  'string',
  'picklist',
  'email',
  'phone',
  'url',
  'int',
  'double',
  'currency',
  'percent',
  'boolean',
  'date',
  'textarea',
]);
/** Row errors that are worth sending again as they are */
const TRANSIENT_ROW_ERRORS = new Set(['UNABLE_TO_LOCK_ROW', 'SERVER_UNAVAILABLE', 'QUERY_TIMEOUT']);
/** Request errors that will not go away by trying again right now */
const LIMIT_ERRORS = new Set(['REQUEST_LIMIT_EXCEEDED', 'STORAGE_LIMIT_EXCEEDED']);

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

let batchCounter = 0;
function newBatchId() {
  return `${Date.now().toString(36)}-${(batchCounter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

type RowPatch = Partial<LedgerRecord>;

interface WriteItem {
  kind: 'insert' | 'update';
  row: LedgerRecord;
  payload: SfRecord;
  /** Written to the ledger before the request is sent, so a lost response can be reconciled */
  patch: RowPatch;
  before?: SfRecord;
}

interface SettleItem {
  kind: 'settle';
  row: LedgerRecord;
  patch: RowPatch;
}

export type PreparedRow = WriteItem | SettleItem;

interface PassState {
  consecutiveFailures: number;
  needsAnotherRound: boolean;
  bulkJobs: Partial<Record<'insert' | 'update' | 'delete', string>>;
  beforeChunk: number | null;
  done: number;
  total: number;
}

function firstError(result: CollectionResult): RecordError {
  const [first] = result.errors;
  return first
    ? { code: first.code, message: result.errors.map(({ message }) => message).join('; '), fields: first.fields }
    : { code: 'UNKNOWN', message: 'Salesforce did not give a reason' };
}

function pickTarget(targets: SfRecord[], rule: 'mostRecentlyModified' | 'oldest') {
  const sorted = [...targets].sort((targetA, targetB) =>
    rule === 'mostRecentlyModified'
      ? String(targetB.LastModifiedDate).localeCompare(String(targetA.LastModifiedDate))
      : String(targetA.CreatedDate).localeCompare(String(targetB.CreatedDate)),
  );
  return sorted[0];
}

/**
 * Decides what happens to each record of a group: insert, update, or settle without writing (blocked, unchanged,
 * linked, skipped, needs a decision). `optimistic` assumes every record still waiting to be written will be, which
 * is what a preview needs.
 */
export async function prepareRows(
  context: EngineContext,
  objectPlan: ObjectPlan,
  rows: LedgerRecord[],
  staged: Map<string, SfRecord>,
  optimistic = false,
  /** Target record -> the source record bound to it. Shared by every group of an object pass, see `collectClaimedTargets`. */
  claimed = new Map<string, string>(),
): Promise<PreparedRow[]> {
  const { settings, sobject } = objectPlan;
  const output: PreparedRow[] = [];
  const records = rows.map((row) => staged.get(row.sourceId)).filter((record): record is SfRecord => !!record);
  const bindings: Map<string, Binding> = await bindLookups(context, collectLookupValues(objectPlan, records));
  if (optimistic) {
    bindings.forEach((binding, id) => {
      if (binding.kind === 'wait') {
        bindings.set(id, { kind: 'target', id });
      }
    });
  }
  const fieldsByTarget = new Map<string, FieldPlan>(objectPlan.fields.map((field) => [field.target, field]));
  const canWrite = (fieldName: string, kind: 'insert' | 'update') => {
    const field = fieldsByTarget.get(fieldName);
    return !field || (kind === 'insert' ? field.createable : field.updateable);
  };

  const candidates: { row: LedgerRecord; payload: SfRecord; patch: RowPatch }[] = [];
  rows.forEach((row) => {
    const record = staged.get(row.sourceId);
    if (!record) {
      output.push({
        kind: 'settle',
        row,
        patch: { state: 'failed', error: { code: 'STAGED_DATA_MISSING', message: 'The staged copy of this record could not be read' } },
      });
      return;
    }
    if (row.decision?.kind === 'skip') {
      output.push({ kind: 'settle', row, patch: { state: 'skipped', error: undefined } });
      return;
    }
    const { payload, pendingPatch, droppedLookups, blocked } = transformRecord(context, objectPlan, record, bindings);
    if (blocked) {
      output.push({
        kind: 'settle',
        row,
        patch: { state: 'blocked', blockedBy: blocked.by, error: { code: 'BLOCKED', message: blocked.message } },
      });
      return;
    }
    candidates.push({ row, payload, patch: { pendingPatch, droppedLookups, error: undefined, blockedBy: undefined } });
  });

  const toInsert = (candidate: (typeof candidates)[number]): WriteItem => {
    const payload: SfRecord = {};
    Object.entries(candidate.payload).forEach(([fieldName, value]) => {
      if (value !== null && canWrite(fieldName, 'insert')) {
        payload[fieldName] = value;
      }
    });
    return { kind: 'insert', row: candidate.row, payload, patch: { ...candidate.patch, action: 'insert', targetId: null } };
  };

  // "Always create" has nothing to match, unless the user pointed a record at an existing one (after an unknown outcome)
  const isCreateOnly = settings.writeMode === 'create';
  if (isCreateOnly && !candidates.some(({ row }) => row.decision?.kind === 'target')) {
    candidates.forEach((candidate) => output.push(toInsert(candidate)));
    return output;
  }

  const decided = candidates.filter(({ row }) => row.decision);
  const undecided = candidates.filter(({ row }) => !row.decision);
  const matches: Awaited<ReturnType<typeof findMatches>> = isCreateOnly
    ? new Map()
    : await findMatches(
        context,
        objectPlan,
        undecided.map(({ row, payload }) => ({ sourceId: row.sourceId, payload })),
      );

  /** candidate -> the target record it will update or link to */
  const bound: { candidate: (typeof candidates)[number]; targetId: string; matchedBy: string }[] = [];
  const settle = (candidate: (typeof candidates)[number], patch: RowPatch) => output.push({ kind: 'settle', row: candidate.row, patch });

  decided.forEach((candidate) => {
    const decision = candidate.row.decision;
    if (decision?.kind === 'target') {
      bound.push({ candidate, targetId: decision.targetId, matchedBy: 'Chosen by you' });
      claimed.set(to15(decision.targetId), candidate.row.sourceId);
    } else {
      output.push(toInsert(candidate));
    }
  });

  // Linking writes nothing, so any number of source records may share a target. Only updates need a target each.
  const linksOnly = settings.writeMode === 'useExisting' || settings.writeMode === 'insertIfAbsent';
  const picks: { candidate: (typeof candidates)[number]; match: NonNullable<ReturnType<typeof matches.get>>; target?: SfRecord }[] = [];
  undecided.forEach((candidate) => {
    const match = matches.get(candidate.row.sourceId);
    if (!match) {
      if (isCreateOnly || settings.writeMode === 'upsert' || settings.writeMode === 'insertIfAbsent') {
        output.push(toInsert(candidate));
      } else {
        settle(candidate, { state: 'skipped', error: { code: 'NO_MATCH', message: 'No matching record was found in the target org' } });
      }
      return;
    }
    let target: SfRecord | undefined = match.targets[0];
    if (match.targets.length > 1) {
      if (settings.onAmbiguous === 'createNew') {
        output.push(toInsert(candidate));
        return;
      }
      if (settings.onAmbiguous === 'skip') {
        settle(candidate, {
          state: 'skipped',
          error: { code: 'AMBIGUOUS_MATCH', message: `${match.targets.length} records in the target org match` },
        });
        return;
      }
      target = settings.onAmbiguous === 'ask' ? undefined : pickTarget(match.targets, settings.onAmbiguous);
    }
    picks.push({ candidate, match, target });
  });

  const pickCounts = new Map<string, number>();
  picks.forEach(({ target }) => {
    if (target) {
      pickCounts.set(to15(target.Id), (pickCounts.get(to15(target.Id)) ?? 0) + 1);
    }
  });
  picks.forEach(({ candidate, match, target: picked }) => {
    let target = picked;
    const claimedBy = target ? claimed.get(to15(target.Id)) : undefined;
    const isShared =
      !!target && !linksOnly && ((!!claimedBy && claimedBy !== candidate.row.sourceId) || (pickCounts.get(to15(target.Id)) ?? 0) > 1);
    if (isShared) {
      // Several source records found the same target record. Writing them all would leave only the last one's
      // values, so none of them is written until the user says which one it is.
      if (settings.onAmbiguous === 'createNew') {
        output.push(toInsert(candidate));
        return;
      }
      if (settings.onAmbiguous === 'skip') {
        settle(candidate, {
          state: 'skipped',
          error: { code: 'SHARED_MATCH', message: 'Another record in this migration matched the same target record' },
        });
        return;
      }
      target = undefined;
    }
    if (!target) {
      settle(candidate, {
        state: 'needsDecision',
        candidateTargetIds: match.targets.map(({ Id }) => Id).slice(0, 20),
        matchedBy: match.matchedBy,
        error: { code: 'NEEDS_DECISION', message: 'More than one record could be the match. Choose which one to use.' },
      });
      return;
    }
    if (!linksOnly) {
      claimed.set(to15(target.Id), candidate.row.sourceId);
    }
    bound.push({ candidate, targetId: target.Id, matchedBy: match.matchedBy });
  });

  if (linksOnly) {
    bound.forEach(({ candidate, targetId, matchedBy }) =>
      settle(candidate, { state: 'linked', action: 'link', targetId, matchedBy, pendingPatch: [], error: undefined, blockedBy: undefined }),
    );
    return output;
  }

  const updateFields = Array.from(new Set(bound.flatMap(({ candidate }) => Object.keys(candidate.payload)))).filter((fieldName) =>
    canWrite(fieldName, 'update'),
  );
  const beforeImages = bound.length
    ? await fetchBeforeImages(
        context,
        sobject,
        bound.map(({ targetId }) => targetId),
        updateFields.filter(
          (fieldName) => fieldsByTarget.has(fieldName) || context.targetDescribes[sobject]?.fields.some(({ name }) => name === fieldName),
        ),
      )
    : new Map<string, SfRecord>();

  bound.forEach(({ candidate, targetId, matchedBy }) => {
    const before = beforeImages.get(to15(targetId));
    if (!before) {
      settle(candidate, {
        state: 'failed',
        error: { code: 'TARGET_NOT_FOUND', message: 'The matched record no longer exists in the target org' },
      });
      return;
    }
    const payload: SfRecord = {};
    const beforeImage: SfRecord = { Id: before.Id, LastModifiedDate: before.LastModifiedDate };
    Object.entries(candidate.payload).forEach(([fieldName, value]) => {
      if (!canWrite(fieldName, 'update')) {
        return;
      }
      const fieldType = fieldsByTarget.get(fieldName)?.type ?? 'string';
      if (!valuesEqual(value, before[fieldName], fieldType)) {
        payload[fieldName] = value;
        beforeImage[fieldName] = before[fieldName] ?? null;
      }
    });
    if (!Object.keys(payload).length) {
      // Lookups still waiting for their parent are compared, and written if needed, by the patch pass
      settle(candidate, { ...candidate.patch, state: 'unchanged', action: 'none', targetId: before.Id, matchedBy });
      return;
    }
    output.push({
      kind: 'update',
      row: candidate.row,
      payload: { Id: before.Id, ...payload },
      before: beforeImage,
      patch: { ...candidate.patch, action: 'update', targetId: before.Id, matchedBy },
    });
  });
  return output;
}

function getErrorInfo(ex: unknown) {
  const error = ex as { status?: number; errorCode?: string; message?: string };
  return { status: error?.status, code: error?.errorCode, message: error?.message ?? String(ex) };
}

async function settleBatch(context: EngineContext, batch: LedgerBatch, results: CollectionResult[], state?: PassState) {
  const rows = await context.ledger.getRecords(batch.sourceIds);
  const changes: { sourceId: string; patch: RowPatch }[] = [];
  batch.sourceIds.forEach((sourceId, i) => {
    const row = rows[i];
    const result = results[i];
    if (!row) {
      return;
    }
    if (!result) {
      changes.push({
        sourceId,
        patch: { state: 'failed', error: { code: 'NO_RESULT', message: 'Salesforce returned no result for this record' } },
      });
      return;
    }
    const attempts = row.attempts + 1;
    if (batch.purpose === 'patch') {
      changes.push({
        sourceId,
        patch: result.success
          ? { pendingPatch: [], patchError: undefined, attempts, ...(row.state === 'unchanged' ? { state: 'updated' as const } : {}) }
          : { patchError: firstError(result), attempts },
      });
    } else if (result.success) {
      const successState: RecordState = batch.op === 'insert' ? 'created' : 'updated';
      changes.push({ sourceId, patch: { state: successState, targetId: result.id ?? row.targetId, error: undefined, attempts } });
    } else {
      const error = firstError(result);
      if (TRANSIENT_ROW_ERRORS.has(error.code) && attempts < MAX_ROW_ATTEMPTS && state) {
        state.needsAnotherRound = true;
        changes.push({ sourceId, patch: { state: 'pending', error, attempts, batchId: undefined } });
      } else {
        changes.push({ sourceId, patch: { state: 'failed', error, attempts, targetId: batch.op === 'insert' ? null : row.targetId } });
      }
    }
  });
  await context.ledger.updateRecords(changes);
  await context.ledger.putBatch({ ...batch, state: 'settled', settledAt: Date.now() });
}

function toBulkCsv(payloads: SfRecord[]): string {
  const header = Array.from(new Set(payloads.flatMap((payload) => Object.keys(payload))));
  return toCsv(
    header,
    payloads.map((payload) => header.map((fieldName) => (payload[fieldName] === null ? '#N/A' : payload[fieldName]))),
  );
}

async function waitForBulkBatch(context: EngineContext, batch: LedgerBatch): Promise<CollectionResult[]> {
  const { target } = context;
  const ref = batch.bulk;
  if (!ref || !target.bulkPoll || !target.bulkResults) {
    throw new Error('Bulk API is not available for this org');
  }
  let delay = 2000;
  for (;;) {
    checkpoint(context);
    const { state, message } = await target.bulkPoll(ref);
    if (state === 'completed') {
      return target.bulkResults(ref);
    }
    if (state === 'failed' || state === 'notProcessed') {
      return batch.sourceIds.map(() => ({
        id: null,
        success: false,
        errors: [{ code: 'BULK_BATCH_FAILED', message: message || 'The Bulk API batch failed' }],
      }));
    }
    await sleep(delay);
    delay = Math.min(delay * 1.3, 15_000);
  }
}

/**
 * Sends one batch. The batch is recorded as `sent` before the request goes out and `settled` once every row has its
 * result, so a crash or a lost response in between is found and reconciled on the next start.
 */
async function sendBatch(
  context: EngineContext,
  objectPlan: ObjectPlan,
  state: PassState,
  op: 'insert' | 'update',
  purpose: LedgerBatch['purpose'],
  items: { row: LedgerRecord; payload: SfRecord; patch: RowPatch; before?: SfRecord }[],
  useBulk: boolean,
): Promise<void> {
  if (!items.length) {
    return;
  }
  const { ledger, target, recipe, staging } = context;
  const { sobject } = objectPlan;
  const bodyChars = JSON.stringify(items.map(({ payload }) => payload)).length;
  const maxChars = useBulk ? MAX_BULK_BODY_CHARS : MAX_COLLECTION_BODY_CHARS;
  if (bodyChars > maxChars && items.length > 1) {
    const middle = Math.ceil(items.length / 2);
    await sendBatch(context, objectPlan, state, op, purpose, items.slice(0, middle), useBulk);
    await sendBatch(context, objectPlan, state, op, purpose, items.slice(middle), useBulk);
    return;
  }
  checkpoint(context);

  const batchId = newBatchId();
  let beforeChunk: number | null = null;
  if (op === 'update' && items.some(({ before }) => before)) {
    if (state.beforeChunk === null) {
      const chunks = await staging.listChunks('before', sobject);
      state.beforeChunk = chunks.length ? chunks[chunks.length - 1] + 1 : 0;
    }
    beforeChunk = state.beforeChunk++;
    await staging.writeChunk(
      'before',
      sobject,
      beforeChunk,
      items.map(({ before }) => before ?? {}),
    );
  }
  let batch: LedgerBatch = {
    id: batchId,
    sobject,
    api: useBulk ? 'bulk' : 'collections',
    op,
    purpose,
    sourceIds: items.map(({ row }) => row.sourceId),
    state: 'sent',
    sentAt: Date.now(),
  };
  await ledger.updateRecords(
    items.map(({ row, patch }, i) => ({
      sourceId: row.sourceId,
      patch: { ...patch, batchId, ...(beforeChunk !== null ? { beforeImages: [...(row.beforeImages ?? []), `${beforeChunk}:${i}`] } : {}) },
    })),
  );
  await ledger.putBatch(batch);

  let results: CollectionResult[];
  try {
    if (useBulk && target.bulkSubmit) {
      const ref = await target.bulkSubmit(op, sobject, toBulkCsv(items.map(({ payload }) => payload)), {
        serial: recipe.options.bulkSerial,
        jobId: state.bulkJobs[op],
      });
      state.bulkJobs[op] = ref.jobId;
      batch = { ...batch, bulk: ref };
      await ledger.putBatch(batch);
      results = await waitForBulkBatch(context, batch);
    } else {
      results = await target.collections(
        op,
        sobject,
        items.map(({ payload }) => payload),
        { allowDuplicates: recipe.options.allowDuplicates, runAssignmentRules: recipe.options.runAssignmentRules },
        context.signal,
      );
    }
  } catch (ex) {
    if (ex instanceof MigrationPausedError || context.signal.aborted) {
      // The batch stays `sent`; the next start finds out what happened to it
      throw new MigrationPausedError();
    }
    const { status, code, message } = getErrorInfo(ex);
    context.logger.warn('A request failed', { sobject, op, status, code });
    if (batch.bulk) {
      // Salesforce has the batch and may be working on it. It stays `sent`, so the next start checks on it
      // instead of sending the same records again.
      throw new MigrationPausedError(
        status === 401
          ? 'The connection to the target org expired. Reconnect the org, then continue.'
          : `A Bulk API batch was sent but its result could not be read: ${message} Continue to check on it again.`,
      );
    }
    if (code && LIMIT_ERRORS.has(code)) {
      await resetBatchRows(context, batch);
      throw new MigrationPausedError(`The target org refused the request: ${message}`);
    }
    if (status === 401) {
      await resetBatchRows(context, batch);
      throw new MigrationPausedError('The connection to the target org expired. Reconnect the org, then continue.');
    }
    if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      // Salesforce rejected the whole request, so nothing was written
      await settleBatch(
        context,
        batch,
        items.map(() => ({ id: null, success: false, errors: [{ code: code ?? 'REQUEST_REJECTED', message }] })),
      );
      state.done += items.length;
      return;
    }
    // No answer: the records may or may not have been written
    state.consecutiveFailures++;
    await reconcileBatch(context, batch);
    if (state.consecutiveFailures >= MAX_CONSECUTIVE_REQUEST_FAILURES) {
      throw new Error(`Stopped after ${MAX_CONSECUTIVE_REQUEST_FAILURES} requests in a row failed. Last error: ${message}`);
    }
    state.needsAnotherRound = true;
    await sleep(Math.min(1000 * 2 ** state.consecutiveFailures, 30_000));
    return;
  }
  state.consecutiveFailures = 0;
  await settleBatch(context, batch, results, state);
  state.done += items.length;
  context.progress({ step: purpose, sobject, done: state.done, total: state.total });
}

/** Puts the rows of a batch back so they are sent again, for requests that are safe to repeat or known not to have run */
async function resetBatchRows(context: EngineContext, batch: LedgerBatch) {
  await context.ledger.updateRecords(batch.sourceIds.map((sourceId) => ({ sourceId, patch: { batchId: undefined } })));
  await context.ledger.putBatch({ ...batch, state: 'settled', settledAt: Date.now() });
}

function fingerprint(record: SfRecord, fields: FieldPlan[]) {
  return fields
    .map(({ target, type }) => {
      const value = record[target];
      if (value === null || value === undefined || value === '') {
        return '';
      }
      if (type === 'boolean') {
        return String(value);
      }
      return ['int', 'double', 'currency', 'percent'].includes(type)
        ? String(Number(value))
        : String(value).replace(/\r\n/g, '\n').trimEnd();
    })
    .join('\u0001');
}

/**
 * Finds out what happened to a batch whose response never arrived. Updates are simply sent again. Inserts are looked
 * for in the target by comparing field values of records the running user created since the batch was sent; rows
 * that cannot be told apart are marked `unknown` rather than risk a duplicate.
 */
export async function reconcileBatch(context: EngineContext, batch: LedgerBatch): Promise<void> {
  const { ledger, target, plan, targetInfo } = context;
  if (batch.purpose === 'undo') {
    await ledger.putBatch({ ...batch, state: 'settled', settledAt: Date.now() });
    return;
  }
  if (batch.api === 'bulk' && batch.bulk) {
    await settleBatch(context, batch, await waitForBulkBatch(context, batch));
    return;
  }
  if (batch.op !== 'insert') {
    await resetBatchRows(context, batch);
    return;
  }
  const objectPlan = plan.objects[batch.sobject];
  const rows = (await ledger.getRecords(batch.sourceIds)).filter((row): row is LedgerRecord => !!row && row.batchId === batch.id);
  const staged = await readStagedRecords(context, batch.sobject, rows);
  const bindings = await bindLookups(context, collectLookupValues(objectPlan, Array.from(staged.values())));
  const payloads = new Map<string, SfRecord>();
  rows.forEach((row) => {
    const record = staged.get(row.sourceId);
    if (record) {
      payloads.set(row.sourceId, transformRecord(context, objectPlan, record, bindings).payload);
    }
  });
  const usedFields = new Set(Array.from(payloads.values()).flatMap((payload) => Object.keys(payload)));
  const fields = objectPlan.fields
    .filter(({ role, type, target: targetField }) => role === 'value' && FINGERPRINT_TYPES.has(type) && usedFields.has(targetField))
    .sort((fieldA, fieldB) => Number(fieldB.source === objectPlan.nameField) - Number(fieldA.source === objectPlan.nameField))
    .slice(0, MAX_FINGERPRINT_FIELDS);

  const targetsByFingerprint = new Map<string, string[]>();
  let tooMany = false;
  if (fields.length) {
    // Records an earlier batch of this run created look the same as the ones being looked for
    const accountedFor = new Set<string>();
    await ledger.iterateRecords({ sobject: batch.sobject, states: ['created'] }, async (createdRows) => {
      createdRows.forEach(({ targetId }) => targetId && accountedFor.add(to15(targetId)));
    });
    const since = new Date(batch.sentAt - RECONCILE_SKEW_MS).toISOString();
    let seen = 0;
    await target.queryPages(
      `SELECT Id, ${fields.map(({ target: targetField }) => targetField).join(', ')} FROM ${batch.sobject} WHERE CreatedById = '${targetInfo.userId}' AND CreatedDate >= ${since} ORDER BY CreatedDate DESC LIMIT ${RECONCILE_MAX_CANDIDATES}`,
      async (records) => {
        seen += records.length;
        records.forEach((record) => {
          if (accountedFor.has(to15(record.Id))) {
            return;
          }
          const key = fingerprint(record, fields);
          targetsByFingerprint.set(key, [...(targetsByFingerprint.get(key) ?? []), record.Id]);
        });
      },
      { signal: context.signal },
    );
    tooMany = seen >= RECONCILE_MAX_CANDIDATES;
  }

  const sourcesByFingerprint = new Map<string, LedgerRecord[]>();
  rows.forEach((row) => {
    const payload = payloads.get(row.sourceId);
    const key = payload ? fingerprint(payload, fields) : '';
    sourcesByFingerprint.set(key, [...(sourcesByFingerprint.get(key) ?? []), row]);
  });

  const changes: { sourceId: string; patch: RowPatch }[] = [];
  sourcesByFingerprint.forEach((sourceRows, key) => {
    const targetIds = fields.length ? (targetsByFingerprint.get(key) ?? []) : [];
    if (!targetIds.length && fields.length && !tooMany) {
      sourceRows.forEach(({ sourceId }) => changes.push({ sourceId, patch: { state: 'pending', batchId: undefined } }));
    } else if (targetIds.length === sourceRows.length) {
      sourceRows.forEach(({ sourceId, attempts }, i) =>
        changes.push({ sourceId, patch: { state: 'created', targetId: targetIds[i], error: undefined, attempts: attempts + 1 } }),
      );
    } else {
      sourceRows.forEach(({ sourceId }) =>
        changes.push({
          sourceId,
          patch: {
            state: 'unknown',
            error: {
              code: 'UNKNOWN_OUTCOME',
              message:
                'The response from Salesforce was lost and it could not be worked out whether this record was created. Check the target org, then retry or skip it.',
            },
          },
        }),
      );
    }
  });
  await ledger.updateRecords(changes);
  await ledger.putBatch({ ...batch, state: 'settled', settledAt: Date.now() });
}

export async function reconcileSentBatches(context: EngineContext): Promise<void> {
  for (const batch of await context.ledger.listBatches('sent')) {
    checkpoint(context);
    context.progress({ step: 'reconcile', sobject: batch.sobject, message: 'Checking a request that did not finish' });
    await reconcileBatch(context, batch);
  }
}

/**
 * The target records that source records of this object are already bound to. Groups are prepared 200 rows at a
 * time, so without this two source records in different groups (or in runs either side of a pause) could both
 * update the same target record.
 */
async function collectClaimedTargets(context: EngineContext, objectPlan: ObjectPlan): Promise<Map<string, string>> {
  const claimed = new Map<string, string>();
  if (!['upsert', 'update'].includes(objectPlan.settings.writeMode)) {
    return claimed;
  }
  await context.ledger.iterateRecords({ sobject: objectPlan.sobject, states: ['updated', 'unchanged', 'linked'] }, async (rows) => {
    rows.forEach(({ sourceId, targetId }) => {
      if (targetId) {
        claimed.set(to15(targetId), sourceId);
      }
    });
  });
  return claimed;
}

async function collectRows(context: EngineContext, filter: Parameters<EngineContext['ledger']['iterateRecords']>[0]) {
  const rows: LedgerRecord[] = [];
  await context.ledger.iterateRecords(filter, async (page) => {
    rows.push(...page);
  });
  return rows;
}

async function loadObject(context: EngineContext, objectPlan: ObjectPlan): Promise<void> {
  const { ledger, staging, recipe, target } = context;
  const { sobject } = objectPlan;
  const state: PassState = { consecutiveFailures: 0, needsAnotherRound: false, bulkJobs: {}, beforeChunk: null, done: 0, total: 0 };
  const claimed = await collectClaimedTargets(context, objectPlan);

  try {
    for (let round = 0; round < MAX_ROUNDS_PER_OBJECT; round++) {
      state.needsAnotherRound = false;
      const total = await ledger.countRecords({ sobject, states: LOADABLE_STATES });
      if (!total) {
        break;
      }
      state.total = state.done + total;
      // The Bulk API cannot bypass duplicate rules or run the default assignment rule, so an object stays on
      // Collections when either was asked for. The canary batch is always a small Collections request.
      const { allowDuplicates, runAssignmentRules, canary, bulkThreshold } = recipe.options;
      const isCanaryBatch = canary && !(await ledger.getRun()).canaryDone;
      const useBulk =
        bulkThreshold > 0 && total >= bulkThreshold && !!target.bulkSubmit && !allowDuplicates && !runAssignmentRules && !isCanaryBatch;
      const batchSize = useBulk ? recipe.options.bulkBatchSize : recipe.options.batchSize;
      const pending: Record<'insert' | 'update', WriteItem[]> = { insert: [], update: [] };
      const flush = async (kind: 'insert' | 'update', force: boolean) => {
        while (pending[kind].length >= batchSize || (force && pending[kind].length)) {
          await sendBatch(context, objectPlan, state, kind, 'load', pending[kind].splice(0, batchSize), useBulk);
          await maybePauseForCanary(context);
        }
      };

      for (const chunk of await staging.listChunks('source', sobject)) {
        checkpoint(context);
        const rows = await collectRows(context, { sobject, chunk, states: LOADABLE_STATES });
        if (!rows.length) {
          continue;
        }
        const records = await staging.readChunk('source', sobject, chunk);
        const staged = new Map(rows.map((row) => [row.sourceId, records[row.row]]));
        for (let i = 0; i < rows.length; i += PREPARE_GROUP_SIZE) {
          checkpoint(context);
          const prepared = await prepareRows(context, objectPlan, rows.slice(i, i + PREPARE_GROUP_SIZE), staged, false, claimed);
          const settled = prepared.filter((item): item is SettleItem => item.kind === 'settle');
          if (settled.length) {
            await ledger.updateRecords(settled.map(({ row, patch }) => ({ sourceId: row.sourceId, patch })));
            state.done += settled.length;
            context.progress({ step: 'load', sobject, done: state.done, total: state.total });
          }
          prepared.forEach((item) => {
            if (item.kind !== 'settle') {
              pending[item.kind].push(item);
            }
          });
          // Records of this object can point at each other, so within Collections each group is written before the
          // next is prepared: later groups then find their parents already in the target.
          await flush('insert', !useBulk);
          await flush('update', !useBulk);
        }
      }
      await flush('insert', true);
      await flush('update', true);
      if (!state.needsAnotherRound) {
        break;
      }
    }
  } finally {
    // Also after a pause or an error, so no Bulk API job is left open
    for (const jobId of Object.values(state.bulkJobs)) {
      await target.bulkCloseJob?.(jobId).catch(() => undefined);
    }
  }
}

async function maybePauseForCanary(context: EngineContext) {
  if (!context.recipe.options.canary) {
    return;
  }
  const run = await context.ledger.getRun();
  if (run.canaryDone) {
    return;
  }
  await context.ledger.patchRun({ canaryDone: true });
  throw new MigrationPausedError('The first batch has been written. Check the result, then continue.');
}

const unwrittenParentNote = (fieldName: string) => `${fieldName}: the record it points at was not written`;

/**
 * Fills in the lookups that were left empty on insert because the record they point at did not exist yet. A lookup
 * whose parent is still not written stays pending, so it is filled in by a later run once the parent is retried.
 */
async function patchObject(context: EngineContext, objectPlan: ObjectPlan): Promise<void> {
  const { ledger } = context;
  const { sobject } = objectPlan;
  const state: PassState = { consecutiveFailures: 0, needsAnotherRound: false, bulkJobs: {}, beforeChunk: null, done: 0, total: 0 };
  const targetNames = new Map(objectPlan.fields.map(({ source, target }) => [source, target]));

  for (let round = 0; round < MAX_ROUNDS_PER_OBJECT; round++) {
    state.needsAnotherRound = false;
    // Later rounds only exist for requests that got no answer; rows Salesforce rejected wait for the next run
    const rows = (await collectRowsWithPendingPatch(context, sobject)).filter(({ patchError }) => !round || !patchError);
    if (!rows.length) {
      return;
    }
    state.total = state.done + rows.length;
    for (let i = 0; i < rows.length; i += context.recipe.options.batchSize) {
      checkpoint(context);
      const group = rows.slice(i, i + context.recipe.options.batchSize);
      const staged = await readStagedRecords(context, sobject, group);
      const bindings = await bindLookups(context, collectLookupValues(objectPlan, Array.from(staged.values())));
      const items: { row: LedgerRecord; payload: SfRecord; patch: RowPatch; before?: SfRecord }[] = [];
      const settled: { sourceId: string; patch: RowPatch }[] = [];
      const stillPending = new Map<string, string[]>();
      // Records that existed before the run may already have the right value, and need their old value kept for undo
      const existing = group.filter(({ state: rowState, targetId }) => rowState !== 'created' && targetId);
      const current = existing.length
        ? await fetchBeforeImages(
            context,
            sobject,
            existing.map(({ targetId }) => targetId as string),
            Array.from(
              new Set(
                existing.flatMap(({ pendingPatch = [] }) => pendingPatch.map((fieldName) => targetNames.get(fieldName) ?? fieldName)),
              ),
            ),
          )
        : new Map<string, SfRecord>();
      group.forEach((row) => {
        const record = staged.get(row.sourceId);
        if (!record || !row.targetId) {
          return;
        }
        const now = current.get(to15(row.targetId));
        const { payload, droppedLookups, pendingPatch } = transformRecord(context, objectPlan, record, bindings, row.pendingPatch);
        // Notes about the lookups handled in this pass are written again from what is true now
        const handled = row.pendingPatch ?? [];
        const dropped = Array.from(
          new Set([
            ...(row.droppedLookups ?? []).filter((note) => !handled.some((fieldName) => note.startsWith(`${fieldName}: `))),
            ...droppedLookups,
            ...pendingPatch.map(unwrittenParentNote),
          ]),
        );
        const values: SfRecord = {};
        const before: SfRecord = { Id: row.targetId };
        Object.entries(payload).forEach(([fieldName, value]) => {
          if (value !== null && !(now && valuesEqual(value, now[fieldName], 'reference'))) {
            values[fieldName] = value;
            before[fieldName] = now?.[fieldName] ?? null;
          }
        });
        if (!Object.keys(values).length) {
          settled.push({ sourceId: row.sourceId, patch: { pendingPatch, droppedLookups: dropped } });
          return;
        }
        if (pendingPatch.length) {
          stillPending.set(row.sourceId, pendingPatch);
        }
        items.push({ row, payload: { Id: row.targetId, ...values }, patch: { droppedLookups: dropped }, before: now ? before : undefined });
      });
      await ledger.updateRecords(settled);
      await sendBatch(context, objectPlan, state, 'update', 'patch', items, false);
      if (stillPending.size) {
        // A successful patch clears `pendingPatch`; the lookups that were not part of it are put back
        const sourceIds = Array.from(stillPending.keys());
        const sent = await ledger.getRecords(sourceIds);
        await ledger.updateRecords(
          sourceIds
            .filter((_, index) => sent[index] && !sent[index]?.pendingPatch?.length)
            .map((sourceId) => ({ sourceId, patch: { pendingPatch: stillPending.get(sourceId) } })),
        );
      }
    }
    if (!state.needsAnotherRound) {
      return;
    }
  }
  throw new Error(`Lookups on ${sobject} records could not be filled in because requests kept failing. Continue to try again.`);
}

async function collectRowsWithPendingPatch(context: EngineContext, sobject: string) {
  return collectRows(context, { sobject, hasPendingPatch: true, states: ['created', 'updated', 'unchanged'] });
}

async function writeIdMap(context: EngineContext) {
  const { idMap, sourceInfo, targetInfo, ledger } = context;
  if (!idMap || !sourceInfo) {
    return;
  }
  await ledger.iterateRecords({ states: ['created', 'updated', 'unchanged', 'linked'] }, async (rows) => {
    await idMap.put(
      sourceInfo.orgId,
      targetInfo.orgId,
      rows
        .filter(({ targetId }) => targetId)
        .map(({ sourceId, targetId, sobject }) => ({ sourceId, targetId: targetId as string, sobject })),
    );
  });
}

/**
 * Staging -> target org. Writes every record that is not in a final state, object by object in plan order, then
 * fills in deferred lookups. Starting it again after a pause, a crash or a retry continues where it left off.
 */
export async function runLoad(context: EngineContext): Promise<void> {
  const { ledger, plan } = context;
  const run = await ledger.patchRun({ phase: 'loading' });
  if (!run.startedLoadAt) {
    await ledger.patchRun({ startedLoadAt: Date.now() });
  }
  await reconcileSentBatches(context);
  for (const sobject of plan.order) {
    checkpoint(context);
    await loadObject(context, plan.objects[sobject]);
  }
  for (const sobject of plan.order) {
    checkpoint(context);
    await patchObject(context, plan.objects[sobject]);
  }
  await writeIdMap(context);
  await ledger.patchRun({ phase: 'loaded', finishedAt: Date.now() });
}

export interface LoadPreview {
  sobject: string;
  insert: number;
  update: number;
  unchanged: number;
  link: number;
  skip: number;
  blocked: number;
  needsDecision: number;
}

/**
 * Works out what a run would do without writing anything. Records that need a decision are marked in the ledger so
 * the user can decide before starting.
 */
export async function previewLoad(context: EngineContext): Promise<LoadPreview[]> {
  const { ledger, staging, plan } = context;
  const output: LoadPreview[] = [];
  for (const sobject of plan.order) {
    const objectPlan = plan.objects[sobject];
    const preview: LoadPreview = { sobject, insert: 0, update: 0, unchanged: 0, link: 0, skip: 0, blocked: 0, needsDecision: 0 };
    output.push(preview);
    const claimed = await collectClaimedTargets(context, objectPlan);
    for (const chunk of await staging.listChunks('source', sobject)) {
      checkpoint(context);
      const rows = await collectRows(context, { sobject, chunk, states: [...LOADABLE_STATES, 'needsDecision'] });
      if (!rows.length) {
        continue;
      }
      const records = await staging.readChunk('source', sobject, chunk);
      const staged = new Map(rows.map((row) => [row.sourceId, records[row.row]]));
      for (let i = 0; i < rows.length; i += PREPARE_GROUP_SIZE) {
        const prepared = await prepareRows(context, objectPlan, rows.slice(i, i + PREPARE_GROUP_SIZE), staged, true, claimed);
        const decisions: { sourceId: string; patch: RowPatch }[] = [];
        prepared.forEach((item) => {
          const needsDecision = item.kind === 'settle' && item.patch.state === 'needsDecision';
          if (item.row.state === 'needsDecision' && !needsDecision) {
            // The settings changed since the last preview and this record no longer needs a decision
            decisions.push({
              sourceId: item.row.sourceId,
              patch: { state: 'pending', candidateTargetIds: undefined, matchedBy: undefined, error: undefined },
            });
          }
          if (item.kind === 'insert' || item.kind === 'update') {
            preview[item.kind]++;
          } else if (item.patch.state === 'needsDecision') {
            preview.needsDecision++;
            decisions.push({ sourceId: item.row.sourceId, patch: item.patch });
          } else if (item.patch.state === 'unchanged') {
            preview.unchanged++;
          } else if (item.patch.state === 'linked') {
            preview.link++;
          } else if (item.patch.state === 'blocked') {
            preview.blocked++;
          } else {
            preview.skip++;
          }
        });
        await ledger.updateRecords(decisions);
        context.progress({ step: 'preview', sobject, done: i + PREPARE_GROUP_SIZE, total: rows.length });
      }
    }
  }
  return output;
}

/** Puts records that were not written back in line, so the next run tries them again */
export async function resetForRetry(
  context: Pick<EngineContext, 'ledger'>,
  states: RecordState[] = ['failed', 'blocked'],
): Promise<number> {
  let count = 0;
  await context.ledger.iterateRecords({ states }, async (rows) => {
    count += rows.length;
    await context.ledger.updateRecords(
      rows.map(({ sourceId }) => ({
        sourceId,
        patch: { state: 'pending', error: undefined, blockedBy: undefined, batchId: undefined, targetId: null },
      })),
    );
  });
  return count;
}

/**
 * Takes back what a run wrote: deletes the records it created (children first) and puts back the previous values of
 * the records it updated. A record someone else changed since is left alone and reported.
 */
export async function runUndo(context: EngineContext): Promise<void> {
  const { ledger, plan, target, staging, targetInfo } = context;
  await ledger.patchRun({ phase: 'undoing' });
  // A request that never got its answer may have written records the ledger does not know about yet
  await reconcileSentBatches(context);
  const batchSize = context.recipe.options.batchSize;
  // Records a previous undo could not take back are tried again
  const collectUndoRows = async (sobject: string, state: 'created' | 'updated') => {
    const action = state === 'created' ? 'insert' : 'update';
    const failedBefore = await collectRows(context, { sobject, states: ['undoFailed'] });
    return [...(await collectRows(context, { sobject, states: [state] })), ...failedBefore.filter((row) => row.action === action)];
  };

  for (const sobject of [...plan.order].reverse()) {
    const created = await collectUndoRows(sobject, 'created');
    for (let i = 0; i < created.length; i += batchSize) {
      checkpoint(context);
      const group = created.slice(i, i + batchSize).filter(({ targetId }) => targetId);
      const results = await target.collections(
        'delete',
        sobject,
        group.map(({ targetId }) => ({ Id: targetId })),
        {},
        context.signal,
      );
      await ledger.updateRecords(
        group.map(({ sourceId }, index) => {
          const result = results[index];
          const alreadyGone = result?.errors.some(({ code }) => code === 'ENTITY_IS_DELETED' || code === 'INVALID_CROSS_REFERENCE_KEY');
          return {
            sourceId,
            patch:
              result?.success || alreadyGone
                ? { state: 'undone', error: undefined, pendingPatch: [] }
                : { state: 'undoFailed', error: result ? firstError(result) : undefined },
          };
        }),
      );
      context.progress({ step: 'undo', sobject, done: i + group.length, total: created.length });
    }

    const updated = await collectUndoRows(sobject, 'updated');
    for (let i = 0; i < updated.length; i += batchSize) {
      checkpoint(context);
      const group = updated.slice(i, i + batchSize).filter(({ targetId, beforeImages }) => targetId && beforeImages?.length);
      const beforeChunks = new Map<number, SfRecord[]>();
      for (const { beforeImages = [] } of group) {
        for (const image of beforeImages) {
          const chunk = Number(image.split(':')[0]);
          if (!beforeChunks.has(chunk)) {
            beforeChunks.set(chunk, await staging.readChunk('before', sobject, chunk));
          }
        }
      }
      const current = new Map<string, SfRecord>();
      const ids = group.map(({ targetId }) => `'${targetId}'`).join(', ');
      if (ids) {
        await target.queryPages(`SELECT Id, LastModifiedById FROM ${sobject} WHERE Id IN (${ids})`, async (records) => {
          records.forEach((record) => current.set(to15(record.Id), record));
        });
      }
      const items: { row: LedgerRecord; payload: SfRecord }[] = [];
      const changes: { sourceId: string; patch: RowPatch }[] = [];
      group.forEach((row) => {
        // The oldest image of a field is the value from before the run, so later images are applied first
        const before: SfRecord = {};
        [...(row.beforeImages ?? [])].reverse().forEach((image) => {
          const [chunk, index] = image.split(':').map(Number);
          const { LastModifiedDate: _lastModified, ...values } = beforeChunks.get(chunk)?.[index] ?? {};
          Object.assign(before, values);
        });
        const now = current.get(to15(row.targetId as string));
        if (!now) {
          changes.push({
            sourceId: row.sourceId,
            patch: { state: 'undoFailed', error: { code: 'TARGET_NOT_FOUND', message: 'The record no longer exists in the target org' } },
          });
        } else if (to15(now.LastModifiedById) !== to15(targetInfo.userId)) {
          changes.push({
            sourceId: row.sourceId,
            patch: {
              state: 'undoFailed',
              error: { code: 'CHANGED_SINCE', message: 'Someone else changed this record after the migration, so it was not restored' },
            },
          });
        } else {
          items.push({ row, payload: before });
        }
      });
      if (items.length) {
        const results = await target.collections(
          'update',
          sobject,
          items.map(({ payload }) => payload),
          {},
          context.signal,
        );
        items.forEach(({ row }, index) => {
          const result = results[index];
          changes.push({
            sourceId: row.sourceId,
            patch: result?.success
              ? { state: 'undone', error: undefined }
              : { state: 'undoFailed', error: result ? firstError(result) : undefined },
          });
        });
      }
      await ledger.updateRecords(changes);
      context.progress({ step: 'undo', sobject, done: i + group.length, total: updated.length });
    }
  }
  // The run stays in `undoing` while something could not be undone, so undo can be run again once the cause is fixed
  const notUndone = await ledger.countRecords({ states: ['undoFailed'] });
  await ledger.patchRun({ phase: notUndone ? 'undoing' : 'undone', finishedAt: Date.now() });
}
