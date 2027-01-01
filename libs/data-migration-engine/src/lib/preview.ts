import type { DescribeSObjectResult } from '@jetstream/types';
import { FINAL_LOOKUP_CODES, getFieldTypeLookup, reconcileSentBatches, usesBulkApi } from './batches';
import type { EngineContext } from './context';
import { checkpoint } from './context';
import { adjustPayload } from './handlers';
import { applyMatchPlanChanges } from './load';
import { fetchCurrentValues, getRemembered } from './match';
import { isRequired } from './plan';
import type { PreparedRow, RowPatch } from './prepare';
import {
  addTargetClaims,
  asRetried,
  collectTargetClaims,
  forEachStagedGroup,
  getChangeKeys,
  getPlaceholders,
  PREPARE_GROUP_SIZE,
  prepareRows,
  UNSETTLED_STATES,
  withoutPlaceholders,
} from './prepare';
import { getObjectSettings } from './recipe';
import { addChangeKeys, getReviewedAction, getReviewSettingsKey, toDisplayChange, toRecordReview } from './review';
import { to15 } from './soql';
import type { Binding, PredictedBindings } from './transform';
import {
  bindLookups,
  collectLookupValues,
  forEachPageByChunk,
  getAssumedId,
  getAssumedSourceId,
  isAssumedId,
  isLookupNotCopiedNote,
  isOwnerReplacedNote,
  isParentKeptNote,
  readStagedRecords,
  transformRecord,
  valuesEqual,
} from './transform';
import type { LedgerRecord, MigrationRecipe, ObjectPlan, RecordReview, RecordState, ReviewedAction, RunReview, SfRecord } from './types';

const MAX_SAMPLES_PER_ACTION = 100;
/** Records that were not written are tried again by the next run, so they are part of what it will do */
const PREVIEWED_STATES: RecordState[] = [...UNSETTLED_STATES, 'failed', 'blocked'];
const DONE_STATES: RecordState[] = ['created', 'updated', 'unchanged', 'linked'];

export type PreviewAction = ReviewedAction;

export interface PreviewSample {
  sourceId: string;
  name: string;
  targetId: string | null;
  matchedBy?: string;
  /** Why the record is skipped, blocked or waiting */
  reason?: string;
  /** Lookups that will be left empty and owners that will be replaced */
  notes: string[];
  /** The values an update changes, or the ones a new record gets */
  changes: { field: string; from: string | null; to: string | null }[];
}

export type LoadPreview = Record<PreviewAction, number> & {
  sobject: string;
  /** The review these numbers belong to, which is what the user approves to start */
  reviewId: number;
  /** Written by an earlier start of the same run, with nothing left to change */
  done: number;
  /** Required fields new records will be without: target field -> number of records */
  insertBlanks?: Record<string, number>;
  /** Records written a second time, once the records their lookups point at exist */
  lookupUpdates?: number;
  ownersReplaced: number;
  lookupsEmpty: number;
  /** Existing records that stay under another parent than in the source, because it cannot be changed */
  parentsKept?: number;
  samples: Record<PreviewAction, PreviewSample[]>;
};

function createPreview(sobject: string, reviewId: number): LoadPreview {
  return {
    sobject,
    reviewId,
    insert: 0,
    update: 0,
    unchanged: 0,
    link: 0,
    skip: 0,
    blocked: 0,
    needsDecision: 0,
    done: 0,
    ownersReplaced: 0,
    lookupsEmpty: 0,
    samples: { insert: [], update: [], unchanged: [], link: [], skip: [], blocked: [], needsDecision: [] },
  };
}

/** What records that point at this one can count on */
function predictBinding({ row, patch }: PreparedRow, action: PreviewAction): Binding {
  switch (action) {
    case 'insert':
      return { kind: 'assumed', id: getAssumedId(row.sourceId) };
    case 'update':
    case 'unchanged':
    case 'link':
      return { kind: 'target', id: patch.targetId as string, migrated: 'existing' };
    case 'needsDecision':
      return { kind: 'wait', state: 'needsDecision' };
    default:
      return { kind: 'dead', state: patch.state ?? 'skipped' };
  }
}

