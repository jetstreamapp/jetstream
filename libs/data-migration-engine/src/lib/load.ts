import type { PassState, SendItem } from './batches';
import {
  CHANGED_MEANWHILE_CODE,
  completeHistory,
  createPassState,
  FINAL_LOOKUP_CODES,
  reconcileSentBatches,
  rememberTargets,
  sendBatch,
  TARGET_NOT_FOUND_CODE,
  usesBulkApi,
} from './batches';
import type { EngineContext } from './context';
import { checkpoint } from './context';
import { createRunningEditCheck, type EditCheck, findEditedBeforeUpdate, getEditedPatch, keepEditsBeforeLoad } from './edit-check';
import { assertInsertsAllowed } from './history-gate';
import { fetchCurrentValues, getRemembered } from './match';
import { getMatchPlanPatch, hasMatchPlanChanged } from './match-plan';
import type { PreparedRow, RowPatch, SettleItem, WriteItem } from './prepare';
import {
  collectRows,
  collectTargetClaims,
  forEachStagedGroup,
  getChangeKeys,
  getPlaceholders,
  isTargetGone,
  prepareRows,
  withoutPlaceholders,
} from './prepare';
import { getMatchPlanKey, getObjectSettings, pausesAfterFirstBatch } from './recipe';
import type { ReviewedWrite } from './review';
import { findDrift, MAX_DRIFT_RECORDS, pauseForReview } from './review';
import { syncClock } from './server-clock';
import { to15 } from './soql';
import {
  bindLookups,
  byChunk,
  collectLookupValues,
  isLookupNotCopiedNote,
  isOwnerReplacedNote,
  readStagedRecords,
  transformRecord,
  unwrittenParentNote,
  valuesEqual,
} from './transform';
import type { DriftedRecord, LedgerRecord, LedgerRun, MigrationRecipe, ObjectPlan, RecordState, SfRecord } from './types';
import { BOUND_STATES, LOADABLE_STATES, MigrationPausedError } from './types';
import { canSeeEveryRecord } from './visibility';

const MAX_ROUNDS_PER_OBJECT = 6;
/** Depth of a hierarchy whose lookup is required, which is written one level per round */
const MAX_HIERARCHY_ROUNDS = 200;
/** From this many failures on, an object where most records fail pauses the run instead of using up the rest */
const FAILURE_PAUSE_MIN = 100;
const FAILURE_PAUSE_SHARE = 0.5;
/** The same for records that differ from the review */
const DRIFT_PAUSE_MIN = 100;
const DRIFT_PAUSE_SHARE = 0.5;

/** What one start of the load is allowed to do, and the settings it does it with */
interface LoadSession {
  /** Index of the settings in `LedgerRun.writtenRecipes` */
  settingsIndex: number;
  /** The review that was approved. Null when nothing was, which headless runs do: then nothing is compared. */
  approvedReview: number | null;
}

/** The name says nothing about what is written, so renaming a migration is not a new version of its settings */
export const getSettingsKey = (recipe: MigrationRecipe) => JSON.stringify({ ...recipe, name: '', description: '' });

/** Stored as a unit: a run that says it is loading without the approval it was started with could not be told apart */
async function startSession({ ledger, recipe, plan }: EngineContext, { approvedReview }: LoadOptions): Promise<LoadSession> {
  const run = await ledger.getRun();
  const { startedLoadAt, writeOrder = [], review } = run;
  const writtenRecipes = [...(run.writtenRecipes ?? [])];
  let settingsIndex = writtenRecipes.findIndex((written) => getSettingsKey(written) === getSettingsKey(recipe));
  if (settingsIndex < 0) {
    settingsIndex = writtenRecipes.push(recipe) - 1;
  }
  await ledger.patchRun({
    phase: 'loading',
    startedLoadAt: startedLoadAt ?? Date.now(),
    writeOrder: [...writeOrder.filter((sobject) => !plan.order.includes(sobject)), ...plan.order],
    outcome: undefined,
    writtenRecipes,
    // The target is about to change, so what the review says of it cannot be approved a second time
    ...(review ? { review: { ...review, state: 'outdated' as const } } : {}),
    ...(approvedReview === undefined ? {} : { approvedReview, needsReview: undefined, reviewDrift: undefined, approvedUpdates: undefined }),
  });
  return { settingsIndex, approvedReview: approvedReview ?? run.approvedReview ?? null };
}

