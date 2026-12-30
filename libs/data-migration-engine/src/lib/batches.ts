import type { EngineContext } from './context';
import { checkpoint, pausableSleep, pickTargetFields } from './context';
import { toCsv } from './csv';
import { createRunningEditCheck, findEditedBeforeUpdate, getEditedPatch } from './edit-check';
import { fetchCurrentValues, isSourceRecordId } from './match';
import { getLostInsertPatch } from './own-decisions';
import type { RowPatch } from './prepare';
import {
  addMs,
  CLOCK_TOLERANCE_MS,
  getElapsedMs,
  getMsSinceSent,
  getSentAtServerMs,
  getSentMoment,
  getSettledPatch,
  isClockKnown,
  learnClock,
  markRequestStart,
  markSent,
  type Moment,
  now,
  parseServerDate,
  syncClock,
  toServerIso,
} from './server-clock';
import { getKeyPrefix, to15 } from './soql';
import { hasLostInsert, mayHaveBeenUpdated, STATES_WITHOUT_WRITE } from './stored-fields';
import { bindLookups, collectLookupValues, readStagedRecords, transformRecord, valuesEqual } from './transform';
import type {
  BulkBatchRef,
  BulkBatchStatus,
  CollectionResult,
  FieldPlan,
  IdMapPut,
  IdMapRun,
  LedgerBatch,
  LedgerRecord,
  ObjectPlan,
  RecordError,
  RecordState,
  RunOptions,
  ServerMs,
  SfRecord,
} from './types';
import { BOUND_STATES, MigrationPausedError } from './types';
import { canSeeEveryRecord } from './visibility';
import { getHistoryKey, isWrite } from './write-log';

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
/** Codes that come with a failure on the side of Salesforce, after which the request may have been carried out */
const UNCLEAR_CODES = new Set([
  'UNKNOWN_EXCEPTION',
  'SERVER_UNAVAILABLE',
  'REQUEST_RUNNING_TOO_LONG',
  'QUERY_TIMEOUT',
  'Unknown',
  'Timeout',
  'InternalServerError',
]);
const EXPIRED_SESSION_CODES = new Set(['INVALID_SESSION_ID', 'InvalidSessionId']);
const EXPIRED_MESSAGE = 'The connection to the target org expired. Reconnect the org, then continue.';