function toSample(item: PreparedRow): PreviewSample {
  const { row, patch } = item;
  return {
    sourceId: row.sourceId,
    name: row.name,
    targetId: patch.targetId ?? null,
    matchedBy: patch.matchedBy,
    reason: patch.error?.message ?? (patch.state === 'skipped' ? 'Skipped by you' : undefined),
    notes: patch.droppedLookups ?? [],
    changes:
      item.kind === 'settle'
        ? []
        : Object.entries(item.payload)
            .filter(([field]) => field !== 'Id')
            .map(([field, value]) => ({ field, ...toDisplayChange(item.before?.[field], value) })),
  };
}

/** A record with fields that are only filled in once the records they point at have been written, or looked at */
interface WaitingRecord {
  sourceId: string;
  name: string;
  matchedBy?: string;
  /** Null for a record that will be new */
  targetId: string | null;
  /** The values of those fields in the source */
  record: SfRecord;
  fields: string[];
  /** Where the record was counted. Existing ones that turn out to change are updates. */
  countedAs: 'insert' | 'update' | 'unchanged' | 'done';
  /** An earlier start of the run created it, so filling in its lookups is the last part of that insert */
  isCreated?: boolean;
  /** What that insert left in some of the fields */
  placeholders?: SfRecord;
}

interface LateChanges {
  waiting: WaitingRecord;
  changes: PreviewSample['changes'];
  changeKeys: string[];
}

const pickFields = (record: SfRecord, fieldNames: string[]): SfRecord =>
  Object.fromEntries(fieldNames.map((fieldName) => [fieldName, record[fieldName]]));

/** Adds what is known by now to a sample. It replaces what was assumed while the other record had not been looked at. */
function addToSample(samples: PreviewSample[], sourceId: string, changes: PreviewSample['changes']) {
  const sample = changes.length ? samples.find((candidate) => candidate.sourceId === sourceId) : undefined;
  if (sample) {
    const changed = new Set(changes.map(({ field }) => field));
    sample.changes = [...sample.changes.filter(({ field }) => !changed.has(field)), ...changes];
  }
}

/** Records an earlier start of the run left with lookups to fill in, which the next one does */
async function collectWaitingFromEarlier(context: EngineContext, sobject: string): Promise<WaitingRecord[]> {
  const waiting: WaitingRecord[] = [];
  await forEachPageByChunk(context, { sobject, states: ['created', 'unchanged', 'updated'], hasPendingPatch: true }, async (page) => {
    const rows = page.filter(({ targetId, patchError }) => targetId && !FINAL_LOOKUP_CODES.has(patchError?.code ?? ''));
    const staged = await readStagedRecords(context, sobject, rows);
    rows.forEach(({ sourceId, name, matchedBy, targetId, state, pendingPatch: fields = [] }) => {
      const record = staged.get(sourceId);
      if (record) {
        const isCreated = state === 'created';
        waiting.push({
          sourceId,
          name,
          matchedBy,
          targetId,
          record: pickFields(record, fields),
          fields,
          countedAs: 'done',
          ...(isCreated ? { isCreated, placeholders: getPlaceholders(context, sobject, record) } : {}),
        });
      }
    });
  });
  return waiting;
}

/** What the fields that are filled in later will be changed to, going by what is expected to become of every record */
async function findLateChanges(
  context: EngineContext,
  objectPlan: ObjectPlan,
  group: WaitingRecord[],
  predicted: PredictedBindings,
): Promise<LateChanges[]> {
  const { sobject } = objectPlan;
  const getType = getFieldTypeLookup(context, sobject);
  const bindings = await bindLookups(
    context,
    collectLookupValues(
      objectPlan,
      group.map(({ record }) => record),
    ),
    predicted,
  );
  bindings.forEach((binding, sourceId) => {
    if (binding.kind === 'assumed') {
      bindings.set(sourceId, { kind: 'target', id: binding.id });
    }
  });
  const results = group.map(({ record, fields, targetId, isCreated }) =>
    transformRecord(context, objectPlan, record, bindings, { onlyFields: fields, isExisting: !!targetId && !isCreated }),
  );
  const existingIds = group.map(({ targetId }) => targetId).filter((targetId): targetId is string => !!targetId);
  const targetFields = Array.from(new Set(results.flatMap(({ payload }) => Object.keys(payload))));
  const current =
    existingIds.length && targetFields.length
      ? await fetchCurrentValues(context, sobject, existingIds, targetFields)
      : new Map<string, SfRecord>();
  return group.map((waiting, i) => {
    const { payload, stableValues } = results[i];
    const { targetId, placeholders } = waiting;
    const now = targetId ? current.get(to15(targetId)) : undefined;
    const before = now && placeholders ? withoutPlaceholders(context, sobject, now, placeholders) : now;
    const values = Object.fromEntries(
      Object.entries(payload).filter(
        ([field, value]) => value !== null && (!targetId || (now && !valuesEqual(value, now[field], getType(field)))),
      ),
    );
    return {
      waiting,
      changes: Object.entries(values).map(([field, value]) => ({
        field,
        ...toDisplayChange(before?.[field], value),
      })),
      changeKeys: Array.from(getChangeKeys(context, sobject, { payload: values, stableValues, before }).values()),
    };
  });
}