/** Records of one object that wait for a new review while the others are written */
interface HeldRecords {
  /** Records that would be written another way than the review showed, and the ones that point at them */
  ids: Set<string>;
  /** The first of the ones that differ */
  drifted: DriftedRecord[];
  count: number;
  compared: number;
}

const createHeldRecords = (): HeldRecords => ({ ids: new Set(), drifted: [], count: 0, compared: 0 });

async function pauseForHeld(context: EngineContext, { sobject, label }: ObjectPlan, { count, drifted }: HeldRecords) {
  if (count) {
    await pauseForReview(context, { sobject, count, records: drifted }, label);
  }
}

/**
 * Takes the records out of a group that differ from the review. The others can be written: each is still exactly what
 * was reviewed. When most records differ something changed for all of them, and writing the few others helps nobody.
 */
async function holdDrifted<Item extends { row: LedgerRecord }>(
  context: EngineContext,
  objectPlan: ObjectPlan,
  held: HeldRecords,
  items: Item[],
  drifted: DriftedRecord[],
): Promise<Item[]> {
  held.compared += items.length;
  held.count += drifted.length;
  held.drifted.push(...drifted.slice(0, MAX_DRIFT_RECORDS - held.drifted.length));
  drifted.forEach(({ sourceId }) => held.ids.add(sourceId));
  if (held.compared >= DRIFT_PAUSE_MIN && held.count / held.compared > DRIFT_PAUSE_SHARE) {
    await pauseForHeld(context, objectPlan, held);
  }
  return items.filter(({ row }) => !held.ids.has(row.sourceId));
}

/** What becomes of a held record is not known, so nothing that points at it is written either */
function holdDependents<Item extends { row: LedgerRecord }>(
  objectPlan: ObjectPlan,
  { ids }: HeldRecords,
  items: Item[],
  staged: Map<string, SfRecord>,
): Item[] {
  if (!ids.size) {
    return items;
  }
  let remaining = items;
  let before = -1;
  while (before !== remaining.length) {
    before = remaining.length;
    remaining = remaining.filter(({ row }) => {
      const record = staged.get(row.sourceId);
      const isWaiting = !!record && collectLookupValues(objectPlan, [record]).some((sourceId) => ids.has(sourceId));
      if (isWaiting) {
        ids.add(row.sourceId);
      }
      return !isWaiting;
    });
  }
  return remaining;
}

/**
 * Voids what was settled under matching settings that have changed since: choices the user made for single records,
 * and records skipped because nothing matched. Outcomes of lost requests stay settled, they do not depend on settings.
 */
export async function applyMatchPlanChanges(context: EngineContext): Promise<void> {
  const { ledger, plan, recipe } = context;
  const run = await ledger.getRun();
  for (const sobject of plan.order) {
    const planKey = getMatchPlanKey(getObjectSettings(recipe, sobject));
    const hasChanged = hasMatchPlanChanged(run, sobject, planKey);
    await ledger.iterateRecords({ sobject, states: ['pending', 'needsDecision', 'skipped', 'failed', 'blocked'] }, async (rows) => {
      const changes = rows.flatMap((row) => {
        const patch = getMatchPlanPatch(row, planKey, hasChanged);
        return patch ? [{ sourceId: row.sourceId, patch }] : [];
      });
      await ledger.updateRecords(changes);
    });
  }
  await ledger.patchRun({
    matchPlans: Object.fromEntries(plan.order.map((sobject) => [sobject, getMatchPlanKey(getObjectSettings(recipe, sobject))])),
  });
}

/** Records held back because of a record of the same object that has been written by now are put back in line */
async function requeueWrittenParents(context: EngineContext, sobject: string): Promise<number> {
  const { ledger } = context;
  const blocked = (await collectRows(context, { sobject, states: ['blocked'] })).filter(({ blockedBy }) => blockedBy);
  const parents = await ledger.getRecords(blocked.map(({ blockedBy }) => blockedBy as string));
  const ready = blocked.filter((_, i) => parents[i]?.sobject === sobject && BOUND_STATES.includes(parents[i]?.state as RecordState));
  await ledger.updateRecords(
    ready.map(({ sourceId }) => ({ sourceId, patch: { state: 'pending', error: undefined, blockedBy: undefined } })),
  );
  return ready.length;
}