let batchCounter = 0;
function newBatchId() {
  return `${Date.now().toString(36)}-${(batchCounter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface SendItem {
  row: LedgerRecord;
  payload: SfRecord;
  patch: RowPatch;
  /** The old values, kept for undo. Not needed for a record the run created. */
  before?: SfRecord;
  /** What the target had in the fields that are written when the update was worked out */
  current?: SfRecord;
  /** `PassState.requests` at that time */
  comparedAt?: number;
  /** Lookups this update does not fill in, which stay pending when it succeeds */
  keepPending?: string[];
}

/** What is shared by the batches of one object while it is loaded */
export interface PassState {
  /** Goes up with every step that takes time, so an update knows whether the target was just read or some time ago */
  requests: number;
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
  requests: 0,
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

const isExpiredSession = ({ status, code }: ReturnType<typeof getErrorInfo>) => status === 401 || EXPIRED_SESSION_CODES.has(code ?? '');

/**
 * Whether a failed request was certainly turned away. A 4xx alone does not say so: a connection that is lost while the
 * answer is read, or an answer that is cut off, can arrive as one too, after everything was written. The error code of
 * Salesforce does, and so does a request that was too large to be read.
 */
function isRefused({ status, code }: ReturnType<typeof getErrorInfo>) {
  return status === 413 || (!!status && status >= 400 && status < 500 && status !== 408 && !!code && !UNCLEAR_CODES.has(code));
}

/** Before images also carry what identifies the record, which is never one of the values that were written */
const IMAGE_META_FIELDS = new Set(['Id', 'LastModifiedDate', 'LastModifiedById']);

export function getImageFields(image: SfRecord | undefined) {
  return Object.keys(image ?? {}).filter((fieldName) => !IMAGE_META_FIELDS.has(fieldName));
}

const fieldTypesByDescribe = new WeakMap<object, Map<string, string>>();

export function getFieldTypeLookup(context: Pick<EngineContext, 'targetDescribes'>, sobject: string) {
  const describe = context.targetDescribes[sobject];
  const types =
    (describe && fieldTypesByDescribe.get(describe)) ?? new Map(describe?.fields.map(({ name, type }) => [name, type as string]));
  if (describe) {
    fieldTypesByDescribe.set(describe, types);
  }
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

type RememberedRow = Pick<
  LedgerRecord,
  'sourceId' | 'sobject' | 'hasTypedId' | 'state' | 'decision' | 'decisionIsOutcome' | 'isConfirmedInsert' | 'targetId' | 'beforeImages'
>;

/** Ids typed into a package may mean something else in the next one, so nothing is remembered by them */
export const getRememberedSourceId = (
  { plan }: Pick<EngineContext, 'plan'>,
  { sourceId, sobject, hasTypedId }: Pick<LedgerRecord, 'sourceId' | 'sobject' | 'hasTypedId'>,
) => (hasTypedId || !isSourceRecordId(plan, sobject, sourceId) ? '' : sourceId);

/** What the Id map keeps of these records */
function toIdMapRows(context: Pick<EngineContext, 'plan'>, rows: RememberedRow[], replaced?: Map<string, string[]>): IdMapPut[] {
  return rows.flatMap((row) => {
    const { sobject, state, decision, decisionIsOutcome, isConfirmedInsert, targetId } = row;
    if (!targetId || !BOUND_STATES.includes(state)) {
      return [];
    }
    // A record the user confirmed as the outcome of a lost insert counts as unchanged, but the run did create it
    const isLostInsert = !!isConfirmedInsert || (state === 'unchanged' && decision?.kind === 'link' && !!decisionIsOutcome);
    const isLinked = state === 'linked' && decision?.kind === 'link';
    const isWritten = state === 'created' || state === 'updated' || isLostInsert;
    const sourceId = getRememberedSourceId(context, row);
    if (!sourceId && !isWritten) {
      return [];
    }
    const isChosen = decision?.kind === 'target' || (decision?.kind === 'create' && state === 'created') || isLostInsert;
    const kind = state === 'created' || isLostInsert ? 'inserted' : isWritten ? 'updated' : isLinked ? 'linked' : 'matched';
    const replacedIds = replaced?.get(row.sourceId);
    return [
      {
        sourceId,
        targetId,
        sobject,
        isWritten,
        kind,
        ...(isLinked ? { isLinked } : {}),
        ...(isChosen ? { isChosen } : {}),
        ...(replacedIds?.length ? { replacedIds } : {}),
      },
    ];
  });
}

/** Users and queues are never inserted, so nobody has to keep them */
const isUserOrGroupId = (id: string) => ['005', '00G'].includes(getKeyPrefix(id));

/** What the lookups of updated records pointed at before the run, by source Id. An earlier migration may have inserted it. */
async function readReplacedIds(
  context: Pick<EngineContext, 'staging' | 'targetDescribes'>,
  rows: Pick<LedgerRecord, 'sourceId' | 'sobject' | 'beforeImages'>[],
): Promise<Map<string, string[]>> {
  const output = new Map<string, string[]>();
  const chunks = new Map<string, SfRecord[]>();
  for (const { sourceId, sobject, beforeImages = [] } of rows) {
    const getType = getFieldTypeLookup(context, sobject);
    const ids = new Set<string>();
    for (const image of beforeImages) {
      const [chunk, index] = image.split(':').map(Number);
      const key = `${sobject}:${chunk}`;
      if (!chunks.has(key)) {
        chunks.set(key, await context.staging.readChunk('before', sobject, chunk));
      }
      const values = chunks.get(key)?.[index];
      getImageFields(values)
        .filter((fieldName) => values?.[fieldName] && getType(fieldName) === 'reference' && !isUserOrGroupId(values[fieldName]))
        .forEach((fieldName) => ids.add(to15(values?.[fieldName])));
    }
    output.set(sourceId, Array.from(ids));
  }
  return output;
}

async function getIdMapRun(context: Pick<EngineContext, 'ledger'>): Promise<IdMapRun> {
  const { id, recipe } = await context.ledger.getRun();
  return { id, name: recipe.name, serverMs: now(context).serverMs };
}

/**
 * Remembers what each source record became, so a later migration between the same two orgs finds it again, and logs what
 * this run did with it. Called before the outcome is stored in the ledger: a crash in between leaves the outcome open,
 * while the other way round nothing would say that the records are missing from the history. Never stops the run, whose
 * results are known.
 */
export async function rememberTargets(
  context: Pick<EngineContext, 'plan' | 'idMap' | 'sourceOrgId' | 'targetInfo' | 'targetDescribes' | 'ledger' | 'staging' | 'logger'>,
  rows: RememberedRow[],
) {
  const { idMap, sourceOrgId, targetInfo, ledger, logger } = context;
  if (!idMap || !sourceOrgId || !toIdMapRows(context, rows).length) {
    return;
  }
  try {
    const known = toIdMapRows(context, rows, await readReplacedIds(context, rows));
    const remembered = known.filter(({ sourceId }) => sourceId);
    const sourceIds = remembered.map(({ sourceId }) => sourceId);
    const previous = await idMap.getEntries(sourceOrgId, targetInfo.orgId, sourceIds);
    const stored = await ledger.getRecords(sourceIds);
    // Stored before the entries are replaced, for `completeHistory`. The first entry that was replaced counts: when
    // this is done again after a crash, the one that is there now is the run's own.
    await ledger.updateRecords(
      remembered.flatMap(({ sourceId, targetId }, i): { sourceId: string; patch: RowPatch }[] => {
        const entry = previous[i];
        return entry && to15(entry.targetId) !== to15(targetId) && !stored[i]?.replacedTargetId
          ? [{ sourceId, patch: { replacedTargetId: entry.targetId } }]
          : [];
      }),
    );
    await idMap.put(sourceOrgId, targetInfo.orgId, known, await getIdMapRun(context));
  } catch (ex) {
    logger.warn('What the records became could not be remembered', { message: getErrorInfo(ex).message });
    // Tried again by the next load or undo, and when the migration is opened
    await ledger.patchRun({ isHistoryIncomplete: true }).catch(() => undefined);
  }
}

/** Keeps that the user skipped these records, with what they were asked. Without a question it is forgotten. */
export async function rememberSkips(
  context: Pick<EngineContext, 'plan' | 'idMap' | 'sourceOrgId' | 'targetInfo' | 'ledger'>,
  rows: { row: LedgerRecord; question: string | undefined; isTakenBack?: boolean }[],
) {
  const { idMap, sourceOrgId, targetInfo } = context;
  const skips = rows.flatMap(({ row, question, isTakenBack }): IdMapPut[] => {
    const sourceId = getRememberedSourceId(context, row);
    return sourceId
      ? [{ sourceId, targetId: '', sobject: row.sobject, kind: 'skipped', question, ...(isTakenBack ? { isTakenBack } : {}) }]
      : [];
  });
  if (idMap && sourceOrgId && skips.length) {
    await idMap.put(sourceOrgId, targetInfo.orgId, skips, await getIdMapRun(context));
  }
}

/** Keeps that these records stay as they are although the run was undone, so an earlier one does not wait for that */
export async function rememberLeft(
  context: Pick<EngineContext, 'plan' | 'idMap' | 'sourceOrgId' | 'targetInfo' | 'ledger'>,
  rows: LedgerRecord[],
) {
  const { idMap, sourceOrgId, targetInfo, ledger } = context;
  const left = rows.flatMap((row) =>
    row.targetId ? [{ sourceId: getRememberedSourceId(context, row), targetId: row.targetId, isLeft: true }] : [],
  );
  if (idMap && sourceOrgId && left.length) {
    await idMap.remove(sourceOrgId, targetInfo.orgId, left, (await ledger.getRun()).id);
  }
}

/** A record that undo could not take back is still written, and its state does not say so any more */
const withWrittenState = (row: LedgerRecord): LedgerRecord =>
  row.state === 'undoFailed' ? { ...row, state: row.action === 'insert' ? 'created' : 'updated' } : withPossibleUpdate(row);

/**
 * Adds what is missing from the history of this run, and what it was about to replace. Going by the log and not by the
 * entries: one can be there already although this run did not get to log that it wrote the record. Any other entry may
 * belong to a later migration, so it stays, and so does the order in which the records were written.
 */
export async function completeHistory(
  context: Pick<
    EngineContext,
    'plan' | 'idMap' | 'sourceOrgId' | 'targetInfo' | 'targetDescribes' | 'ledger' | 'staging' | 'logger' | 'timing'
  >,
) {
  const { idMap, sourceOrgId, targetInfo, ledger, logger } = context;
  if (!idMap || !sourceOrgId) {
    return;
  }
  try {
    const run = await getIdMapRun(context);
    const batches = await ledger.listBatches('settled');
    const writtenAt = new Map(batches.map(({ id, sentAtServerMs, completedAtServerMs }) => [id, completedAtServerMs ?? sentAtServerMs]));
    // A record whose response was lost no longer names its batch. The last one it was sent in is the one that wrote it.
    const lastBatchIds = new Map(
      batches
        .filter(({ purpose }) => purpose !== 'undo')
        .sort((batchA, batchB) => batchA.sentAt - batchB.sentAt)
        .flatMap(({ id, sourceIds }) => sourceIds.map((sourceId): [string, string] => [sourceId, id])),
    );
    const getKey = (sourceId: string, targetId: string) => `${getHistoryKey(sourceId)}|${to15(targetId)}`;
    await ledger.iterateRecords({ states: [...BOUND_STATES, ...STATES_WITHOUT_WRITE, 'unknown', 'undoFailed'] }, async (page) => {
      const known = page.flatMap((stored) => {
        const row = withWrittenState(stored);
        return toIdMapRows(context, [row]).map((put) => ({ put, row }));
      });
      const targetIds = known.map(({ put }) => put.targetId);
      const logged = new Set(
        (known.length ? await idMap.getWrites(targetInfo.orgId, targetIds) : [])
          .filter((write) => write.runId === run.id && isWrite(write))
          .map(({ sourceId, targetId }) => getKey(sourceId, targetId)),
      );
      const entries = await idMap.getEntries(
        sourceOrgId,
        targetInfo.orgId,
        known.map(({ put }) => put.sourceId),
      );
      const missing = known.flatMap(({ put, row: { sourceId, batchId = lastBatchIds.get(sourceId), replacedTargetId } }, i) => {
        const entry = entries[i];
        const isReplaced = !!entry && !!replacedTargetId && to15(entry.targetId) === to15(replacedTargetId);
        const isMissing = put.isWritten ? !logged.has(getKey(put.sourceId, put.targetId)) : !entry || isReplaced;
        return isMissing
          ? [{ ...put, isLate: true, writtenAtServerMs: batchId ? writtenAt.get(batchId) : undefined, replacedTargetId }]
          : [];
      });
      if (missing.length) {
        const missingIds = new Set(missing.map(({ sourceId, targetId }) => getKey(sourceId, targetId)));
        const missingRows = known.filter(({ put }) => missingIds.has(getKey(put.sourceId, put.targetId)));
        const replaced = await readReplacedIds(
          context,
          missingRows.map(({ row }) => row),
        );
        const replacedByKey = new Map(missingRows.map(({ put, row }) => [getKey(put.sourceId, put.targetId), replaced.get(row.sourceId)]));
        await idMap.put(
          sourceOrgId,
          targetInfo.orgId,
          missing.map((put) => ({ ...put, replacedIds: replacedByKey.get(getKey(put.sourceId, put.targetId)) })),
          run,
        );
      }
    });
    if ((await ledger.getRun()).isHistoryIncomplete) {
      await ledger.patchRun({ isHistoryIncomplete: undefined });
    }
  } catch (ex) {
    logger.warn('What the records became could not be remembered', { message: getErrorInfo(ex).message });
  }
}

/** Only when something could not be logged, because it looks at every record of the run */
export async function repairHistory(context: Parameters<typeof completeHistory>[0]) {
  if ((await context.ledger.getRun()).isHistoryIncomplete) {
    await completeHistory(context);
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

/**
 * An update without an answer may have been applied. Other migrations have to know that this one may have written the
 * record, whatever its state says.
 */
const withPossibleUpdate = (row: LedgerRecord): LedgerRecord =>
  (row.state === 'unknown' || STATES_WITHOUT_WRITE.includes(row.state)) && mayHaveBeenUpdated(row) && row.decision?.kind !== 'link'
    ? { ...row, state: 'updated' }
    : row;

/** The records a batch wrote or may have written, as they will be once its changes are stored */
function applyChanges(rows: (LedgerRecord | undefined)[], changes: { sourceId: string; patch: RowPatch }[]): LedgerRecord[] {
  const patches = new Map(changes.map(({ sourceId, patch }) => [sourceId, patch]));
  return rows.flatMap((row) => {
    const patch = row && patches.get(row.sourceId);
    const changed = row && patch && withPossibleUpdate({ ...row, ...patch });
    return changed?.state === 'created' || changed?.state === 'updated' ? [changed] : [];
  });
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
          batch.op === 'insert' ? { ...getLostInsertPatch(row), error: unknownInsertError } : { state: 'failed', error: NO_RESULT_ERROR },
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
  await rememberTargets(context, applyChanges(rows, changes));
  // One transaction: after a crash a batch is either still `sent` with its rows untouched, or `settled` with them
  const settled: LedgerBatch = { ...batch, ...getSettledPatch(context, batch) };
  await context.ledger.commitBatch(settled, changes);
  return settled;
}

/** An empty value in a Bulk API file. A text that reads the same cannot be told apart from it. */
const BULK_NULL = '#N/A';
const hasBulkNullText = ({ payload }: SendItem) =>
  Object.values(payload).some((value) => typeof value === 'string' && value.trim().toUpperCase() === BULK_NULL);

function toBulkCsv(payloads: SfRecord[]): string {
  const header = Array.from(new Set(payloads.flatMap((payload) => Object.keys(payload))));
  return toCsv(
    header,
    payloads.map((payload) => header.map((fieldName) => (payload[fieldName] === null ? BULK_NULL : payload[fieldName]))),
  );
}

/** Salesforce keeps the results of a Bulk API batch for seven days */
const BULK_RESULTS_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether the results will never be there. Anything else, a limit or an expired session, may work the next time. */
function areResultsGone(context: EngineContext, batch: LedgerBatch, ex: unknown) {
  const { status, code, message } = getErrorInfo(ex);
  const isTimeKnown = isClockKnown(context) && getSentAtServerMs(context, batch) !== undefined;
  // Nothing is sent again either way, so the clock of this device is good enough when it is all there is
  const ageMs = isTimeKnown ? getMsSinceSent(context, batch) : Date.now() - batch.sentAt;
  return (
    (status === 404 && !!code) ||
    /^(InvalidBatch|NOT_FOUND)$/i.test(code ?? '') ||
    /InvalidBatch\b/i.test(message) ||
    (!!status && status >= 400 && status < 500 && status !== 401 && ageMs > BULK_RESULTS_KEPT_MS)
  );
}

/** The result of each record of a batch that is over. Records without one may or may not have been saved. */
async function readBulkResults(
  context: EngineContext,
  batch: LedgerBatch,
  ref: BulkBatchRef,
  { state, message, processed }: BulkBatchStatus,
): Promise<CollectionResult[]> {
  // A batch that failed can have saved some of its records. Only when none was looked at is it certain that none was.
  if (processed === 0 ? state !== 'completed' : state === 'notProcessed' && processed === undefined) {
    return batch.sourceIds.map(() => ({
      id: null,
      success: false,
      errors: [{ code: 'BULK_BATCH_FAILED', message: message || 'The Bulk API batch failed' }],
    }));
  }
  try {
    return (await context.target.bulkResults?.(ref)) ?? [];
  } catch (ex) {
    if (!areResultsGone(context, batch, ex)) {
      throw ex;
    }
    context.logger.warn('The results of a Bulk API batch are not available', { sobject: batch.sobject, state });
    return [];
  }
}

async function waitForBulkBatch(
  context: EngineContext,
  batch: LedgerBatch,
  ref: BulkBatchRef,
): Promise<{ results: CollectionResult[]; completedAtServerMs?: ServerMs }> {
  const { target, timing } = context;
  if (!target.bulkPoll || !target.bulkResults) {
    throw new Error('Bulk API is not available for this org');
  }
  const startedAt = now(context);
  let delay = timing.bulkPollMs;
  for (;;) {
    checkpoint(context);
    const status = await target.bulkPoll(ref);
    if (status.state === 'completed' || status.state === 'failed' || status.state === 'notProcessed') {
      return { results: await readBulkResults(context, batch, ref, status), completedAtServerMs: status.completedAtServerMs };
    }
    if (getElapsedMs(startedAt) > timing.bulkTimeoutMs) {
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
    state.requests++;
    state.bulkJobs[op] = await context.target.bulkCreateJob(op, sobject, { serial: context.recipe.options.bulkSerial });
    return true;
  } catch (ex) {
    const info = getErrorInfo(ex);
    const { status, code, message } = info;
    if (isExpiredSession(info)) {
      throw new MigrationPausedError(EXPIRED_MESSAGE);
    }
    if (!isRefused(info) || status === 429 || (code && LIMIT_ERRORS.has(code))) {
      throw new MigrationPausedError(`A Bulk API job could not be opened: ${message}`);
    }
    context.logger.info('The Bulk API refused the object, using Collections', { sobject, code });
    state.bulkRefused = true;
    return false;
  }
}

/**
 * Updates wait for the requests before them, and the target can be edited in that time. Reads the values again and
 * returns the updates that still replace what they were compared with, with that as the old values undo puts back.
 * The other records stay as they are and are worked out again in the next round.
 */
async function dropOutdatedUpdates(context: EngineContext, sobject: string, state: PassState, items: SendItem[]): Promise<SendItem[]> {
  const isOutdated = ({ current, comparedAt }: SendItem) => !!current && comparedAt !== state.requests;
  const toCheck = items.filter(isOutdated);
  if (!toCheck.length) {
    return items;
  }
  const getType = getFieldTypeLookup(context, sobject);
  const values = await fetchCurrentValues(
    context,
    sobject,
    toCheck.map(({ payload }) => payload.Id),
    Array.from(new Set(toCheck.flatMap(({ current }) => getImageFields(current)))),
  );
  const toCheckRows = toCheck.map(({ row }) => row).filter(({ state: rowState }) => rowState === 'created');
  const editedBefore = toCheckRows.length
    ? await findEditedBeforeUpdate(context, sobject, toCheckRows, values, await createRunningEditCheck(context))
    : new Map<string, RecordError>();
  const output = items.flatMap((item): SendItem[] => {
    if (!isOutdated(item)) {
      return [item];
    }
    const { current, before, payload } = item;
    const now = values.get(to15(payload.Id));
    const fields = getImageFields(current);
    if (!now || fields.some((fieldName) => !valuesEqual(now[fieldName], current?.[fieldName], getType(fieldName)))) {
      return [];
    }
    const image = {
      Id: now.Id,
      LastModifiedDate: now.LastModifiedDate,
      LastModifiedById: now.LastModifiedById,
      ...pickValues(now, fields),
    };
    return [{ ...item, before: before && image, patch: { ...item.patch, ...getEditedPatch(editedBefore, item.row) } }];
  });
  state.needsAnotherRound ||= output.length < items.length;
  return output;
}

const pickValues = (record: SfRecord, fields: string[]): SfRecord =>
  Object.fromEntries(fields.map((fieldName) => [fieldName, record[fieldName] ?? null]));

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
  allItems: SendItem[],
  useBulk: boolean,
): Promise<void> {
  if (!allItems.length) {
    return;
  }
  const { ledger, target, recipe, staging, timing } = context;
  const { sobject } = objectPlan;
  const sendAsCollections = async (items: SendItem[]) => {
    for (let i = 0; i < items.length; i += recipe.options.batchSize) {
      await sendBatch(context, objectPlan, state, op, purpose, items.slice(i, i + recipe.options.batchSize), false);
    }
  };
  if (useBulk && allItems.some(hasBulkNullText)) {
    const others = allItems.filter((item) => !hasBulkNullText(item));
    await sendBatch(context, objectPlan, state, op, purpose, others, useBulk);
    await sendAsCollections(allItems.filter(hasBulkNullText));
    return;
  }
  if (useBulk && !(await ensureBulkJob(context, sobject, op, state))) {
    await sendAsCollections(allItems);
    return;
  }
  const bodyBytes = new TextEncoder().encode(JSON.stringify(allItems.map(({ payload }) => payload))).length;
  if (bodyBytes > (useBulk ? MAX_BULK_BODY_BYTES : MAX_COLLECTION_BODY_BYTES) && allItems.length > 1) {
    const middle = Math.ceil(allItems.length / 2);
    await sendBatch(context, objectPlan, state, op, purpose, allItems.slice(0, middle), useBulk);
    await sendBatch(context, objectPlan, state, op, purpose, allItems.slice(middle), useBulk);
    return;
  }
  checkpoint(context);
  const items = op === 'update' ? await dropOutdatedUpdates(context, sobject, state, allItems) : allItems;
  if (!items.length) {
    return;
  }
  state.requests++;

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
  await syncClock(context);
  const newestBefore = op === 'insert' && !useBulk ? await findNewestBefore(context, sobject) : undefined;
  let batch: LedgerBatch = {
    id: batchId,
    sobject,
    api: useBulk ? 'bulk' : 'collections',
    op,
    purpose,
    sourceIds: items.map(({ row }) => row.sourceId),
    state: 'sent',
    ...markSent(context, batchId),
    ...(useBulk ? { bulkJobId: state.bulkJobs[op] } : {}),
    ...(beforeChunk !== null ? { beforeChunk } : {}),
    ...(Object.keys(keepPending).length ? { keepPending } : {}),
    ...(newestBefore !== undefined ? { newestBefore } : {}),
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

  batch = await markRequestStart(context, batch);

  let results: CollectionResult[];
  try {
    if (useBulk && target.bulkSubmit && batch.bulkJobId) {
      const ref = await target.bulkSubmit(batch.bulkJobId, toBulkCsv(items.map(({ payload }) => payload)));
      batch = { ...batch, bulk: ref };
      await ledger.putBatch(batch);
      const outcome = await waitForBulkBatch(context, batch, ref);
      results = outcome.results;
      batch = { ...batch, completedAtServerMs: outcome.completedAtServerMs };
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
    const info = getErrorInfo(ex);
    const { status, code, message } = info;
    context.logger.warn('A request failed', { sobject, op, status, code });
    if (batch.bulk) {
      // Salesforce has the batch and may be working on it. It stays `sent`, so the next start checks on it
      // instead of sending the same records again.
      throw new MigrationPausedError(
        isExpiredSession(info)
          ? EXPIRED_MESSAGE
          : `A Bulk API batch was sent but its result could not be read: ${message} Continue to check on it again.`,
      );
    }
    if (code && LIMIT_ERRORS.has(code)) {
      await resetBatchRows(context, batch);
      throw new MigrationPausedError(`The target org refused the request: ${message}`);
    }
    if (isExpiredSession(info)) {
      await resetBatchRows(context, batch);
      throw new MigrationPausedError(EXPIRED_MESSAGE);
    }
    if (isRefused(info) && status !== 429) {
      // The whole request was rejected, so nothing was written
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
  const answered = now(context);
  const settled = await settleBatch(context, batch, results, state);
  await learnClockFromRecord(context, settled, results, answered);
  state.done += items.length;
  context.progress({ step: purpose, sobject, done: state.done, total: state.total });
}

/** A record that was just created says what time it is in the org, for a client that cannot ask */
async function learnClockFromRecord(context: EngineContext, batch: LedgerBatch, results: CollectionResult[], answered: Moment) {
  const { ledger, target, recipe, logger } = context;
  const { op, api, sobject } = batch;
  const sent = getSentMoment(context, batch);
  const created =
    op === 'insert' && api === 'collections' && !recipe.options.preserveAuditFields && results.find(({ success, id }) => success && id);
  if (!created || !sent || isClockKnown(context)) {
    return;
  }
  try {
    await target.queryPages(`SELECT Id, CreatedDate FROM ${sobject} WHERE Id = '${created.id}'`, async ([record]) => {
      const createdAt = parseServerDate(record?.CreatedDate);
      if (createdAt !== undefined) {
        learnClock(context, createdAt, sent, answered);
        await ledger.putBatch({ ...batch, ...getSettledPatch(context, batch, { settled: answered }) });
      }
    });
  } catch (ex) {
    logger.info('The clock of the target org could not be compared', { message: getErrorInfo(ex).message });
  }
}

/** With audit fields carried over, a record this run created does not say so in CreatedById or CreatedDate */
const canFindCreated = (context: EngineContext, sobject: string) =>
  !context.recipe.options.preserveAuditFields && pickTargetFields(context, sobject, ['CreatedById', 'CreatedDate']).length === 2;

/**
 * The last record the running user created before an insert, as long as the time in the org is not known. When the answer to
 * that insert is lost, "since then" can be told without a clock. Undefined when it could not be read.
 */
async function findNewestBefore(context: EngineContext, sobject: string): Promise<LedgerBatch['newestBefore']> {
  const { target, targetInfo, signal } = context;
  if (!canFindCreated(context, sobject) || isClockKnown(context)) {
    return undefined;
  }
  let newest: LedgerBatch['newestBefore'] = null;
  try {
    await target.queryPages(
      `SELECT Id, CreatedDate FROM ${sobject} WHERE CreatedById = '${targetInfo.userId}' ORDER BY CreatedDate DESC LIMIT 1`,
      async ([record]) => {
        newest = record ? { id: record.Id, createdDate: new Date(record.CreatedDate).toISOString() } : newest;
      },
      { signal },
    );
    return newest;
  } catch (ex) {
    checkpoint(context);
    context.logger.info('The last created record could not be read', { sobject, message: getErrorInfo(ex).message });
    return undefined;
  }
}

/** Puts the rows of a batch back so they are sent again, for requests that are known not to have run */
async function resetBatchRows(context: EngineContext, batch: LedgerBatch) {
  const rows = await context.ledger.getRecords(batch.sourceIds);
  await context.ledger.commitBatch(
    { ...batch, ...getSettledPatch(context, batch, { wroteNothing: true }) },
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
 * - The record is not found, and the user may not see all records: the update itself can have moved it out of sight.
 *   The user decides, and the old values are kept.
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
    await syncClock(context);
    // Before the records are read: what they say is only final when the request was over by then
    const waitMs = timing.lostRequestMs - getMsSinceSent(context, batch);
    current = await fetchCurrentValues(context, sobject, targetIds, fields);
    // The records of a request are saved together, so one that was updated says that the request is over
    if (waitMs <= 0 || rows.some((row, i) => row && isUpdateApplied(row, i))) {
      break;
    }
    context.progress({ step: 'reconcile', sobject, message: getLostRequestMessage(waitMs) });
    await pausableSleep(context, Math.min(waitMs, timing.lostRequestPollMs));
  }

  const mayBeHidden =
    rows.some((row, i) => row?.targetId && getImageFields(before[i]).length && !current.has(to15(row.targetId))) &&
    !(await canSeeEveryRecord(context, sobject));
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
    if (!now && mayBeHidden && imageFields.length) {
      const error: RecordError = {
        code: TARGET_NOT_FOUND_CODE,
        message: 'Response lost, and the record can no longer be found. It may have been updated and be hidden from the connected user.',
      };
      changes.push({
        sourceId,
        patch:
          batch.purpose === 'load'
            ? { batchId: undefined, state: 'unknown', candidateTargetIds: row.targetId ? [row.targetId] : [], error }
            : { batchId: undefined, patchError: error },
      });
      return;
    }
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
            ? // The first values stay: when the user has the record updated after all, undo goes back to those
              { batchId: undefined, state: 'unknown', candidateTargetIds: row.targetId ? [row.targetId] : [], error }
            : { batchId: undefined, beforeImages: withoutBatchImage(row, batch), patchError: error },
      });
      return;
    }
    changes.push({ sourceId, patch: { batchId: undefined, beforeImages: withoutBatchImage(row, batch) } });
  });
  if (beforeChunk !== undefined && after.some((values) => Object.keys(values).length)) {
    await staging.writeChunk('after', sobject, beforeChunk, after);
  }
  await rememberTargets(context, applyChanges(rows, changes));
  // The records of a request are saved together, and one that was edited since has a later date than the others
  const savedAt = rows
    .flatMap((row, i) => (row && isUpdateApplied(row, i) ? [parseServerDate(current.get(to15(row.targetId ?? ''))?.LastModifiedDate)] : []))
    .filter((serverMs) => serverMs !== undefined)
    .sort((dateA, dateB) => dateA - dateB);
  const found = { ...batch, completedAtServerMs: savedAt.at(0) };
  const mayStillRun = !savedAt.length && getMsSinceSent(context, batch) < timing.lostRequestMs;
  await ledger.commitBatch({ ...found, ...getSettledPatch(context, found, { mayStillRun }) }, changes);
}

const unknownInsertError: RecordError = {
  code: 'UNKNOWN_OUTCOME',
  message:
    'Response lost: this record may have been created. Check the target org, then match it to the record it became, create it, or skip it.',
};

const hiddenInsertError: RecordError = {
  code: 'UNKNOWN_OUTCOME',
  message:
    'Response lost: this record may have been created, but you may not be able to see it. Ask someone who sees all records, then match it, create it, or skip it.',
};

/**
 * The lookalikes that can be taken for the records of a lost insert. The same user can have made one of them by hand
 * while the request never arrived, so the batch as a whole has to show that it did: most of its records are there. A
 * single record shows nothing, and neither do lookalikes there are more of than records that were lost.
 */
function findInsertedIds(
  lostKeys: string[],
  lostCount: number,
  lookalikes: Map<string, string[]>,
  createdAtById: Map<string, ServerMs>,
): Set<string> {
  const lostByKey = new Map<string, number>();
  lostKeys.forEach((key) => lostByKey.set(key, (lostByKey.get(key) ?? 0) + 1));
  const insertedIds = Array.from(lostByKey).flatMap(([key, lost]) => {
    const created = (lookalikes.get(key) ?? []).filter((targetId) => createdAtById.has(targetId));
    return created.length <= lost ? created : [];
  });
  return new Set(insertedIds.length >= 2 && insertedIds.length * 2 > lostCount ? insertedIds : []);
}

/**
 * An insert whose response never arrived. Salesforce gives no way to ask what became of a request, and nothing
 * written to a record ties it to the request that created it, so there are only two honest answers:
 *
 * - The running user created no record of this object since the request was sent, other than the ones this run
 *   already knows about, the user would see it, and the request is too old to still be running. Then it did not
 *   arrive and the records are sent again. Until then the run waits: a slow request can commit after a query has come back empty.
 * - Anything else. The records are marked `unknown` for the user to decide, with the records that look like them
 *   offered as possible matches. Looking alike is not proof: another import by the same user can have created the
 *   record, and automation can have changed the one this run created. A record claimed on a guess would be
 *   deleted by undo, and children would be attached to it.
 */
async function reconcileInsertBatch(context: EngineContext, batch: LedgerBatch): Promise<void> {
  const { ledger, target, plan, targetInfo, timing } = context;
  const objectPlan = plan.objects[batch.sobject];
  // Rows that already have their result are left alone, whatever the batch record says
  const rows = (await ledger.getRecords(batch.sourceIds)).filter(
    (row): row is LedgerRecord => !!row && row.batchId === batch.id && row.state === 'pending',
  );
  await syncClock(context);
  if (!rows.length) {
    await ledger.putBatch({ ...batch, ...getSettledPatch(context, batch) });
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
  const sentAtServerMs = getSentAtServerMs(context, batch);
  const { newestBefore } = batch;
  // Without either there is no telling which records are from before the request, so nothing can be ruled out
  const isStartKnown = sentAtServerMs !== undefined || newestBefore !== undefined;
  const since =
    newestBefore?.createdDate ?? (sentAtServerMs === undefined ? undefined : toServerIso(addMs(sentAtServerMs, -RECONCILE_SKEW_MS)));
  const sinceCondition = since && newestBefore !== null ? ` AND CreatedDate >= ${since}` : '';
  const canBeFound = canFindCreated(context, batch.sobject);
  const lookalikes = new Map<string, string[]>();
  /** Candidate -> when it was created, for the ones the request can have created */
  const createdAtById = new Map<string, ServerMs>();
  let nothingWasCreated = false;
  let mayBeHidden = false;
  while (canBeFound) {
    checkpoint(context);
    lookalikes.clear();
    createdAtById.clear();
    let seen = 0;
    let unexplained = 0;
    await syncClock(context);
    // Before the records are read: finding none says nothing about a request that was still running then
    const waitMs = timing.lostRequestMs - getMsSinceSent(context, batch);
    await target.queryPages(
      `SELECT ${['Id', 'CreatedDate', ...fields.map(({ target: targetField }) => targetField)].join(', ')} FROM ${batch.sobject} WHERE CreatedById = '${targetInfo.userId}'${sinceCondition} ORDER BY CreatedDate DESC LIMIT ${RECONCILE_MAX_CANDIDATES}`,
      async (records) => {
        seen += records.length;
        records.forEach((record) => {
          if (accountedFor.has(to15(record.Id)) || record.Id === newestBefore?.id) {
            return;
          }
          unexplained++;
          const key = fingerprint(record, fields);
          lookalikes.set(key, [...(lookalikes.get(key) ?? []), record.Id]);
          const createdAt = parseServerDate(record.CreatedDate);
          // Undo deletes what this request created. While its time is not known, that cannot be said of any record.
          if (
            createdAt !== undefined &&
            sentAtServerMs !== undefined &&
            createdAt >= sentAtServerMs - CLOCK_TOLERANCE_MS &&
            createdAt <= sentAtServerMs + timing.lostRequestMs + CLOCK_TOLERANCE_MS
          ) {
            createdAtById.set(record.Id, createdAt);
          }
        });
      },
      { signal: context.signal },
    );
    if (unexplained || seen >= RECONCILE_MAX_CANDIDATES) {
      break;
    }
    if (waitMs <= 0) {
      mayBeHidden = !(await canSeeEveryRecord(context, batch.sobject));
      nothingWasCreated = isStartKnown && !mayBeHidden;
      break;
    }
    context.progress({
      step: 'reconcile',
      sobject: batch.sobject,
      message: getLostRequestMessage(waitMs),
    });
    await pausableSleep(context, Math.min(waitMs, timing.lostRequestPollMs));
  }

  const keys = new Map(
    rows.flatMap(({ sourceId }) => {
      const payload = payloads.get(sourceId);
      return payload && fields.length ? [[sourceId, fingerprint(payload, fields)] as const] : [];
    }),
  );
  const insertedIds = findInsertedIds(Array.from(keys.values()), rows.length, lookalikes, createdAtById);
  let completedAtServerMs: ServerMs | undefined;
  const changes = rows.map((row): { sourceId: string; patch: RowPatch } => {
    const { sourceId } = row;
    if (nothingWasCreated) {
      return { sourceId, patch: { state: 'pending', batchId: undefined } };
    }
    const candidateTargetIds = (lookalikes.get(keys.get(sourceId) ?? '') ?? []).slice(0, 20);
    const insertedCandidateIds = candidateTargetIds.filter((targetId) => insertedIds.has(targetId));
    insertedCandidateIds.forEach((targetId) => {
      const createdAt = createdAtById.get(targetId);
      if (createdAt !== undefined && (completedAtServerMs === undefined || createdAt > completedAtServerMs)) {
        completedAtServerMs = createdAt;
      }
    });
    return {
      sourceId,
      patch: {
        ...getLostInsertPatch(row, { candidateTargetIds, insertedCandidateIds }),
        matchedBy: candidateTargetIds.length ? 'Created about when the request was sent' : undefined,
        error: mayBeHidden ? hiddenInsertError : unknownInsertError,
      },
    };
  });
  // What was saved to these records after the request was over is an edit, however late the outcome was looked into
  const found = { ...batch, completedAtServerMs };
  const mayStillRun = completedAtServerMs === undefined && getMsSinceSent(context, batch) < timing.lostRequestMs;
  await ledger.commitBatch({ ...found, ...getSettledPatch(context, found, { wroteNothing: nothingWasCreated, mayStillRun }) }, changes);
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
      const info = getErrorInfo(ex);
      if (!isRefused(info) || isExpiredSession(info) || info.status === 429 || LIMIT_ERRORS.has(info.code ?? '')) {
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

/**
 * Whether a target record can be confirmed as the one a lost insert created: it looks the same, the running user
 * created it while the request ran, and most of the batch is there. Undo deletes a confirmed record, so any other choice counts as an existing record.
 */
export function canConfirmInsert(row: LedgerRecord, targetId: string): boolean {
  const { state, action, insertedCandidateIds = [] } = row;
  // One that was decided about can need another decision, and may still have been created
  const isLostInsert = state === 'unknown' ? action === 'insert' : state === 'needsDecision' && hasLostInsert(row);
  return isLostInsert && insertedCandidateIds.some((id) => to15(id) === to15(targetId));
}

/** Finds out what happened to a batch whose response never arrived */
export async function reconcileBatch(context: EngineContext, batch: LedgerBatch): Promise<void> {
  if (batch.purpose === 'undo') {
    await context.ledger.putBatch({ ...batch, ...getSettledPatch(context, batch) });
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
    const { results, completedAtServerMs } = await waitForBulkBatch(context, found, ref);
    await settleBatch(context, { ...found, completedAtServerMs }, results);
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
    await syncClock(context);
    context.progress({ step: 'reconcile', sobject: batch.sobject, message: 'Checking a request that did not finish' });
    await reconcileBatch(context, batch);
  }
}