/**
 * Lookups to records that do not exist yet are written by a later update, also on records that existed before and need
 * no other change. Those are updates of existing records like any other, so they are counted and shown as such. Runs
 * after every object was looked at, when it is known what each lookup will point at.
 */
async function previewLateChanges(
  context: EngineContext,
  objectPlan: ObjectPlan,
  preview: LoadPreview,
  waiting: WaitingRecord[],
  predicted: PredictedBindings,
) {
  const { ledger } = context;
  const { reviewId } = preview;
  for (let i = 0; i < waiting.length; i += PREPARE_GROUP_SIZE) {
    checkpoint(context);
    const group = await findLateChanges(context, objectPlan, waiting.slice(i, i + PREPARE_GROUP_SIZE), predicted);
    const rows = await ledger.getRecords(group.map(({ waiting: { sourceId } }) => sourceId));
    const patches = group.map(({ waiting: { sourceId, targetId, isCreated, countedAs }, changes, changeKeys }, index) => {
      const isInsert = countedAs === 'insert' || !!isCreated;
      const stored = rows[index]?.review;
      const reviewed: RecordReview =
        stored?.id === reviewId
          ? stored
          : { id: reviewId, action: isInsert ? 'insert' : 'unchanged', ...(targetId && !isInsert ? { targetId } : {}) };
      const action = !isInsert && changes.length ? 'update' : reviewed.action;
      return { sourceId, patch: { review: addChangeKeys({ ...reviewed, action }, changeKeys) } };
    });
    await ledger.updateRecords(patches);

    group.forEach(({ waiting: { sourceId, name, matchedBy, targetId, countedAs, isCreated }, changes }) => {
      if (countedAs === 'insert') {
        addToSample(preview.samples.insert, sourceId, changes);
      }
      if (!changes.length || countedAs === 'insert') {
        return;
      }
      preview.lookupUpdates = (preview.lookupUpdates ?? 0) + 1;
      if (isCreated) {
        return;
      }
      if (countedAs === 'update') {
        addToSample(preview.samples.update, sourceId, changes);
        return;
      }
      preview[countedAs]--;
      preview.update++;
      const counted = preview.samples.unchanged.find((sample) => sample.sourceId === sourceId);
      preview.samples.unchanged = preview.samples.unchanged.filter((sample) => sample !== counted);
      if (preview.samples.update.length < MAX_SAMPLES_PER_ACTION) {
        const sample = counted ?? { sourceId, name, targetId, matchedBy, notes: [] };
        preview.samples.update.push({ ...sample, changes });
      }
    });
  }
}

/**
 * The fields of a record whose value is not final yet: lookups that are filled in later, and lookups to a record this
 * preview has not looked at, which may turn out to exist already.
 */
function getLateFields({ fields }: ObjectPlan, item: PreparedRow, record: SfRecord, predicted: PredictedBindings): string[] {
  const isAwaited = (value: unknown) => isAssumedId(value) && !predicted.has(getAssumedSourceId(value as string));
  const awaited = item.kind === 'settle' ? [] : fields.filter(({ target }) => isAwaited(item.payload[target])).map(({ source }) => source);
  return Array.from(new Set([...(item.patch.pendingPatch ?? []), ...awaited])).filter((fieldName) => record[fieldName]);
}