/** Pauses, once per object, when most of its records are rejected: usually one setting is wrong for all of them */
async function pauseOnFailures(context: EngineContext, { sobject, label }: ObjectPlan, state: PassState) {
  const { ledger } = context;
  if (state.failed < FAILURE_PAUSE_MIN || state.failed / (state.failed + state.written) < FAILURE_PAUSE_SHARE) {
    return;
  }
  const { failurePauses = [] } = await ledger.getRun();
  if (failurePauses.includes(sobject)) {
    return;
  }
  await ledger.patchRun({ failurePauses: [...failurePauses, sobject] });
  throw new MigrationPausedError(
    `${state.failed.toLocaleString()} of the first ${(state.failed + state.written).toLocaleString()} ${label} records were rejected. Check the errors before continuing.`,
  );
}

/**
 * Records that were reviewed as new, but that another migration between the same orgs has written since: a second
 * copy of the same package, for example. An insert matches nothing, so only the history can tell.
 */
async function findMigratedMeanwhile(
  context: EngineContext,
  sobject: string,
  prepared: PreparedRow[],
  reviewId: number,
): Promise<DriftedRecord[]> {
  const inserts = prepared.filter(({ kind, row }) => kind === 'insert' && row.review?.id === reviewId && row.review.action === 'insert');
  const entries = await getRemembered(
    context,
    sobject,
    inserts.map(({ row }) => row.sourceId),
  );
  const suspects = inserts.flatMap(({ row }, i) => {
    const targetId = entries[i]?.targetId;
    return targetId && to15(targetId) !== row.review?.rememberedId ? [{ row, targetId }] : [];
  });
  if (!suspects.length) {
    return [];
  }
  const existing = await fetchCurrentValues(
    context,
    sobject,
    suspects.map(({ targetId }) => targetId),
    [],
  );
  const mayBeHidden = suspects.some(({ targetId }) => !existing.has(to15(targetId))) && !(await canSeeEveryRecord(context, sobject));
  return suspects
    .filter(({ targetId }) => mayBeHidden || existing.has(to15(targetId)))
    .map(({ row, targetId }) => ({
      sourceId: row.sourceId,
      name: row.name,
      reviewed: { action: 'insert', targetId: null },
      now: { action: 'insert', targetId, changes: [], isMigratedAlready: true },
    }));
}

async function loadObject(context: EngineContext, objectPlan: ObjectPlan, { settingsIndex, approvedReview }: LoadSession): Promise<void> {
  const { ledger, recipe, target } = context;
  const { sobject } = objectPlan;
  const state = createPassState();
  const held = createHeldRecords();
  let retryRounds = 0;
  // A pause between a parent and the records that wait for it, such as the one after the first batch, leaves those blocked
  await requeueWrittenParents(context, sobject);
  if (!(await ledger.countRecords({ sobject, states: LOADABLE_STATES }))) {
    return;
  }
  let claims = await collectTargetClaims(context, objectPlan);

  try {
    for (let round = 0; round < MAX_HIERARCHY_ROUNDS; round++) {
      state.needsAnotherRound = false;
      const total = (await ledger.countRecords({ sobject, states: LOADABLE_STATES })) - held.ids.size;
      if (total <= 0) {
        break;
      }
      state.total = state.done + total;
      // The canary batch is always a small Collections request
      const isCanaryBatch = await mustPauseForCanary(context);
      const useBulk = !!target.bulkSubmit && !isCanaryBatch && !state.bulkRefused && usesBulkApi(recipe.options, total);
      const batchSize = useBulk ? recipe.options.bulkBatchSize : recipe.options.batchSize;
      const pending: Record<'insert' | 'update', WriteItem[]> = { insert: [], update: [] };
      const flush = async (kind: 'insert' | 'update', force: boolean) => {
        while (pending[kind].length >= batchSize || (force && pending[kind].length)) {
          await sendBatch(context, objectPlan, state, kind, 'load', pending[kind].splice(0, batchSize), useBulk);
          await maybePauseForCanary(context, state);
          await pauseOnFailures(context, objectPlan, state);
        }
      };

      await forEachStagedGroup(context, sobject, LOADABLE_STATES, async (group, staged) => {
        const rows = group.filter(({ sourceId }) => !held.ids.has(sourceId));
        if (!rows.length) {
          return;
        }
        state.requests++;
        let prepared = await prepareRows(context, objectPlan, rows, staged, claims);
        if (approvedReview !== null) {
          const drifted = [
            ...findDrift(prepared, approvedReview),
            ...(await findMigratedMeanwhile(context, sobject, prepared, approvedReview)),
          ];
          prepared = await holdDrifted(context, objectPlan, held, prepared, drifted);
          prepared = holdDependents(objectPlan, held, prepared, staged);
        }
        assertInsertsAllowed(context, objectPlan, prepared);
        prepared.forEach(({ patch }) => Object.assign(patch, { writtenWith: settingsIndex, patchedWith: undefined, ...patch }));
        const settled = prepared.filter((item): item is SettleItem => item.kind === 'settle');
        if (settled.length) {
          await rememberTargets(
            context,
            settled.map(({ row, patch }) => ({ ...row, ...patch })),
          );
          await ledger.updateRecords(settled.map(({ row, patch }) => ({ sourceId: row.sourceId, patch })));
          state.done += settled.length;
          context.progress({ step: 'load', sobject, done: state.done, total: state.total });
        }
        prepared.forEach((item) => {
          if (item.kind !== 'settle') {
            pending[item.kind].push({ ...item, comparedAt: state.requests });
          }
        });
        // Records of this object can point at each other, so within Collections each group is written before the
        // next is prepared: later groups then find their parents already in the target.
        // Updates go first, while the values they were compared with have just been read.
        await flush('update', !useBulk);
        await flush('insert', !useBulk);
      });
      await flush('update', true);
      await flush('insert', true);
      const requeued = await requeueWrittenParents(context, sobject);
      if (!requeued && !(state.needsAnotherRound && retryRounds++ < MAX_ROUNDS_PER_OBJECT)) {
        break;
      }
      if (requeued) {
        claims = await collectTargetClaims(context, objectPlan);
      }
    }
    await pauseForHeld(context, objectPlan, held);
  } finally {
    // Also after a pause or an error, so no Bulk API job is left open
    for (const jobId of Object.values(state.bulkJobs)) {
      await target.bulkCloseJob?.(jobId).catch(() => undefined);
    }
  }
}

