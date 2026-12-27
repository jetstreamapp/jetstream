import type { EngineContext } from './context';
import { checkpoint, pausableSleep, pickTargetFields } from './context';
import { toCsv } from './csv';
import { fetchCurrentValues } from './match';
import type { RowPatch } from './prepare';
import { looksLikeId, to15 } from './soql';
import { bindLookups, collectLookupValues, readStagedRecords, transformRecord, valuesEqual } from './transform';
import type {
  BulkBatchRef,
  CollectionResult,
  FieldPlan,
  LedgerBatch,
  LedgerRecord,
  ObjectPlan,
  RecordError,
  RecordState,
  RunOptions,
  SfRecord,
} from './types';
import { MigrationPausedError } from './types';

const MAX_COLLECTION_BODY_BYTES = 6_000_000;
const MAX_BULK_BODY_BYTES = 9_000_000;
const MAX_CONSECUTIVE_REQUEST_FAILURES = 5;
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
/** Row errors that are worth sending again as they are. A custom price waits for the standard price of its product. */
const TRANSIENT_ROW_ERRORS = new Set(['UNABLE_TO_LOCK_ROW', 'SERVER_UNAVAILABLE', 'QUERY_TIMEOUT', 'STANDARD_PRICE_NOT_DEFINED']);
/** An update that was not repeated because somebody changed the record. Trying again never settles it. */
export const CHANGED_MEANWHILE_CODE = 'CHANGED_MEANWHILE';
export const TARGET_NOT_FOUND_CODE = 'TARGET_NOT_FOUND';
/** Lookup updates that are never sent again, because the record was changed by someone or is gone */
export const FINAL_LOOKUP_CODES = new Set([CHANGED_MEANWHILE_CODE, TARGET_NOT_FOUND_CODE]);
/** Request errors that will not go away by trying again right now */
const LIMIT_ERRORS = new Set(['REQUEST_LIMIT_EXCEEDED', 'STORAGE_LIMIT_EXCEEDED']);
const EXPIRED_MESSAGE = 'The connection to the target org expired. Reconnect the org, then continue.';

