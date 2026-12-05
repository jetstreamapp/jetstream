import type { EngineContext } from './context';
import { checkpoint } from './context';
import { toCsv } from './csv';
import { fetchBeforeImages, findMatches } from './match';
import { quoteIds, to15 } from './soql';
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

interface Candidate {
  row: LedgerRecord;
  payload: SfRecord;
  patch: RowPatch;
}

type Match = NonNullable<ReturnType<Awaited<ReturnType<typeof findMatches>>['get']>>;

interface TargetPicks {
  /** Rows that are settled or inserted whatever the other records of the object match */
  output: PreparedRow[];
  /** Records the user pointed at a target record */
  decided: { candidate: Candidate; targetId: string }[];
  /** Records that matched. No `target` means several records match and the user is asked which one. */
  picks: { candidate: Candidate; match: Match; target?: SfRecord }[];
}

function getFieldAccess(objectPlan: ObjectPlan) {
  const fieldsByTarget = new Map<string, FieldPlan>(objectPlan.fields.map((field) => [field.target, field]));
  const canWrite = (fieldName: string, kind: 'insert' | 'update') => {
    const field = fieldsByTarget.get(fieldName);
    return !field || (kind === 'insert' ? field.createable : field.updateable);
  };
  return { fieldsByTarget, canWrite };
}

function toInsertItem(objectPlan: ObjectPlan, candidate: Candidate): WriteItem {
  const { canWrite } = getFieldAccess(objectPlan);
  const payload: SfRecord = {};
  Object.entries(candidate.payload).forEach(([fieldName, value]) => {
    if (value !== null && canWrite(fieldName, 'insert')) {
      payload[fieldName] = value;
    }
  });
  return { kind: 'insert', row: candidate.row, payload, patch: { ...candidate.patch, action: 'insert', targetId: null } };
}

/**
 * The first half of preparing a group: transforms each record and finds the target record it would be written to.
 * Nothing here depends on the other records of the object, which is what lets `collectContestedTargets` run it over
 * every record before the first one is written.
 */