async function mustPauseForCanary({ ledger, recipe }: EngineContext): Promise<boolean> {
  const { canaryDone, review } = await ledger.getRun();
  return !canaryDone && pausesAfterFirstBatch(recipe.options, review?.writes);
}

/** Only once something was saved: after a request that failed as a whole there is nothing to check yet */
async function maybePauseForCanary(context: EngineContext, { written, failed }: PassState) {
  if (!written || !(await mustPauseForCanary(context))) {
    return;
  }
  await context.ledger.patchRun({ canaryDone: true });
  const rejected = failed ? `, ${failed.toLocaleString()} rejected` : '';
  throw new MigrationPausedError(
    `The first batch has been written: ${written.toLocaleString()} saved${rejected}. Check the result, then continue.`,
  );
}

/**
 * Fills in what was left out on insert: lookups to records that did not exist yet, and values a record can only take
 * once its children are there. A lookup whose parent is still not written stays pending, so it is filled in by a
 * later run once the parent is retried.
 */
async function patchObject(context: EngineContext, objectPlan: ObjectPlan, { settingsIndex, approvedReview }: LoadSession): Promise<void> {
  const { ledger } = context;
  const { sobject } = objectPlan;
  const { batchSize } = context.recipe.options;
  const state = createPassState();
  const held = createHeldRecords();
  const fieldsBySource = new Map(objectPlan.fields.map((field) => [field.source, field]));
  const typesByTarget = new Map(objectPlan.fields.map(({ target, type }) => [target, type]));
  let editCheck: EditCheck | undefined;

  for (let round = 0; round < MAX_ROUNDS_PER_OBJECT; round++) {
    state.needsAnotherRound = false;
    // Later rounds only exist for requests that got no answer; rows Salesforce rejected wait for the next run.
    // A record someone changed while the answer was lost is never written over, and one that is gone cannot be.
    const rows = (await collectRows(context, { sobject, hasPendingPatch: true, states: ['created', 'updated', 'unchanged'] })).filter(
      ({ sourceId, patchError }) => !held.ids.has(sourceId) && (!round || !patchError) && !FINAL_LOOKUP_CODES.has(patchError?.code ?? ''),
    );
    rows.sort(byChunk);
    if (!rows.length) {
      return pauseForHeld(context, objectPlan, held);
    }
    state.total = state.done + rows.length;
    for (let i = 0; i < rows.length; i += batchSize) {
      checkpoint(context);
      const group = rows.slice(i, i + batchSize);
      const staged = await readStagedRecords(context, sobject, group);
      const bindings = await bindLookups(context, collectLookupValues(objectPlan, Array.from(staged.values())));
      const items: (SendItem & ReviewedWrite)[] = [];
      const settled: { sourceId: string; patch: RowPatch }[] = [];
      const foundUpdated: LedgerRecord[] = [];
      // The records may have the right value already, and somebody may have set another one since they were created
      state.requests++;
      const existing = group.filter(({ targetId }) => targetId);
      const current = existing.length
        ? await fetchCurrentValues(
            context,
            sobject,
            existing.map(({ targetId }) => targetId as string),
            Array.from(
              new Set(
                existing.flatMap(({ pendingPatch = [] }) =>
                  pendingPatch.map((fieldName) => fieldsBySource.get(fieldName)?.target ?? fieldName),
                ),
              ),
            ),
          )
        : new Map<string, SfRecord>();
      const mayBeHidden =
        group.some(({ targetId }) => targetId && !current.has(to15(targetId))) && !(await canSeeEveryRecord(context, sobject));
      editCheck ??= await createRunningEditCheck(context);
      const editedBefore = await findEditedBeforeUpdate(context, sobject, group, current, editCheck);
      group.forEach((row) => {
        const record = staged.get(row.sourceId);
        if (!record || !row.targetId) {
          return;
        }
        const isCreated = row.state === 'created';
        const now = current.get(to15(row.targetId));
        if (!now) {
          // Nothing is left to update, so there is nothing to compare with the review either
          const error = {
            code: TARGET_NOT_FOUND_CODE,
            message: `${mayBeHidden ? 'You cannot see the record in the target org any more' : 'The record no longer exists in the target org'}, so its lookups were not updated`,
          };
          settled.push({ sourceId: row.sourceId, patch: { patchError: error } });
          return;
        }
        const { payload, stableValues, droppedLookups, pendingPatch } = transformRecord(context, objectPlan, record, bindings, {
          onlyFields: row.pendingPatch,
          isExisting: !isCreated,
        });
        // Notes about the lookups handled in this pass are written again from what is true now
        const handled = row.pendingPatch ?? [];
        const dropped = Array.from(
          new Set([
            ...(row.droppedLookups ?? []).filter((note) => !handled.some((fieldName) => note.startsWith(`${fieldName}: `))),
            ...droppedLookups,
            ...pendingPatch.map(unwrittenParentNote),
          ]),
        );
        const filledIn = handled.filter((fieldName) => !pendingPatch.includes(fieldName));
        const patchedWith =
          row.writtenWith === settingsIndex && !row.patchedWith
            ? undefined
            : { ...row.patchedWith, ...Object.fromEntries(filledIn.map((fieldName) => [fieldName, settingsIndex])) };
        const values: SfRecord = {};
        const before: SfRecord = {
          Id: row.targetId,
          LastModifiedDate: now.LastModifiedDate,
          LastModifiedById: now.LastModifiedById,
        };
        Object.entries(payload).forEach(([fieldName, value]) => {
          if (value !== null && !valuesEqual(value, now[fieldName], typesByTarget.get(fieldName) ?? 'reference')) {
            values[fieldName] = value;
            before[fieldName] = now[fieldName] ?? null;
          }
        });
        if (!Object.keys(values).length) {
          // Nothing left to write. A record that was matched as unchanged but holds a before image had this lookup
          // written by a request whose response was lost, so it counts as updated and undo restores it.
          const wasUpdated = row.state === 'unchanged' && !!row.beforeImages?.length;
          if (wasUpdated) {
            foundUpdated.push({ ...row, state: 'updated' });
          }
          settled.push({
            sourceId: row.sourceId,
            patch: {
              pendingPatch,
              droppedLookups: dropped,
              patchedWith,
              ...(pendingPatch.length ? {} : { patchError: undefined }),
              ...(wasUpdated ? { state: 'updated' as const, action: 'update' as const } : {}),
            },
          });
          return;
        }
        items.push({
          // For a record the run created this is the last part of the insert that was reviewed
          kind: isCreated ? 'insert' : 'update',
          row,
          payload: { ...values, Id: row.targetId },
          patch: { droppedLookups: dropped, patchedWith, ...getEditedPatch(editedBefore, row) },
          // Undo deletes a record the run created, so only the others need their old value kept
          before: isCreated ? undefined : before,
          current: before,
          comparedAt: state.requests,
          keepPending: pendingPatch,
          changeKeys: getChangeKeys(context, sobject, {
            payload: values,
            stableValues,
            before: isCreated ? withoutPlaceholders(context, sobject, before, getPlaceholders(context, sobject, record)) : before,
          }),
        });
      });
      await rememberTargets(context, foundUpdated);
      await ledger.updateRecords(settled);
      const toSend =
        approvedReview === null ? items : await holdDrifted(context, objectPlan, held, items, findDrift(items, approvedReview));
      await sendBatch(context, objectPlan, state, 'update', 'patch', toSend, false);
    }
    if (!state.needsAnotherRound) {
      return pauseForHeld(context, objectPlan, held);
    }
  }
  throw new Error(`Lookups of ${objectPlan.label} records could not be updated because requests kept failing. Continue to try again.`);
}