function countInsertBlanks(preview: LoadPreview, record: SfRecord, payload: SfRecord, describe: DescribeSObjectResult | undefined) {
  const insertBlanks = (preview.insertBlanks ??= {});
  // Some records must not have a value for a required field, such as the name of a person account
  const isAccepted = (fieldName: string) => fieldName in adjustPayload(preview.sobject, record, { [fieldName]: '' });
  describe?.fields.filter(isRequired).forEach(({ name }) => {
    const isBlank = payload[name] === undefined || payload[name] === null || payload[name] === '';
    if (isBlank && isAccepted(name)) {
      insertBlanks[name] = (insertBlanks[name] ?? 0) + 1;
    }
  });
}

/** Looks at one object: what happens to each of its records, stored with the record and counted in `preview` */
async function previewObject(
  context: EngineContext,
  objectPlan: ObjectPlan,
  preview: LoadPreview,
  predicted: PredictedBindings,
  waiting: WaitingRecord[],
) {
  const { ledger } = context;
  const { sobject } = objectPlan;
  const { reviewId } = preview;
  const total = await ledger.countRecords({ sobject, states: PREVIEWED_STATES });
  if (!total) {
    return;
  }
  const claims = await collectTargetClaims(context, objectPlan, PREVIEWED_STATES, predicted);
  /** Records that wait for one of the same object this preview has not looked at yet: source Id -> what it waits for */
  let postponed = new Map<string, string>();
  let done = 0;

  const previewGroup = async (rows: LedgerRecord[], staged: Map<string, SfRecord>, mayPostpone: boolean) => {
    const prepared = await prepareRows(context, objectPlan, rows, staged, claims, predicted);
    const isUnseen = async (sourceIds: string[]) => {
      const blockers = await ledger.getRecords(sourceIds);
      return new Set(sourceIds.filter((sourceId, i) => blockers[i]?.sobject === sobject && !predicted.has(sourceId)));
    };
    const getBlocker = (item: PreparedRow) => (getReviewedAction(item) === 'blocked' ? item.patch.blockedBy : undefined);
    const blockedBy = prepared.map(getBlocker).filter((sourceId): sourceId is string => !!sourceId);
    const unseen = mayPostpone && blockedBy.length ? await isUnseen(blockedBy) : new Set<string>();
    const items = prepared.filter((item) => {
      const blocker = getBlocker(item);
      if (blocker && unseen.has(blocker)) {
        postponed.set(item.row.sourceId, blocker);
        return false;
      }
      return true;
    });

    const changes = new Map<string, RowPatch>();
    const late: WaitingRecord[] = [];
    // Lookups to records that are written before this group are part of the insert itself
    const isWrittenLater = (record: SfRecord, fieldName: string) => !predicted.has(record[fieldName]);
    preview.lookupUpdates =
      (preview.lookupUpdates ?? 0) +
      items.filter(
        ({ kind, row, patch }) =>
          kind === 'insert' && patch.pendingPatch?.some((fieldName) => isWrittenLater(staged.get(row.sourceId) ?? {}, fieldName)),
      ).length;
    items.forEach((item) => {
      const { sourceId, name } = item.row;
      const record = staged.get(sourceId);
      const action = getReviewedAction(item);
      if (!record || (action !== 'insert' && action !== 'update' && action !== 'unchanged')) {
        return;
      }
      const fields = getLateFields(objectPlan, item, record, predicted);
      if (!fields.length) {
        return;
      }
      if (item.kind !== 'settle') {
        // Its key would hold what was assumed of the other record
        objectPlan.fields
          .filter(({ source, target }) => fields.includes(source) && isAssumedId(item.payload[target]))
          .forEach(({ target }) => item.changeKeys.delete(target));
      }
      const { targetId = null, matchedBy } = item.patch;
      late.push({ sourceId, name, matchedBy, targetId, record: pickFields(record, fields), fields, countedAs: action });
    });

    const inserted = items.filter(({ kind }) => kind === 'insert').map(({ row }) => row.sourceId);
    // The load compares this with what is remembered by then, to notice another migration that wrote them meanwhile
    const remembered = new Map((await getRemembered(context, sobject, inserted)).map((entry, i) => [inserted[i], entry?.targetId]));

    items.forEach((item) => {
      const { row, patch } = item;
      const action = getReviewedAction(item);
      const notes = patch.droppedLookups ?? [];
      const record = staged.get(row.sourceId);
      if (item.kind === 'insert' && record) {
        countInsertBlanks(preview, record, item.payload, context.targetDescribes[sobject]);
      }
      predicted.set(row.sourceId, predictBinding(item, action));
      preview[action]++;
      if (notes.some(isParentKeptNote)) {
        preview.parentsKept = (preview.parentsKept ?? 0) + 1;
      }
      if (action === 'insert' || action === 'update') {
        preview.ownersReplaced += notes.some(isOwnerReplacedNote) ? 1 : 0;
        preview.lookupsEmpty += notes.some(isLookupNotCopiedNote) ? 1 : 0;
      }
      if (preview.samples[action].length < MAX_SAMPLES_PER_ACTION) {
        preview.samples[action].push(toSample(item));
      }
      const rememberedId = remembered.get(row.sourceId);
      const review: RecordReview = {
        ...toRecordReview(reviewId, item),
        ...(rememberedId ? { rememberedId: to15(rememberedId) } : {}),
      };
      if (action === 'needsDecision' || patch.isSkippedBefore) {
        changes.set(row.sourceId, { ...patch, review });
      } else if (row.state === 'needsDecision') {
        // The settings changed since the last preview and this record no longer needs a decision
        changes.set(row.sourceId, { state: 'pending', candidateTargetIds: undefined, matchedBy: undefined, error: undefined, review });
      } else {
        changes.set(row.sourceId, { review });
      }
    });

    // Most records only wait for ones that have been looked at by now, so only few are held until the end. Existing
    // records are: their values are read from the target once, for as many as possible at a time.
    const isKnown = ({ countedAs, record, fields }: WaitingRecord) =>
      countedAs === 'insert' && fields.every((fieldName) => predicted.has(record[fieldName]));
    (await findLateChanges(context, objectPlan, late.filter(isKnown), predicted)).forEach(
      ({ waiting: { sourceId }, changes: lateChanges, changeKeys }) => {
        addToSample(preview.samples.insert, sourceId, lateChanges);
        const patch = changes.get(sourceId) as RowPatch;
        changes.set(sourceId, { ...patch, review: addChangeKeys(patch.review as RecordReview, changeKeys) });
      },
    );
    late.filter((record) => !isKnown(record)).forEach((record) => waiting.push(record));
    await ledger.updateRecords(Array.from(changes, ([sourceId, patch]) => ({ sourceId, patch })));
    done += items.length;
    context.progress({ step: 'preview', sobject, done, total });
  };

  await forEachStagedGroup(context, sobject, PREVIEWED_STATES, (rows, staged) => previewGroup(rows, staged, true));

  // The load writes a hierarchy one level per round when its records cannot be matched, or written, without their
  // parent. Once the parent has been looked at it is known what happens to its children too.
  while (postponed.size) {
    const current = postponed;
    postponed = new Map();
    const ready = Array.from(current)
      .filter(([, blocker]) => predicted.has(blocker))
      .map(([sourceId]) => sourceId);
    // Records that only wait for each other stay blocked
    const isLast = !ready.length;
    const sourceIds = isLast ? Array.from(current.keys()) : ready;
    const readyIds = new Set(sourceIds);
    current.forEach((blocker, sourceId) => !readyIds.has(sourceId) && postponed.set(sourceId, blocker));
    for (let i = 0; i < sourceIds.length; i += PREPARE_GROUP_SIZE) {
      checkpoint(context);
      const rows = (await ledger.getRecords(sourceIds.slice(i, i + PREPARE_GROUP_SIZE)))
        .filter((row): row is LedgerRecord => !!row)
        .map(asRetried);
      const staged = await readStagedRecords(context, sobject, rows);
      await addTargetClaims(context, objectPlan, rows, staged, claims, predicted);
      await previewGroup(rows, staged, !isLast);
    }
  }
}