let batchCounter = 0;
function newBatchId() {
  return `${Date.now().toString(36)}-${(batchCounter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface SendItem {
  row: LedgerRecord;
  payload: SfRecord;
  patch: RowPatch;
  before?: SfRecord;
  /** Lookups this update does not fill in, which stay pending when it succeeds */
  keepPending?: string[];
}

/** What is shared by the batches of one object while it is loaded */
export interface PassState {
  consecutiveFailures: number;
  needsAnotherRound: boolean;
  bulkJobs: Partial<Record<'insert' | 'update', string>>;
  /** Set when Salesforce does not take this object through the Bulk API */
  bulkRefused: boolean;
  beforeChunk: number | null;
  done: number;
  total: number;
  written: number;
  failed: number;
}

export const createPassState = (): PassState => ({
  consecutiveFailures: 0,
  needsAnotherRound: false,
  bulkJobs: {},
  bulkRefused: false,
  beforeChunk: null,
  done: 0,
  total: 0,
  written: 0,
  failed: 0,
});

/**
 * Whether a pass over this many records goes through the Bulk API. It cannot bypass duplicate rules or run the
 * default assignment rule, so an object stays on Collections when either was asked for.
 */
export function usesBulkApi({ bulkThreshold, allowDuplicates, runAssignmentRules }: RunOptions, total: number) {
  return bulkThreshold > 0 && total >= bulkThreshold && !allowDuplicates && !runAssignmentRules;
}

export function firstError(result: CollectionResult): RecordError {
  const [first] = result.errors;
  return first
    ? { code: first.code, message: result.errors.map(({ message }) => message).join('; '), fields: first.fields }
    : { code: 'UNKNOWN', message: 'Salesforce did not give a reason' };
}

function getErrorInfo(ex: unknown) {
  const error = ex as { status?: number; errorCode?: string; message?: string };
  return { status: error?.status, code: error?.errorCode, message: error?.message ?? String(ex) };
}

/** Before images also carry what identifies the record, which is never one of the values that were written */
const IMAGE_META_FIELDS = new Set(['Id', 'LastModifiedDate']);

export function getImageFields(image: SfRecord | undefined) {
  return Object.keys(image ?? {}).filter((fieldName) => !IMAGE_META_FIELDS.has(fieldName));
}

export function getFieldTypeLookup(context: EngineContext, sobject: string) {
  const types = new Map(context.targetDescribes[sobject]?.fields.map(({ name, type }) => [name, type as string]) ?? []);
  return (fieldName: string) => types.get(fieldName) ?? 'string';
}

/** The row's before images without the one a batch added, for an update that is known not to have been applied */
function withoutBatchImage(row: LedgerRecord, batch: LedgerBatch) {
  if (batch.beforeChunk === undefined) {
    return row.beforeImages;
  }
  return row.beforeImages?.filter((image) => !image.startsWith(`${batch.beforeChunk}:`));
}

/** Runs written by an earlier version did not keep the values they were about to write */
async function readIntended(context: EngineContext, sobject: string, chunk: number): Promise<SfRecord[]> {
  return context.staging.readChunk('intended', sobject, chunk).catch(() => []);
}

/** Remembers what each source record became, so a later migration between the same two orgs finds it again */
export async function rememberTargets(context: EngineContext, rows: { sourceId: string; targetId?: string | null; sobject: string }[]) {
  const { idMap, sourceOrgId, targetInfo } = context;
  // Rows added to a package by hand have made-up Ids, which mean something else in the next package
  const known = rows.filter(
    (row): row is { sourceId: string; targetId: string; sobject: string } => !!row.targetId && looksLikeId(row.sourceId),
  );
  if (idMap && sourceOrgId && known.length) {
    const previous = await idMap.get(
      sourceOrgId,
      targetInfo.orgId,
      known.map(({ sourceId }) => sourceId),
    );
    // Stored before the entries are replaced, so undo can put back what an earlier migration remembered
    await context.ledger.updateRecords(
      known.flatMap(({ sourceId, targetId }, i) => {
        const replacedTargetId = previous[i];
        return replacedTargetId && to15(replacedTargetId) !== to15(targetId) ? [{ sourceId, patch: { replacedTargetId } }] : [];
      }),
    );
    await idMap.put(
      sourceOrgId,
      targetInfo.orgId,
      known.map(({ sourceId, targetId, sobject }) => ({ sourceId, targetId, sobject })),
    );
  }
}

/**
 * Reads back the fields an update batch wrote and keeps them next to the before images. Automation may have changed
 * a value while it was saved, and undo has to know that value as the run's own. A value that is neither what was
 * sent nor saved by the running user is somebody else's edit, so what was sent is kept instead and undo will notice
 * the difference. Best effort: without an after image undo compares with what was sent.
 */
async function captureAfterImages(context: EngineContext, batch: LedgerBatch, targetIds: (string | null | undefined)[]) {
  const { staging, targetInfo } = context;
  const { sobject, beforeChunk } = batch;
  if (beforeChunk === undefined || !targetIds.some(Boolean)) {
    return;
  }
  try {
    const before = await staging.readChunk('before', sobject, beforeChunk);
    const intended = await readIntended(context, sobject, beforeChunk);
    const getType = getFieldTypeLookup(context, sobject);
    const written = targetIds.map((targetId, i) => (targetId ? getImageFields(before[i]) : []));
    const fields = Array.from(new Set(written.flat()));
    if (!fields.length) {
      return;
    }
    const current = await fetchCurrentValues(
      context,
      sobject,
      targetIds.filter((targetId): targetId is string => !!targetId),
      fields,
    );
    const after = targetIds.map((targetId, i) => {
      const now = targetId ? current.get(to15(targetId)) : undefined;
      if (!now) {
        return {};
      }
      const savedByRun = !now.LastModifiedById || to15(String(now.LastModifiedById)) === to15(targetInfo.userId);
      return Object.fromEntries(
        written[i].map((fieldName) => {
          const sent = intended[i]?.[fieldName];
          const isOwn = savedByRun || sent === undefined || valuesEqual(now[fieldName], sent, getType(fieldName));
          return [fieldName, (isOwn ? now[fieldName] : sent) ?? null];
        }),
      );
    });
    await staging.writeChunk('after', sobject, beforeChunk, after);
  } catch (ex) {
    context.logger.warn('The values an update wrote could not be read back', { sobject, message: getErrorInfo(ex).message });
  }
}

const NO_RESULT_ERROR: RecordError = { code: 'NO_RESULT', message: 'Salesforce returned no result for this record' };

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
    const attempts = row.attempts + 1;
    if (batch.purpose === 'patch') {
      // The record itself is written, so whatever became of this request only says something about its lookups.
      // Without a result the update may have been applied: the before image is kept, so undo still looks at it.
      const error: RecordError | null = !result ? NO_RESULT_ERROR : result.success ? null : firstError(result);
      const beforeImages = result && !result.success ? withoutBatchImage(row, batch) : row.beforeImages;
      const wasUpdated = !error || (!result && !!beforeImages?.length);
      const willRetry = !!error && TRANSIENT_ROW_ERRORS.has(error.code) && attempts < MAX_ROW_ATTEMPTS && !!state;
      if (willRetry) {
        state.needsAnotherRound = true;
      }
      if (!error) {
        updatedTargetIds[i] = row.targetId;
      }
      changes.push({
        sourceId,
        patch: {
          attempts,
          beforeImages,
          patchError: willRetry ? undefined : (error ?? undefined),
          ...(error ? {} : { pendingPatch: batch.keepPending?.[sourceId] ?? [] }),
          ...(wasUpdated && row.state === 'unchanged' ? { state: 'updated' as const, action: 'update' as const } : {}),
        },
      });
      return;
    }
    if (!result) {
      // Without a result nobody knows whether a record was created, and sending it again could create a second one
      changes.push({
        sourceId,
        patch:
          batch.op === 'insert'
            ? { state: 'unknown', candidateTargetIds: [], error: unknownInsertError }
            : { state: 'failed', error: NO_RESULT_ERROR },
      });
      return;
    }
    if (result.success && batch.op === 'update') {
      updatedTargetIds[i] = row.targetId;
    }
    // An update Salesforce rejected changed nothing, so the before image taken for it must not make undo restore it
    const beforeImages = result.success ? row.beforeImages : withoutBatchImage(row, batch);
    if (result.success) {
      const successState: RecordState = batch.op === 'insert' ? 'created' : 'updated';
      // An update is always the record it was addressed to, whatever the response says
      const targetId = batch.op === 'insert' ? result.id : row.targetId;
      changes.push({ sourceId, patch: { state: successState, targetId, error: undefined, attempts } });
      if (state) {
        state.written++;
      }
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
        if (state) {
          state.failed++;
        }
      }
    }
  });
  await captureAfterImages(context, batch, updatedTargetIds);
  // One transaction: after a crash a batch is either still `sent` with its rows untouched, or `settled` with them
  await context.ledger.commitBatch({ ...batch, state: 'settled', settledAt: Date.now() }, changes);
  if (batch.purpose === 'load') {
    await rememberTargets(
      context,
      changes
        .filter(({ patch }) => patch.state === 'created' || patch.state === 'updated')
        .map(({ sourceId, patch }) => ({ sourceId, targetId: patch.targetId, sobject: batch.sobject })),
    );
  }
}

function toBulkCsv(payloads: SfRecord[]): string {
  const header = Array.from(new Set(payloads.flatMap((payload) => Object.keys(payload))));
  return toCsv(
    header,
    payloads.map((payload) => header.map((fieldName) => (payload[fieldName] === null ? '#N/A' : payload[fieldName]))),
  );
}

async function waitForBulkBatch(context: EngineContext, batch: LedgerBatch, ref: BulkBatchRef): Promise<CollectionResult[]> {
  const { target, timing } = context;
  if (!target.bulkPoll || !target.bulkResults) {
    throw new Error('Bulk API is not available for this org');
  }
  const giveUpAt = Date.now() + timing.bulkTimeoutMs;
  let delay = timing.bulkPollMs;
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
    if (Date.now() > giveUpAt) {
      throw new MigrationPausedError('Salesforce is still working on a Bulk API batch. Continue later to check on it again.');
    }
    await pausableSleep(context, delay);
    delay = Math.min(delay * 1.3, 15_000);
  }
}

/** Opens the Bulk API job of a pass. False when Salesforce does not take this object through the Bulk API. */
async function ensureBulkJob(context: EngineContext, sobject: string, op: 'insert' | 'update', state: PassState): Promise<boolean> {
  if (state.bulkRefused || !context.target.bulkCreateJob) {
    return false;
  }
  if (state.bulkJobs[op]) {
    return true;
  }
  try {
    state.bulkJobs[op] = await context.target.bulkCreateJob(op, sobject, { serial: context.recipe.options.bulkSerial });
    return true;
  } catch (ex) {
    const { status, code, message } = getErrorInfo(ex);
    if (status === 401) {
      throw new MigrationPausedError(EXPIRED_MESSAGE);
    }
    if (!status || status >= 500 || status === 429 || (code && LIMIT_ERRORS.has(code))) {
      throw new MigrationPausedError(`A Bulk API job could not be opened: ${message}`);
    }
    context.logger.info('The Bulk API refused the object, using Collections', { sobject, code });
    state.bulkRefused = true;
    return false;
  }
}

/**
 * Sends one batch. The batch is recorded as `sent` before the request goes out and `settled` once every row has its
 * result, so a crash or a lost response in between is found and reconciled on the next start.
 */
export async function sendBatch(
  context: EngineContext,
  objectPlan: ObjectPlan,
  state: PassState,
  op: 'insert' | 'update',
  purpose: LedgerBatch['purpose'],
  items: SendItem[],
  useBulk: boolean,
): Promise<void> {
  if (!items.length) {
    return;
  }
  const { ledger, target, recipe, staging, timing } = context;
  const { sobject } = objectPlan;
  if (useBulk && !(await ensureBulkJob(context, sobject, op, state))) {
    for (let i = 0; i < items.length; i += recipe.options.batchSize) {
      await sendBatch(context, objectPlan, state, op, purpose, items.slice(i, i + recipe.options.batchSize), false);
    }
    return;
  }
  const bodyBytes = new TextEncoder().encode(JSON.stringify(items.map(({ payload }) => payload))).length;
  if (bodyBytes > (useBulk ? MAX_BULK_BODY_BYTES : MAX_COLLECTION_BODY_BYTES) && items.length > 1) {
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
      'intended',
      sobject,
      beforeChunk,
      items.map(({ payload, before }) => (before ? payload : {})),
    );
    await staging.writeChunk(
      'before',
      sobject,
      beforeChunk,
      items.map(({ before }) => before ?? {}),
    );
  }
  const keepPending = Object.fromEntries(
    items.filter((item) => item.keepPending?.length).map((item) => [item.row.sourceId, item.keepPending as string[]]),
  );
  let batch: LedgerBatch = {
    id: batchId,
    sobject,
    api: useBulk ? 'bulk' : 'collections',
    op,
    purpose,
    sourceIds: items.map(({ row }) => row.sourceId),
    state: 'sent',
    sentAt: Date.now(),
    ...(useBulk ? { bulkJobId: state.bulkJobs[op] } : {}),
    ...(beforeChunk !== null ? { beforeChunk } : {}),
    ...(Object.keys(keepPending).length ? { keepPending } : {}),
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
    if (useBulk && target.bulkSubmit && batch.bulkJobId) {
      const ref = await target.bulkSubmit(batch.bulkJobId, toBulkCsv(items.map(({ payload }) => payload)));
      batch = { ...batch, bulk: ref };
      await ledger.putBatch(batch);
      results = await waitForBulkBatch(context, batch, ref);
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
      throw ex instanceof MigrationPausedError ? ex : new MigrationPausedError();
    }
    const { status, code, message } = getErrorInfo(ex);
    context.logger.warn('A request failed', { sobject, op, status, code });
    if (batch.bulk) {
      // Salesforce has the batch and may be working on it. It stays `sent`, so the next start checks on it
      // instead of sending the same records again.
      throw new MigrationPausedError(
        status === 401
          ? EXPIRED_MESSAGE
          : `A Bulk API batch was sent but its result could not be read: ${message} Continue to check on it again.`,
      );
    }
    if (code && LIMIT_ERRORS.has(code)) {
      await resetBatchRows(context, batch);
      throw new MigrationPausedError(`The target org refused the request: ${message}`);
    }
    if (status === 401) {
      await resetBatchRows(context, batch);
      throw new MigrationPausedError(EXPIRED_MESSAGE);
    }
    if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      // Salesforce rejected the whole request, so nothing was written
      await settleBatch(
        context,
        batch,
        items.map(() => ({ id: null, success: false, errors: [{ code: code ?? 'REQUEST_REJECTED', message }] })),
        state,
      );
      state.done += items.length;
      return;
    }
    state.consecutiveFailures++;
    if (status === 429) {
      // Turned away before anything ran, so it only has to be sent again later
      await resetBatchRows(context, batch);
    } else {
      // No answer: the records may or may not have been written
      await reconcileBatch(context, batch);
    }
    if (state.consecutiveFailures >= MAX_CONSECUTIVE_REQUEST_FAILURES) {
      throw new Error(`Stopped after ${MAX_CONSECUTIVE_REQUEST_FAILURES} requests in a row failed. Last error: ${message}`);
    }
    if (batch.bulkJobId) {
      // The job was closed to find out what became of the batch
      delete state.bulkJobs[op];
    }
    state.needsAnotherRound = true;
    await pausableSleep(context, Math.min(timing.retryDelayMs * 2 ** state.consecutiveFailures, 30_000));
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

const getLostRequestMessage = (waitMs: number) =>
  `The connection was lost. Making sure the last request is over before it is sent again (up to ${Math.ceil(waitMs / 60_000)} min)`;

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
 * An update whose response never arrived. Each record is read again and compared with the values from before the
 * update and the ones it was going to write:
 *
 * - One of the new values is there: the update was applied. Fields that hold something else by now were changed by
 *   automation or by someone, so what was sent is kept as the run's own value and undo will not overwrite them.
 * - Everything is as it was: the update was not applied, and the record is written again. This is only certain once the
 *   request is too old to still be running. One that is saved after its before image was dropped could not be undone.
 * - Neither: somebody changed the record in the meantime. Writing it now would lose that, so the user decides.
 */
async function reconcileUpdateBatch(context: EngineContext, batch: LedgerBatch): Promise<void> {
  const { ledger, staging, timing } = context;
  const { sobject, beforeChunk } = batch;
  const rows = (await ledger.getRecords(batch.sourceIds)).map((row) => (row && row.batchId === batch.id ? row : undefined));
  const getType = getFieldTypeLookup(context, sobject);
  const before = beforeChunk === undefined ? [] : await staging.readChunk('before', sobject, beforeChunk);
  const intended = beforeChunk === undefined ? [] : await readIntended(context, sobject, beforeChunk);
  const fields = Array.from(new Set(rows.flatMap((row, i) => (row ? getImageFields(before[i]) : []))));
  const targetIds = rows.map((row) => row?.targetId).filter((targetId): targetId is string => !!targetId);
  let current = new Map<string, SfRecord>();
  const hasValue = (row: LedgerRecord, fieldName: string, value: unknown) =>
    valuesEqual(current.get(to15(row.targetId ?? ''))?.[fieldName], value, getType(fieldName));
  const isUpdateApplied = (row: LedgerRecord, i: number) =>
    !!row.targetId &&
    current.has(to15(row.targetId)) &&
    !!intended[i] &&
    getImageFields(before[i]).some((fieldName) => hasValue(row, fieldName, intended[i][fieldName]));
  while (fields.length) {
    checkpoint(context);
    const waitMs = batch.sentAt + timing.lostRequestMs - Date.now();
    current = await fetchCurrentValues(context, sobject, targetIds, fields);
    // The records of a request are saved together, so one that was updated says that the request is over
    if (waitMs <= 0 || rows.some((row, i) => row && isUpdateApplied(row, i))) {
      break;
    }
    context.progress({ step: 'reconcile', sobject, message: getLostRequestMessage(waitMs) });
    await pausableSleep(context, Math.min(waitMs, timing.lostRequestPollMs));
  }

  const after: SfRecord[] = batch.sourceIds.map(() => ({}));
  const changes: { sourceId: string; patch: RowPatch }[] = [];
  rows.forEach((row, i) => {
    if (!row) {
      return;
    }
    const { sourceId } = row;
    const imageFields = getImageFields(before[i]);
    const now = row.targetId ? current.get(to15(row.targetId)) : undefined;
    if (isUpdateApplied(row, i)) {
      after[i] = Object.fromEntries(imageFields.map((fieldName) => [fieldName, intended[i][fieldName] ?? null]));
      changes.push({
        sourceId,
        patch: {
          batchId: undefined,
          attempts: row.attempts + 1,
          ...(batch.purpose === 'load' || row.state === 'unchanged'
            ? { state: 'updated' as const, action: 'update' as const, error: undefined }
            : {}),
          ...(batch.purpose === 'patch' ? { pendingPatch: batch.keepPending?.[sourceId] ?? [], patchError: undefined } : {}),
        },
      });
      return;
    }
    const patch: RowPatch = { batchId: undefined, beforeImages: withoutBatchImage(row, batch) };
    if (now && imageFields.some((fieldName) => !hasValue(row, fieldName, before[i][fieldName]))) {
      const error: RecordError = {
        code: CHANGED_MEANWHILE_CODE,
        message:
          batch.purpose === 'load'
            ? 'Response lost, and the record was changed in the target org since. Check it there, then update it or skip it.'
            : 'Response lost, and the record was changed in the target org since, so its lookups were not updated. Check them there.',
      };
      changes.push({
        sourceId,
        patch:
          batch.purpose === 'load'
            ? { ...patch, state: 'unknown', candidateTargetIds: row.targetId ? [row.targetId] : [], error }
            : { ...patch, patchError: error },
      });
      return;
    }
    changes.push({ sourceId, patch });
  });
  if (beforeChunk !== undefined && after.some((values) => Object.keys(values).length)) {
    await staging.writeChunk('after', sobject, beforeChunk, after);
  }
  await ledger.commitBatch({ ...batch, state: 'settled', settledAt: Date.now() }, changes);
  if (batch.purpose === 'load') {
    const applied = new Set(changes.filter(({ patch }) => patch.state === 'updated').map(({ sourceId }) => sourceId));
    await rememberTargets(
      context,
      rows.filter((row): row is LedgerRecord => !!row && applied.has(row.sourceId)),
    );
  }
}

const unknownInsertError: RecordError = {
  code: 'UNKNOWN_OUTCOME',
  message:
    'Response lost: this record may have been created. Check the target org, then match it to the record it became, create it, or skip it.',
};

/**
 * An insert whose response never arrived. Salesforce gives no way to ask what became of a request, and nothing
 * written to a record ties it to the request that created it, so there are only two honest answers:
 *
 * - The running user created no record of this object since the request was sent, other than the ones this run
 *   already knows about, and the request is too old to still be running. Then it did not arrive and the records are
 *   sent again. Until then the run waits: a slow request can commit after a query has come back empty.
 * - Anything else. The records are marked `unknown` for the user to decide, with the records that look like them
 *   offered as possible matches. Looking alike is not proof: another import by the same user can have created the
 *   record, and automation can have changed the one this run created. A record claimed on a guess would be
 *   deleted by undo, and children would be attached to it.
 */
async function reconcileInsertBatch(context: EngineContext, batch: LedgerBatch): Promise<void> {
  const { ledger, target, plan, targetInfo, recipe, timing } = context;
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
  const payloads = new Map<string, SfRecord>();
  if (objectPlan) {
    const staged = await readStagedRecords(context, batch.sobject, rows);
    const bindings = await bindLookups(context, collectLookupValues(objectPlan, Array.from(staged.values())));
    staged.forEach((record, sourceId) => {
      payloads.set(sourceId, transformRecord(context, objectPlan, record, bindings).payload);
    });
  }
  const usedFields = new Set(Array.from(payloads.values()).flatMap((payload) => Object.keys(payload)));
  const fields = (objectPlan?.fields ?? [])
    .filter(({ role, type, target: targetField }) => role === 'value' && FINGERPRINT_TYPES.has(type) && usedFields.has(targetField))
    .sort((fieldA, fieldB) => Number(fieldB.source === objectPlan.nameField) - Number(fieldA.source === objectPlan.nameField))
    .slice(0, MAX_FINGERPRINT_FIELDS);

  // Records an earlier batch of this run created are accounted for
  const accountedFor = new Set<string>();
  await ledger.iterateRecords({ sobject: batch.sobject, states: ['created'] }, async (createdRows) => {
    createdRows.forEach(({ targetId }) => targetId && accountedFor.add(to15(targetId)));
  });
  const { clockSkewMs = 0 } = await ledger.getRun();
  const since = new Date(batch.sentAt + clockSkewMs - RECONCILE_SKEW_MS).toISOString();
  // With audit fields carried over, a record this run created does not say so in CreatedById or CreatedDate
  const canBeFound =
    !recipe.options.preserveAuditFields && pickTargetFields(context, batch.sobject, ['CreatedById', 'CreatedDate']).length === 2;
  const lookalikes = new Map<string, string[]>();
  let nothingWasCreated = false;
  while (canBeFound) {
    checkpoint(context);
    lookalikes.clear();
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
    if (unexplained || seen >= RECONCILE_MAX_CANDIDATES) {
      break;
    }
    const waitMs = batch.sentAt + timing.lostRequestMs - Date.now();
    if (waitMs <= 0) {
      nothingWasCreated = true;
      break;
    }
    context.progress({
      step: 'reconcile',
      sobject: batch.sobject,
      message: getLostRequestMessage(waitMs),
    });
    await pausableSleep(context, Math.min(waitMs, timing.lostRequestPollMs));
  }

  await ledger.commitBatch(
    settled,
    rows.map(({ sourceId }) => {
      if (nothingWasCreated) {
        return { sourceId, patch: { state: 'pending', batchId: undefined } };
      }
      const payload = payloads.get(sourceId);
      const candidateTargetIds = fields.length && payload ? (lookalikes.get(fingerprint(payload, fields)) ?? []).slice(0, 20) : [];
      return {
        sourceId,
        patch: {
          state: 'unknown',
          candidateTargetIds,
          matchedBy: candidateTargetIds.length ? 'Created about when the request was sent' : undefined,
          error: unknownInsertError,
        },
      };
    }),
  );
}

/**
 * A Bulk API batch that was submitted without a receipt coming back. The job knows: once it is closed it takes no
 * more batches, so one that is not in its list by then never arrived.
 */
async function findLostBulkBatch(context: EngineContext, batch: LedgerBatch, jobId: string): Promise<BulkBatchRef | null> {
  const { target, ledger } = context;
  if (!target.bulkListBatches || !target.bulkCloseJob) {
    throw new MigrationPausedError('A Bulk API batch was sent without an answer, and this connection cannot look it up.');
  }
  try {
    await target.bulkCloseJob(jobId).catch((ex) => {
      // Refused because the job is closed already is fine; a job that may still be open could take the batch later
      const { status } = getErrorInfo(ex);
      if (!status || status >= 500 || status === 401 || status === 408 || status === 429) {
        throw ex;
      }
    });
    const known = new Set(
      [...(await ledger.listBatches('settled')), ...(await ledger.listBatches('sent'))]
        .filter(({ id, bulk }) => id !== batch.id && bulk?.jobId === jobId)
        .map(({ bulk }) => bulk?.batchId),
    );
    return (await target.bulkListBatches(jobId)).find(({ batchId }) => !known.has(batchId)) ?? null;
  } catch (ex) {
    throw new MigrationPausedError(
      `A Bulk API batch was sent without an answer and could not be looked up: ${getErrorInfo(ex).message} Continue to check on it again.`,
    );
  }
}

/** Finds out what happened to a batch whose response never arrived */
export async function reconcileBatch(context: EngineContext, batch: LedgerBatch): Promise<void> {
  if (batch.purpose === 'undo') {
    await context.ledger.putBatch({ ...batch, state: 'settled', settledAt: Date.now() });
    return;
  }
  if (batch.api === 'bulk' && (batch.bulk || batch.bulkJobId)) {
    const ref = batch.bulk ?? (await findLostBulkBatch(context, batch, batch.bulkJobId as string));
    if (!ref) {
      await resetBatchRows(context, batch);
      return;
    }
    // The Bulk API keeps the result of every row, so there is nothing to work out
    const found = { ...batch, bulk: ref };
    await context.ledger.putBatch(found);
    await settleBatch(context, found, await waitForBulkBatch(context, found, ref));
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