export interface LoadOptions {
  /**
   * The review the user agreed to (`LoadPreview.reviewId`). Each record is only written the way that review showed it;
   * the run pauses before anything else is. Left out, an earlier approval stays in force.
   */
  approvedReview?: number;
  /** Refuses to write unless a review was approved, now or earlier. Without it a run nobody ever approved just loads. */
  requireReview?: boolean;
}

/**
 * Staging -> target org. Writes every record that is not in a final state, object by object in plan order, then
 * fills in deferred lookups. Starting it again after a pause, a crash or a retry continues where it left off.
 */
export async function runLoad(context: EngineContext, options: LoadOptions = {}): Promise<void> {
  const { ledger, plan } = context;
  const { phase } = await ledger.getRun();
  if (phase === 'undoing' || phase === 'undone') {
    throw new Error('This migration was undone. Start a new one to write the records again.');
  }
  const session = await startSession(context, options);
  await syncClock(context, { isStart: true });
  await reconcileSentBatches(context);
  // From the first write on, automation can touch these records again, which hides who changed them before
  await keepEditsBeforeLoad(context);
  await completeHistory(context);
  await applyMatchPlanChanges(context);
  for (const sobject of plan.order) {
    checkpoint(context);
    await loadObject(context, plan.objects[sobject], session);
  }
  for (const sobject of plan.order) {
    checkpoint(context);
    await patchObject(context, plan.objects[sobject], session);
  }
  await completeHistory(context);
  await ledger.patchRun({ phase: 'loaded', finishedAt: Date.now(), ...(await summarizeOutcome(context)) });
}