/**
 * Finds out what became of requests that were sent and have no result, such as a Bulk API batch the user paused during.
 * Without it a review would propose to write those records again, with other values than the ones on their way.
 */
export async function settleBeforeReview(context: EngineContext): Promise<void> {
  try {
    await reconcileSentBatches(context);
  } catch (ex) {
    if (context.signal.aborted) {
      throw ex;
    }
    const message = ex instanceof Error ? ex.message : String(ex);
    throw new Error(`Some records were sent and have no result yet. ${message} Refresh the review to check on them again.`, { cause: ex });
  }
}

/**
 * Works out what a run would do without writing anything to the target. Every record of the run is in exactly one of
 * the counts. Records that need a decision are marked in the ledger so the user can decide before starting, and every
 * record is marked with what was shown for it, which is what the load is held to once this review is approved.
 */
export async function previewLoad(context: EngineContext): Promise<LoadPreview[]> {
  const { ledger, plan, recipe } = context;
  const review: RunReview = {
    // From the clock, so an approval of one migration never fits a review of another
    id: Math.max(Date.now(), ((await ledger.getRun()).review?.id ?? 0) + 1),
    state: 'running',
    settingsKey: getReviewSettingsKey(recipe),
  };
  // Stored first: from here on records are marked with this review, so the one before it no longer covers all of them
  await ledger.patchRun({ review });
  const output: LoadPreview[] = [];
  const predicted: PredictedBindings = new Map();
  const waitingByObject = new Map<string, WaitingRecord[]>();
  await applyMatchPlanChanges(context);
  await ledger.iterateRecords({ states: ['unknown'] }, async (rows) => {
    // Nobody has said what became of these, so records that need them wait
    rows.forEach(({ sourceId }) => predicted.set(sourceId, { kind: 'wait', state: 'unknown' }));
  });
  for (const sobject of plan.order) {
    const objectPlan = plan.objects[sobject];
    const preview = createPreview(sobject, review.id);
    output.push(preview);
    preview.done = await ledger.countRecords({ sobject, states: DONE_STATES });
    // Settled already, by the user or by an earlier start
    await ledger.iterateRecords({ sobject, states: ['skipped', 'unknown'] }, async (rows) => {
      rows.forEach((row) => {
        const action = row.state === 'unknown' ? 'needsDecision' : 'skip';
        preview[action]++;
        if (preview.samples[action].length < MAX_SAMPLES_PER_ACTION) {
          preview.samples[action].push(toSample({ kind: 'settle', row, patch: { state: row.state, error: row.error } }));
        }
      });
    });
    const waiting = await collectWaitingFromEarlier(context, sobject);
    waitingByObject.set(sobject, waiting);
    await previewObject(context, objectPlan, preview, predicted, waiting);
  }
  for (const preview of output) {
    await previewLateChanges(context, plan.objects[preview.sobject], preview, waitingByObject.get(preview.sobject) ?? [], predicted);
  }
  const writes = output.reduce((total, { insert, update }) => total + insert + update, 0);
  await ledger.patchRun({ review: { ...review, state: 'ready', writes } });
  return output;
}