async function pickTargets(
  context: EngineContext,
  objectPlan: ObjectPlan,
  rows: LedgerRecord[],
  staged: Map<string, SfRecord>,
  optimistic: boolean,
): Promise<TargetPicks> {
  const { settings } = objectPlan;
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

  const candidates: Candidate[] = [];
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

  const decided: TargetPicks['decided'] = [];
  const picks: TargetPicks['picks'] = [];
  const insert = (candidate: Candidate) => output.push(toInsertItem(objectPlan, candidate));

  // "Always create" has nothing to match, unless the user pointed a record at an existing one (after an unknown outcome)
  const isCreateOnly = settings.writeMode === 'create';
  if (isCreateOnly && !candidates.some(({ row }) => row.decision?.kind === 'target')) {
    candidates.forEach(insert);
    return { output, decided, picks };
  }

  const undecided = candidates.filter(({ row }) => !row.decision);
  const matches: Awaited<ReturnType<typeof findMatches>> = isCreateOnly
    ? new Map()
    : await findMatches(
        context,
        objectPlan,
        undecided.map(({ row, payload }) => ({ sourceId: row.sourceId, payload })),
      );

  candidates.forEach((candidate) => {
    const { decision } = candidate.row;
    if (decision?.kind === 'target') {
      decided.push({ candidate, targetId: decision.targetId });
    } else if (decision) {
      insert(candidate);
    }
  });

  undecided.forEach((candidate) => {
    const match = matches.get(candidate.row.sourceId);
    if (!match) {
      if (isCreateOnly || settings.writeMode === 'upsert' || settings.writeMode === 'insertIfAbsent') {
        insert(candidate);
      } else {
        output.push({
          kind: 'settle',
          row: candidate.row,
          patch: { state: 'skipped', error: { code: 'NO_MATCH', message: 'No matching record was found in the target org' } },
        });
      }
      return;
    }
    let target: SfRecord | undefined = match.targets[0];
    if (match.targets.length > 1) {
      if (settings.onAmbiguous === 'createNew') {
        insert(candidate);
        return;
      }
      if (settings.onAmbiguous === 'skip') {
        output.push({
          kind: 'settle',
          row: candidate.row,
          patch: {
            state: 'skipped',
            error: { code: 'AMBIGUOUS_MATCH', message: `${match.targets.length} records in the target org match` },
          },
        });
        return;
      }
      target = settings.onAmbiguous === 'ask' ? undefined : pickTarget(match.targets, settings.onAmbiguous);
    }
    picks.push({ candidate, match, target });
  });
  return { output, decided, picks };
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
  /** Target record -> the source record bound to it by an earlier group or run, see `collectClaimedTargets` */
  claimed = new Map<string, string>(),
  /** Target records more than one source record of the object would be written to, see `collectContestedTargets` */
  contested = new Set<string>(),
): Promise<PreparedRow[]> {
  const { settings, sobject } = objectPlan;
  const { fieldsByTarget, canWrite } = getFieldAccess(objectPlan);
  const { output, decided, picks } = await pickTargets(context, objectPlan, rows, staged, optimistic);

  /** candidate -> the target record it will update or link to */
  const bound: { candidate: Candidate; targetId: string; matchedBy: string }[] = [];
  const settle = (candidate: Candidate, patch: RowPatch) => output.push({ kind: 'settle', row: candidate.row, patch });

  decided.forEach(({ candidate, targetId }) => {
    bound.push({ candidate, targetId, matchedBy: 'Chosen by you' });
    claimed.set(to15(targetId), candidate.row.sourceId);
  });

  // Linking writes nothing, so any number of source records may share a target. Only updates need a target each.
  const linksOnly = settings.writeMode === 'useExisting' || settings.writeMode === 'insertIfAbsent';
  const pickCounts = new Map<string, number>();
  picks.forEach(({ target }) => {
    if (target) {
      pickCounts.set(to15(target.Id), (pickCounts.get(to15(target.Id)) ?? 0) + 1);
    }
  });
  picks.forEach(({ candidate, match, target: picked }) => {
    let target = picked;
    const targetKey = target ? to15(target.Id) : '';
    const claimedBy = claimed.get(targetKey);
    const isShared =
      !!target &&
      !linksOnly &&
      (contested.has(targetKey) || (!!claimedBy && claimedBy !== candidate.row.sourceId) || (pickCounts.get(targetKey) ?? 0) > 1);
    if (isShared) {
      // Several source records found the same target record. Writing them all would leave only the last one's
      // values, so none of them is written until the user says which one it is.
      if (settings.onAmbiguous === 'createNew') {
        output.push(toInsertItem(objectPlan, candidate));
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
      // Lookups still waiting for their parent are compared, and written if needed, by the patch pass.
      // A record that still holds a before image was changed by an update of this run whose response was lost
      // (see `reconcileUpdateBatch`): it has nothing left to write, but it was updated and undo has to restore it.
      const wasUpdated = !!candidate.row.beforeImages?.length;
      settle(candidate, {
        ...candidate.patch,
        state: wasUpdated ? 'updated' : 'unchanged',
        action: wasUpdated ? 'update' : 'none',
        targetId: before.Id,
        matchedBy,
      });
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

/** Before images also carry what identifies the record, which is never one of the values that were written */
const IMAGE_META_FIELDS = new Set(['Id', 'LastModifiedDate']);

function getImageFields(image: SfRecord | undefined) {
  return Object.keys(image ?? {}).filter((fieldName) => !IMAGE_META_FIELDS.has(fieldName));
}

function getFieldTypeLookup(context: EngineContext, objectPlan: ObjectPlan) {
  const typesByTarget = new Map<string, string>(objectPlan.fields.map(({ target, type }) => [target, type]));
  return (fieldName: string) =>
    typesByTarget.get(fieldName) ??
    context.targetDescribes[objectPlan.sobject]?.fields.find(({ name }) => name === fieldName)?.type ??
    'string';
}

/** The row's before images without the one a batch added, for an update that is known not to have been applied */
function withoutBatchImage(row: LedgerRecord, batch: LedgerBatch) {
  if (batch.beforeChunk === undefined) {
    return row.beforeImages;
  }
  return row.beforeImages?.filter((image) => !image.startsWith(`${batch.beforeChunk}:`));
}

/**
 * Reads back the fields an update batch wrote and keeps them next to the before images. Undo compares them with
 * what the record holds by then: a field that no longer has the value this run left in it was changed by someone
 * since, whoever that was. Best effort, because the write itself has succeeded: without an after image undo falls
 * back to checking who changed the record last.
 */
async function captureAfterImages(context: EngineContext, batch: LedgerBatch, targetIds: (string | null | undefined)[]) {
  if (batch.beforeChunk === undefined || !targetIds.some(Boolean)) {
    return;
  }
  try {
    const before = await context.staging.readChunk('before', batch.sobject, batch.beforeChunk);
    const written = targetIds.map((targetId, i) => (targetId ? getImageFields(before[i]) : []));
    const fields = Array.from(new Set(written.flat()));
    if (!fields.length) {
      return;
    }
    const current = await fetchBeforeImages(
      context,
      batch.sobject,
      targetIds.filter((targetId): targetId is string => !!targetId),
      fields,
    );
    const after = targetIds.map((targetId, i) => {
      const now = targetId ? current.get(to15(targetId)) : undefined;
      return now ? Object.fromEntries(written[i].map((fieldName) => [fieldName, now[fieldName] ?? null])) : {};
    });
    await context.staging.writeChunk('after', batch.sobject, batch.beforeChunk, after);
  } catch (ex) {
    context.logger.warn('The values an update wrote could not be read back', { sobject: batch.sobject, message: getErrorInfo(ex).message });
  }
}

async function settleBatch(context: EngineContext, batch: LedgerBatch, results: CollectionResult[], state?: PassState) {
  const rows = await context.ledger.getRecords(batch.sourceIds);
  const changes: { sourceId: string; patch: RowPatch }[] = [];
  const updatedTargetIds: (string | null)[] = batch.sourceIds.map(() => null);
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
    if (result.success && batch.op === 'update') {
      updatedTargetIds[i] = row.targetId;
    }
    // An update Salesforce rejected changed nothing, so the before image taken for it must not make undo restore it
    const beforeImages = result.success ? row.beforeImages : withoutBatchImage(row, batch);
    if (batch.purpose === 'patch') {
      changes.push({
        sourceId,
        patch: result.success
          ? {
              pendingPatch: [],
              patchError: undefined,
              attempts,
              ...(row.state === 'unchanged' ? { state: 'updated' as const, action: 'update' as const } : {}),
            }
          : { patchError: firstError(result), attempts, beforeImages },
      });
    } else if (result.success) {
      const successState: RecordState = batch.op === 'insert' ? 'created' : 'updated';
      changes.push({ sourceId, patch: { state: successState, targetId: result.id ?? row.targetId, error: undefined, attempts } });
    } else {
      const error = firstError(result);
      if (TRANSIENT_ROW_ERRORS.has(error.code) && attempts < MAX_ROW_ATTEMPTS && state) {
        state.needsAnotherRound = true;
        changes.push({ sourceId, patch: { state: 'pending', error, attempts, batchId: undefined, beforeImages } });
      } else {
        changes.push({
          sourceId,
          patch: { state: 'failed', error, attempts, targetId: batch.op === 'insert' ? null : row.targetId, beforeImages },
        });
      }
    }
  });
  await captureAfterImages(context, batch, updatedTargetIds);
  // One transaction: after a crash a batch is either still `sent` with its rows untouched, or `settled` with them
  await context.ledger.commitBatch({ ...batch, state: 'settled', settledAt: Date.now() }, changes);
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
    ...(beforeChunk !== null ? { beforeChunk } : {}),
  };
  await ledger.commitBatch(
    batch,
    items.map(({ row, patch, before }, i) => ({
      sourceId: row.sourceId,
      patch: {
        ...patch,
        batchId,
        ...(beforeChunk !== null && before ? { beforeImages: [...(row.beforeImages ?? []), `${beforeChunk}:${i}`] } : {}),
      },
    })),
  );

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
      // Not given the abort signal: Pause waits for a write that is under way, because cutting it off would leave
      // its outcome unknown for no reason
      results = await target.collections(
        op,
        sobject,
        items.map(({ payload }) => payload),
        { allowDuplicates: recipe.options.allowDuplicates, runAssignmentRules: recipe.options.runAssignmentRules },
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

/** Puts the rows of a batch back so they are sent again, for requests that are known not to have run */
async function resetBatchRows(context: EngineContext, batch: LedgerBatch) {
  const rows = await context.ledger.getRecords(batch.sourceIds);
  await context.ledger.commitBatch(
    { ...batch, state: 'settled', settledAt: Date.now() },
    rows
      .filter((row): row is LedgerRecord => !!row && row.batchId === batch.id)
      .map((row) => ({ sourceId: row.sourceId, patch: { batchId: undefined, beforeImages: withoutBatchImage(row, batch) } })),
  );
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
 * An update whose response never arrived. The record is read again and compared with the before image taken for the
 * update: still the same means the update was not applied, so its before image is dropped. Anything else means the
 * record was changed since, by this update as far as anyone can tell, so the before image is kept and the values
 * found now are stored as what the run left behind. Either way the row is prepared again, which sends whatever is
 * still different; a row that then has nothing left to write but still has a before image ends up `updated`, so
 * undo restores it.
 */
async function reconcileUpdateBatch(context: EngineContext, batch: LedgerBatch): Promise<void> {
  const { ledger, staging, plan } = context;
  const allRows = await ledger.getRecords(batch.sourceIds);
  const getType = getFieldTypeLookup(context, plan.objects[batch.sobject]);
  const before = batch.beforeChunk === undefined ? [] : await staging.readChunk('before', batch.sobject, batch.beforeChunk);
  const inBatch = allRows.map((row) => (row && row.batchId === batch.id && row.targetId ? row : undefined));
  const fields = Array.from(new Set(inBatch.flatMap((row, i) => (row ? getImageFields(before[i]) : []))));
  const current = fields.length
    ? await fetchBeforeImages(
        context,
        batch.sobject,
        inBatch.filter((row): row is LedgerRecord => !!row).map(({ targetId }) => targetId as string),
        fields,
      )
    : new Map<string, SfRecord>();

  const after: SfRecord[] = batch.sourceIds.map(() => ({}));
  let anyApplied = false;
  const changes: { sourceId: string; patch: RowPatch }[] = [];
  allRows.forEach((row, i) => {
    if (!row || row.batchId !== batch.id) {
      return;
    }
    const imageFields = inBatch[i] ? getImageFields(before[i]) : [];
    const now = row.targetId ? current.get(to15(row.targetId)) : undefined;
    const wasChanged = !!now && imageFields.some((fieldName) => !valuesEqual(now[fieldName], before[i][fieldName], getType(fieldName)));
    if (now && wasChanged) {
      anyApplied = true;
      after[i] = Object.fromEntries(imageFields.map((fieldName) => [fieldName, now[fieldName] ?? null]));
      changes.push({ sourceId: row.sourceId, patch: { batchId: undefined } });
    } else {
      changes.push({ sourceId: row.sourceId, patch: { batchId: undefined, beforeImages: withoutBatchImage(row, batch) } });
    }
  });
  if (anyApplied && batch.beforeChunk !== undefined) {
    await staging.writeChunk('after', batch.sobject, batch.beforeChunk, after);
  }
  await ledger.commitBatch({ ...batch, state: 'settled', settledAt: Date.now() }, changes);
}

/**
 * An insert whose response never arrived. Salesforce gives no way to ask what became of a request, and nothing
 * written to a record ties it to the request that created it, so there are only two honest answers:
 *
 * - The running user created no record of this object since the request was sent, other than the ones this run
 *   already knows about. Then the request did not arrive and the records are sent again.
 * - Anything else. The records are marked `unknown` for the user to decide, with the records that look like them
 *   offered as possible matches. Looking alike is not proof: another import by the same user can have created the
 *   record, and automation can have changed the one this run created. A record claimed on a guess would be
 *   deleted by undo, and children would be attached to it.
 */
async function reconcileInsertBatch(context: EngineContext, batch: LedgerBatch): Promise<void> {
  const { ledger, target, plan, targetInfo, recipe } = context;
  const objectPlan = plan.objects[batch.sobject];
  // Rows that already have their result are left alone, whatever the batch record says
  const rows = (await ledger.getRecords(batch.sourceIds)).filter(
    (row): row is LedgerRecord => !!row && row.batchId === batch.id && row.state === 'pending',
  );
  const settled: LedgerBatch = { ...batch, state: 'settled', settledAt: Date.now() };
  if (!rows.length) {
    await ledger.putBatch(settled);
    return;
  }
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

  // Records an earlier batch of this run created are accounted for
  const accountedFor = new Set<string>();
  await ledger.iterateRecords({ sobject: batch.sobject, states: ['created'] }, async (createdRows) => {
    createdRows.forEach(({ targetId }) => targetId && accountedFor.add(to15(targetId)));
  });
  const since = new Date(batch.sentAt - RECONCILE_SKEW_MS).toISOString();
  const lookalikes = new Map<string, string[]>();
  let seen = 0;
  let unexplained = 0;
  await target.queryPages(
    `SELECT ${['Id', ...fields.map(({ target: targetField }) => targetField)].join(', ')} FROM ${batch.sobject} WHERE CreatedById = '${targetInfo.userId}' AND CreatedDate >= ${since} ORDER BY CreatedDate DESC LIMIT ${RECONCILE_MAX_CANDIDATES}`,
    async (records) => {
      seen += records.length;
      records.forEach((record) => {
        if (accountedFor.has(to15(record.Id))) {
          return;
        }
        unexplained++;
        const key = fingerprint(record, fields);
        lookalikes.set(key, [...(lookalikes.get(key) ?? []), record.Id]);
      });
    },
    { signal: context.signal },
  );

  // With audit fields carried over, a record this run created does not say so in CreatedById or CreatedDate
  const nothingWasCreated = !unexplained && seen < RECONCILE_MAX_CANDIDATES && !recipe.options.preserveAuditFields;
  await ledger.commitBatch(
    settled,
    rows.map((row) => {
      if (nothingWasCreated) {
        return { sourceId: row.sourceId, patch: { state: 'pending', batchId: undefined } };
      }
      const payload = payloads.get(row.sourceId);
      const candidateTargetIds = fields.length && payload ? (lookalikes.get(fingerprint(payload, fields)) ?? []).slice(0, 20) : [];
      return {
        sourceId: row.sourceId,
        patch: {
          state: 'unknown',
          candidateTargetIds,
          matchedBy: candidateTargetIds.length ? 'Created about when the request was sent' : undefined,
          error: {
            code: 'UNKNOWN_OUTCOME',
            message:
              'The response from Salesforce was lost, so it is not known whether this record was created. Check the target org, then choose the record it became, create it, or skip it.',
          },
        },
      };
    }),
  );
}

/** Finds out what happened to a batch whose response never arrived */
export async function reconcileBatch(context: EngineContext, batch: LedgerBatch): Promise<void> {
  if (batch.purpose === 'undo') {
    await context.ledger.putBatch({ ...batch, state: 'settled', settledAt: Date.now() });
    return;
  }
  if (batch.api === 'bulk' && batch.bulk) {
    // The Bulk API keeps the result of every row, so there is nothing to work out
    await settleBatch(context, batch, await waitForBulkBatch(context, batch));
    return;
  }
  if (batch.op === 'insert') {
    await reconcileInsertBatch(context, batch);
  } else {
    await reconcileUpdateBatch(context, batch);
  }
}

export async function reconcileSentBatches(context: EngineContext): Promise<void> {
  for (const batch of await context.ledger.listBatches('sent')) {
    checkpoint(context);
    context.progress({ step: 'reconcile', sobject: batch.sobject, message: 'Checking a request that did not finish' });
    await reconcileBatch(context, batch);
  }
}

/** Write modes that change a matched target record, where two source records must never share one */
const UPDATING_WRITE_MODES = ['upsert', 'update'];
/** Records whose target is not settled yet: they still have a say in which target records are contested */
const UNSETTLED_STATES: RecordState[] = [...LOADABLE_STATES, 'needsDecision'];

/**
 * The target records that source records of this object are already bound to, by an earlier run or an earlier
 * group of this one. A record that matches one of them is not written until the user decides.
 */
async function collectClaimedTargets(context: EngineContext, objectPlan: ObjectPlan): Promise<Map<string, string>> {
  const claimed = new Map<string, string>();
  if (!UPDATING_WRITE_MODES.includes(objectPlan.settings.writeMode)) {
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

/**
 * The target records that more than one of the object's unsettled source records would be written to. Worked out
 * over every record before the first one is written: records are prepared 200 at a time, and whether two of them
 * land in the same group must not decide whether the first overwrites the target before the second is noticed.
 */
async function collectContestedTargets(context: EngineContext, objectPlan: ObjectPlan, optimistic = false): Promise<Set<string>> {
  const { ledger, staging } = context;
  const { sobject } = objectPlan;
  const contested = new Set<string>();
  if (!UPDATING_WRITE_MODES.includes(objectPlan.settings.writeMode)) {
    return contested;
  }
  if ((await ledger.countRecords({ sobject, states: UNSETTLED_STATES })) < 2) {
    return contested;
  }
  const picked = new Set<string>();
  for (const chunk of await staging.listChunks('source', sobject)) {
    checkpoint(context);
    const rows = await collectRows(context, { sobject, chunk, states: UNSETTLED_STATES });
    if (!rows.length) {
      continue;
    }
    const records = await staging.readChunk('source', sobject, chunk);
    const staged = new Map(rows.map((row) => [row.sourceId, records[row.row]]));
    for (let i = 0; i < rows.length; i += PREPARE_GROUP_SIZE) {
      checkpoint(context);
      const { decided, picks } = await pickTargets(context, objectPlan, rows.slice(i, i + PREPARE_GROUP_SIZE), staged, optimistic);
      const targetIds = [...decided.map(({ targetId }) => targetId), ...picks.map(({ target }) => target?.Id)];
      targetIds.forEach((targetId) => {
        if (!targetId) {
          return;
        }
        const targetKey = to15(targetId);
        if (picked.has(targetKey)) {
          contested.add(targetKey);
        }
        picked.add(targetKey);
      });
      context.progress({ step: 'match', sobject, message: 'Checking which records already exist' });
    }
  }
  return contested;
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
  if (!(await ledger.countRecords({ sobject, states: LOADABLE_STATES }))) {
    return;
  }
  const claimed = await collectClaimedTargets(context, objectPlan);
  const contested = await collectContestedTargets(context, objectPlan);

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
          const prepared = await prepareRows(context, objectPlan, rows.slice(i, i + PREPARE_GROUP_SIZE), staged, false, claimed, contested);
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
          // Nothing left to write. A record that was matched as unchanged but holds a before image had this lookup
          // written by a request whose response was lost, so it counts as updated and undo restores it.
          const wasUpdated = row.state === 'unchanged' && !!row.beforeImages?.length;
          settled.push({
            sourceId: row.sourceId,
            patch: {
              pendingPatch,
              droppedLookups: dropped,
              ...(pendingPatch.length ? {} : { patchError: undefined }),
              ...(wasUpdated ? { state: 'updated' as const, action: 'update' as const } : {}),
            },
          });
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
  await ledger.patchRun({ phase: 'loaded', finishedAt: Date.now(), lookupFailures: await countLookupFailures(context) });
}

/**
 * Records that were written but whose lookup update Salesforce rejected. Their state says created or updated, so
 * without this count a run with nothing but such failures looks complete. Starting the load again tries them again.
 */
async function countLookupFailures(context: EngineContext): Promise<number> {
  let count = 0;
  for (const sobject of context.plan.order) {
    await context.ledger.iterateRecords({ sobject, hasPendingPatch: true }, async (rows) => {
      count += rows.filter(({ patchError }) => patchError).length;
    });
  }
  return count;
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
    const contested = await collectContestedTargets(context, objectPlan, true);
    for (const chunk of await staging.listChunks('source', sobject)) {
      checkpoint(context);
      const rows = await collectRows(context, { sobject, chunk, states: UNSETTLED_STATES });
      if (!rows.length) {
        continue;
      }
      const records = await staging.readChunk('source', sobject, chunk);
      const staged = new Map(rows.map((row) => [row.sourceId, records[row.row]]));
      for (let i = 0; i < rows.length; i += PREPARE_GROUP_SIZE) {
        const prepared = await prepareRows(context, objectPlan, rows.slice(i, i + PREPARE_GROUP_SIZE), staged, true, claimed, contested);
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

export interface UndoOptions {
  /** Also take back records that were changed after the migration wrote them. Off unless the user asks for it. */
  overwriteChanges?: boolean;
}

const changedSince = (message: string): RowPatch => ({ state: 'undoFailed', error: { code: 'CHANGED_SINCE', message } });

/**
 * Hands the records of one object that undo has to take back to `onPage`, a batch at a time, so the size of the run
 * never decides how much is held in memory. Records a previous undo could not take back come first: the ones that
 * fail in this pass must not be picked up a second time by it.
 */
async function forEachUndoPage(
  context: EngineContext,
  sobject: string,
  state: 'created' | 'updated',
  onPage: (rows: (LedgerRecord & { targetId: string })[]) => Promise<void>,
) {
  const { ledger } = context;
  const action = state === 'created' ? 'insert' : 'update';
  const total =
    (await ledger.countRecords({ sobject, states: [state] })) + (await ledger.countRecords({ sobject, states: ['undoFailed'] }));
  let done = 0;
  for (const states of [['undoFailed'], [state]] as RecordState[][]) {
    await ledger.iterateRecords(
      { sobject, states },
      async (page) => {
        checkpoint(context);
        const rows = page.filter(
          (row): row is LedgerRecord & { targetId: string } => !!row.targetId && (row.state === state || row.action === action),
        );
        if (rows.length) {
          await onPage(rows);
        }
        done += page.length;
        context.progress({ step: 'undo', sobject, done, total });
      },
      context.recipe.options.batchSize,
    );
  }
}

/** Deletes the records the run created, except the ones another user has changed since */
async function undoCreated(context: EngineContext, sobject: string, { overwriteChanges }: UndoOptions) {
  const { ledger, target, targetInfo } = context;
  await forEachUndoPage(context, sobject, 'created', async (rows) => {
    const current = new Map<string, SfRecord>();
    await target.queryPages(
      `SELECT Id, LastModifiedById FROM ${sobject} WHERE Id IN (${quoteIds(rows.map(({ targetId }) => targetId))})`,
      async (records) => {
        records.forEach((record) => current.set(to15(record.Id), record));
      },
      { signal: context.signal },
    );
    const changes: { sourceId: string; patch: RowPatch }[] = [];
    const toDelete: typeof rows = [];
    rows.forEach((row) => {
      const now = current.get(to15(row.targetId));
      if (!now) {
        changes.push({ sourceId: row.sourceId, patch: { state: 'undone', error: undefined, pendingPatch: [] } });
      } else if (!overwriteChanges && to15(String(now.LastModifiedById)) !== to15(targetInfo.userId)) {
        changes.push({
          sourceId: row.sourceId,
          patch: changedSince('Another user changed this record after the migration created it, so it was not deleted'),
        });
      } else {
        toDelete.push(row);
      }
    });
    if (toDelete.length) {
      const results = await target.collections(
        'delete',
        sobject,
        toDelete.map(({ targetId }) => ({ Id: targetId })),
        {},
      );
      toDelete.forEach(({ sourceId }, index) => {
        const result = results[index];
        const alreadyGone = result?.errors.some(({ code }) => code === 'ENTITY_IS_DELETED' || code === 'INVALID_CROSS_REFERENCE_KEY');
        changes.push({
          sourceId,
          patch:
            result?.success || alreadyGone
              ? { state: 'undone', error: undefined, pendingPatch: [] }
              : { state: 'undoFailed', error: result ? firstError(result) : undefined },
        });
      });
    }
    await ledger.updateRecords(changes);
  });
}

/**
 * Puts back the previous values of the records the run updated. A field is only restored while it still holds the
 * value the run left in it: any other value means it was changed since, by whoever, and restoring would lose that.
 */
async function undoUpdated(context: EngineContext, sobject: string, { overwriteChanges }: UndoOptions) {
  const { ledger, target, staging, targetInfo, plan } = context;
  const getType = getFieldTypeLookup(context, plan.objects[sobject]);
  await forEachUndoPage(context, sobject, 'updated', async (page) => {
    const rows = page.filter(({ beforeImages }) => beforeImages?.length);
    if (!rows.length) {
      return;
    }
    const chunks = new Map<string, SfRecord[]>();
    const readImage = async (area: 'before' | 'after', image: string): Promise<SfRecord | undefined> => {
      const [chunk, index] = image.split(':').map(Number);
      const key = `${area}:${chunk}`;
      if (!chunks.has(key)) {
        // An after image is missing when the read after the write did not happen
        chunks.set(
          key,
          area === 'before' ? await staging.readChunk(area, sobject, chunk) : await staging.readChunk(area, sobject, chunk).catch(() => []),
        );
      }
      return chunks.get(key)?.[index];
    };
    const images = new Map<string, { before: SfRecord; after: SfRecord }>();
    for (const row of rows) {
      const before: SfRecord = {};
      const after: SfRecord = {};
      // The oldest image of a field holds its value from before the run, the newest what the run left in it
      for (const image of [...(row.beforeImages ?? [])].reverse()) {
        const values = await readImage('before', image);
        getImageFields(values).forEach((fieldName) => (before[fieldName] = values?.[fieldName]));
      }
      for (const image of row.beforeImages ?? []) {
        Object.assign(after, await readImage('after', image));
      }
      images.set(row.sourceId, { before, after });
    }
    const fields = Array.from(new Set(Array.from(images.values()).flatMap(({ before }) => Object.keys(before))));
    const current = await fetchBeforeImages(
      context,
      sobject,
      rows.map(({ targetId }) => targetId),
      ['LastModifiedById', ...fields],
    );

    const items: { row: LedgerRecord; payload: SfRecord }[] = [];
    const changes: { sourceId: string; patch: RowPatch }[] = [];
    rows.forEach((row) => {
      const { before, after } = images.get(row.sourceId) as { before: SfRecord; after: SfRecord };
      const now = current.get(to15(row.targetId));
      if (!now) {
        changes.push({
          sourceId: row.sourceId,
          patch: { state: 'undoFailed', error: { code: 'TARGET_NOT_FOUND', message: 'The record no longer exists in the target org' } },
        });
        return;
      }
      const toRestore = Object.keys(before).filter((fieldName) => !valuesEqual(now[fieldName], before[fieldName], getType(fieldName)));
      const changedFields = toRestore.filter(
        (fieldName) => fieldName in after && !valuesEqual(now[fieldName], after[fieldName], getType(fieldName)),
      );
      // Without an after image all that is known is who changed the record last
      const changedByOther =
        toRestore.some((fieldName) => !(fieldName in after)) && to15(String(now.LastModifiedById)) !== to15(targetInfo.userId);
      if (!overwriteChanges && (changedFields.length || changedByOther)) {
        changes.push({
          sourceId: row.sourceId,
          patch: changedSince(
            changedFields.length
              ? `${changedFields.join(', ')} changed after the migration wrote ${changedFields.length === 1 ? 'it' : 'them'}, so this record was not restored`
              : 'Someone else changed this record after the migration, so it was not restored',
          ),
        });
      } else if (!toRestore.length) {
        changes.push({ sourceId: row.sourceId, patch: { state: 'undone', error: undefined } });
      } else {
        items.push({
          row,
          payload: { Id: row.targetId, ...Object.fromEntries(toRestore.map((fieldName) => [fieldName, before[fieldName]])) },
        });
      }
    });
    if (items.length) {
      const results = await target.collections(
        'update',
        sobject,
        items.map(({ payload }) => payload),
        {},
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
  });
}

/**
 * Takes back what a run wrote: deletes the records it created (children first) and puts back the previous values of
 * the records it updated. A record that was changed since is left alone and reported, unless `overwriteChanges`.
 */
export async function runUndo(context: EngineContext, options: UndoOptions = {}): Promise<void> {
  const { ledger, plan } = context;
  await ledger.patchRun({ phase: 'undoing' });
  // A request that never got its answer may have written records the ledger does not know about yet
  await reconcileSentBatches(context);
  for (const sobject of [...plan.order].reverse()) {
    await undoCreated(context, sobject, options);
    await undoUpdated(context, sobject, options);
  }
  // The run stays in `undoing` while something could not be undone, so undo can be run again once the cause is fixed
  const notUndone = await ledger.countRecords({ states: ['undoFailed'] });
  await ledger.patchRun({ phase: notUndone ? 'undoing' : 'undone', finishedAt: Date.now() });
}