/**
 * What the record states do not say. A record counts as created or updated even when Salesforce rejected one of its
 * lookups afterwards, when a lookup was left empty or when its owner was replaced, and without these numbers such a
 * run looks like an exact copy.
 */
async function summarizeOutcome({ ledger }: EngineContext): Promise<Pick<LedgerRun, 'lookupFailures' | 'outcome'>> {
  let lookupFailures = 0;
  let ownersReplaced = 0;
  let lookupsEmpty = 0;
  let lookupConflicts = 0;
  await ledger.iterateRecords({ states: ['created', 'updated', 'unchanged'] }, async (rows) => {
    rows.forEach(({ patchError, pendingPatch, droppedLookups = [] }) => {
      const isConflict = patchError?.code === CHANGED_MEANWHILE_CODE;
      lookupConflicts += isConflict ? 1 : 0;
      lookupFailures += patchError && !FINAL_LOOKUP_CODES.has(patchError.code) && pendingPatch?.length ? 1 : 0;
      ownersReplaced += droppedLookups.some(isOwnerReplacedNote) ? 1 : 0;
      lookupsEmpty += droppedLookups.some(isLookupNotCopiedNote) ? 1 : 0;
    });
  });
  return { lookupFailures, outcome: { ownersReplaced, lookupsEmpty, lookupConflicts: lookupConflicts || undefined } };
}

/** Puts records that were not written back in line, so the next run tries them again */
export async function resetForRetry(
  { ledger }: Pick<EngineContext, 'ledger'>,
  states: RecordState[] = ['failed', 'blocked'],
): Promise<number> {
  let count = 0;
  await ledger.iterateRecords({ states }, async (rows) => {
    count += rows.length;
    await ledger.updateRecords(
      rows.map((row) => {
        const { sourceId, targetId, beforeImages } = row;
        // A target record that no longer exists would only fail the same way again, and has nothing to restore
        const isGone = isTargetGone(row);
        const patch: RowPatch = {
          state: 'pending',
          error: undefined,
          blockedBy: undefined,
          batchId: undefined,
          // With a before image the target record may have been updated already, and undo has to find it
          targetId: beforeImages?.length && !isGone ? targetId : null,
          attempts: 0,
          ...(isGone ? { decision: undefined, decisionPlan: undefined, beforeImages: undefined } : {}),
        };
        return { sourceId, patch };
      }),
    );
  });
  await ledger.patchRun({ failurePauses: [] });
  return count;
}