/**
 * Roughly how many API requests a run takes: the writes, the later updates of lookups, and the reads that go with them (finding matches, and the
 * values before and after an update). Uses the same rule as the load to choose between Collections and Bulk.
 */
export function estimateApiCalls(recipe: MigrationRecipe, preview: LoadPreview[], hasBulk = true): number {
  const { options } = recipe;
  return preview.reduce((sum, { sobject, insert, update, unchanged, link, needsDecision, lookupUpdates = 0 }) => {
    const total = insert + update + unchanged + link + needsDecision;
    const useBulk = hasBulk && usesBulkApi(options, total);
    const batchSize = useBulk ? options.bulkBatchSize : options.batchSize;
    // A Bulk API batch is submitted, polled a few times and its results are read
    const callsPerBatch = useBulk ? 6 : 1;
    const writes = (Math.ceil(insert / batchSize) + Math.ceil(update / batchSize)) * callsPerBatch;
    const matchReads = getObjectSettings(recipe, sobject).writeMode !== 'create' ? Math.ceil(total / 200) * 2 : 0;
    const imageReads = Math.ceil((update + unchanged) / 200) + Math.ceil(update / 200);
    // Always sent through Collections. Records that existed before are read around it as well.
    const lookupWrites = Math.ceil(lookupUpdates / options.batchSize) * (update ? 3 : 1);
    return sum + writes + matchReads + imageReads + lookupWrites;
  }, 0);
}
