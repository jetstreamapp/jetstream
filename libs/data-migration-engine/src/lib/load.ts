import type { PassState, SendItem } from './batches';
import {
  CHANGED_MEANWHILE_CODE,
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
import { fetchCurrentValues } from './match';
import type { RowPatch, SettleItem, WriteItem } from './prepare';
import { collectRows, collectTargetClaims, forEachStagedGroup, prepareRows } from './prepare';
import { getMatchPlanKey, getObjectSettings } from './recipe';
import { to15 } from './soql';
import {
  bindLookups,
  collectLookupValues,
  isLookupNotCopiedNote,
  isOwnerReplacedNote,
  readStagedRecords,
  transformRecord,
  unwrittenParentNote,
  valuesEqual,
} from './transform';
import type { LedgerRecord, LedgerRun, MigrationRecipe, ObjectPlan, RecordState, SfRecord } from './types';
import { BOUND_STATES, LOADABLE_STATES, MigrationPausedError } from './types';

const MAX_ROUNDS_PER_OBJECT = 6;
/** Depth of a hierarchy whose lookup is required, which is written one level per round */
const MAX_HIERARCHY_ROUNDS = 200;
/** From this many failures on, an object where most records fail pauses the run instead of using up the rest */
const FAILURE_PAUSE_MIN = 100;
const FAILURE_PAUSE_SHARE = 0.5;

/** What one start of the load is allowed to do, and the settings it does it with */
interface LoadSession {
  /** Index of the settings in `LedgerRun.writtenRecipes` */
  settingsIndex: number;
  approval: {
    /** Null when nothing was approved, which headless runs do */
    limits: Record<string, number> | null;
    number: number;
    /** Object -> records updated since the approval. By record, because one that is sent again is still the same update. */
    updated: Map<string, Set<string>>;
  };
}

/** The name says nothing about what is written, so renaming a migration is not a new version of its settings */
export const getSettingsKey = (recipe: MigrationRecipe) => JSON.stringify({ ...recipe, name: '', description: '' });

async function startSession({ ledger, recipe }: EngineContext, approvedUpdates: LoadOptions['approvedUpdates']): Promise<LoadSession> {
  const run = await ledger.getRun();
  const writtenRecipes = [...(run.writtenRecipes ?? [])];
  let settingsIndex = writtenRecipes.findIndex((written) => getSettingsKey(written) === getSettingsKey(recipe));
  if (settingsIndex < 0) {
    settingsIndex = writtenRecipes.push(recipe) - 1;
  }
  const isNewApproval = !!approvedUpdates;
  const number = (run.approvalNumber ?? 0) + (isNewApproval ? 1 : 0);
  await ledger.patchRun({
    writtenRecipes,
    ...(isNewApproval ? { approvedUpdates, approvalNumber: number, needsReview: undefined } : {}),
  });
  const updated: LoadSession['approval']['updated'] = new Map();
  const limits = approvedUpdates ?? run.approvedUpdates ?? null;
  if (limits && !isNewApproval) {
    await ledger.iterateRecords({}, async (rows) => {
      rows.forEach(({ sourceId, sobject, countedInApproval }) => {
        if (countedInApproval === number) {
          updated.set(sobject, (updated.get(sobject) ?? new Set()).add(sourceId));
        }
      });
    });
  }
  return { settingsIndex, approval: { limits, number, updated } };
}

/** Pauses before existing records are updated beyond what was approved, whether by their values or by a later lookup */
async function assertUpdatesApproved(
  { ledger }: EngineContext,
  { sobject, label }: ObjectPlan,
  { limits, updated }: LoadSession['approval'],
  sourceIds: string[],
) {
  if (!limits) {
    return;
  }
  const counted = updated.get(sobject) ?? new Set<string>();
  updated.set(sobject, counted);
  sourceIds.forEach((sourceId) => counted.add(sourceId));
  const limit = limits[sobject] ?? 0;
  if (sourceIds.length && counted.size > limit) {
    await ledger.patchRun({ needsReview: true });
    throw new MigrationPausedError(
      `More existing ${label} records would be updated than approved (${limit.toLocaleString()}). Review the changes before continuing.`,
    );
  }
}

/**
 * Voids what was settled under matching settings that have changed since: choices the user made for single records,
 * and records skipped because nothing matched. Outcomes of lost requests stay settled, they do not depend on settings.
 */
export async function applyMatchPlanChanges(context: EngineContext): Promise<void> {
  const { ledger, plan, recipe } = context;
  const { matchPlans = {} } = await ledger.getRun();
  for (const sobject of plan.order) {
    const planKey = getMatchPlanKey(getObjectSettings(recipe, sobject));
    const hasChanged = !!matchPlans[sobject] && matchPlans[sobject] !== planKey;
    await ledger.iterateRecords({ sobject, states: ['pending', 'needsDecision', 'skipped', 'failed', 'blocked'] }, async (rows) => {
      const changes: { sourceId: string; patch: RowPatch }[] = [];
      rows.forEach(({ sourceId, state, decision, decisionPlan, decisionIsOutcome }) => {
        if (decision) {
          if (!decisionIsOutcome && decisionPlan && decisionPlan !== planKey) {
            changes.push({
              sourceId,
              patch: {
                decision: undefined,
                decisionPlan: undefined,
                ...(state === 'skipped' ? { state: 'pending', error: undefined } : {}),
              },
            });
          }
        } else if (state === 'skipped' && hasChanged) {
          changes.push({ sourceId, patch: { state: 'pending', error: undefined } });
        }
      });
      await ledger.updateRecords(changes);
    });
  }
  await ledger.patchRun({
    matchPlans: Object.fromEntries(plan.order.map((sobject) => [sobject, getMatchPlanKey(getObjectSettings(recipe, sobject))])),
  });
}

/**
 * Measures how far this device's clock is from Salesforce's, on a record that was just created. Lost requests and
 * later edits are recognised by their dates, which are the server's.
 */
async function measureClock(context: EngineContext, sobject: string, run: LedgerRun) {
  const { ledger, target, recipe } = context;
  if (run.clockSkewMs !== undefined || recipe.options.preserveAuditFields) {
    return;
  }
  const [created] = (await collectRows(context, { sobject, states: ['created'] })).slice(-1);
  if (!created?.targetId) {
    return;
  }
  try {
    const measuredAt = Date.now();
    await target.queryPages(`SELECT Id, CreatedDate FROM ${sobject} WHERE Id = '${created.targetId}'`, async ([record]) => {
      const createdAt = Date.parse(String(record?.CreatedDate));
      if (!Number.isNaN(createdAt)) {
        await ledger.patchRun({ clockSkewMs: createdAt - measuredAt });
      }
    });
  } catch (ex) {
    context.logger.info('The clock of the target org could not be compared', { message: String(ex) });
  }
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

async function loadObject(context: EngineContext, objectPlan: ObjectPlan, { settingsIndex, approval }: LoadSession): Promise<void> {
  const { ledger, recipe, target } = context;
  const { sobject } = objectPlan;
  const state = createPassState();
  if (!(await ledger.countRecords({ sobject, states: LOADABLE_STATES }))) {
    return;
  }
  let claims = await collectTargetClaims(context, objectPlan);

  try {
    for (let round = 0; round < MAX_HIERARCHY_ROUNDS; round++) {
      state.needsAnotherRound = false;
      const total = await ledger.countRecords({ sobject, states: LOADABLE_STATES });
      if (!total) {
        break;
      }
      state.total = state.done + total;
      // The canary batch is always a small Collections request
      const isCanaryBatch = recipe.options.canary && !(await ledger.getRun()).canaryDone;
      const useBulk = !!target.bulkSubmit && !isCanaryBatch && !state.bulkRefused && usesBulkApi(recipe.options, total);
      const batchSize = useBulk ? recipe.options.bulkBatchSize : recipe.options.batchSize;
      const pending: Record<'insert' | 'update', WriteItem[]> = { insert: [], update: [] };
      const flush = async (kind: 'insert' | 'update', force: boolean) => {
        while (pending[kind].length >= batchSize || (force && pending[kind].length)) {
          await sendBatch(context, objectPlan, state, kind, 'load', pending[kind].splice(0, batchSize), useBulk);
          await maybePauseForCanary(context);
          await pauseOnFailures(context, objectPlan, state);
        }
      };

      await forEachStagedGroup(context, sobject, LOADABLE_STATES, async (rows, staged) => {
        const prepared = await prepareRows(context, objectPlan, rows, staged, claims);
        const updates = prepared.filter(({ kind }) => kind === 'update');
        await assertUpdatesApproved(
          context,
          objectPlan,
          approval,
          updates.map(({ row }) => row.sourceId),
        );
        updates.forEach(({ patch }) => (patch.countedInApproval = approval.number));
        prepared.forEach(({ patch }) => Object.assign(patch, { writtenWith: settingsIndex, patchedWith: undefined, ...patch }));
        const settled = prepared.filter((item): item is SettleItem => item.kind === 'settle');
        if (settled.length) {
          await ledger.updateRecords(settled.map(({ row, patch }) => ({ sourceId: row.sourceId, patch })));
          await rememberTargets(
            context,
            settled
              .filter(({ patch }) => patch.state && BOUND_STATES.includes(patch.state))
              .map(({ row, patch }) => ({ sourceId: row.sourceId, targetId: patch.targetId, sobject })),
          );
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
      });
      await flush('insert', true);
      await flush('update', true);
      const requeued = await requeueWrittenParents(context, sobject);
      if (!requeued && !(state.needsAnotherRound && round < MAX_ROUNDS_PER_OBJECT)) {
        break;
      }
      if (requeued) {
        claims = await collectTargetClaims(context, objectPlan);
      }
    }
    await measureClock(context, sobject, await ledger.getRun());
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

/**
 * Fills in what was left out on insert: lookups to records that did not exist yet, and values a record can only take
 * once its children are there. A lookup whose parent is still not written stays pending, so it is filled in by a
 * later run once the parent is retried.
 */
async function patchObject(context: EngineContext, objectPlan: ObjectPlan, { settingsIndex, approval }: LoadSession): Promise<void> {
  const { ledger } = context;
  const { sobject } = objectPlan;
  const { batchSize } = context.recipe.options;
  const state = createPassState();
  const fieldsBySource = new Map(objectPlan.fields.map((field) => [field.source, field]));
  const typesByTarget = new Map(objectPlan.fields.map(({ target, type }) => [target, type]));

  for (let round = 0; round < MAX_ROUNDS_PER_OBJECT; round++) {
    state.needsAnotherRound = false;
    // Later rounds only exist for requests that got no answer; rows Salesforce rejected wait for the next run.
    // A record someone changed while the answer was lost is never written over, and one that is gone cannot be.
    const rows = (await collectRows(context, { sobject, hasPendingPatch: true, states: ['created', 'updated', 'unchanged'] })).filter(
      ({ patchError }) => (!round || !patchError) && !FINAL_LOOKUP_CODES.has(patchError?.code ?? ''),
    );
    if (!rows.length) {
      return;
    }
    state.total = state.done + rows.length;
    for (let i = 0; i < rows.length; i += batchSize) {
      checkpoint(context);
      const group = rows.slice(i, i + batchSize);
      const staged = await readStagedRecords(context, sobject, group);
      const bindings = await bindLookups(context, collectLookupValues(objectPlan, Array.from(staged.values())));
      const items: SendItem[] = [];
      const settled: { sourceId: string; patch: RowPatch }[] = [];
      // Records that existed before the run may already have the right value, and need their old value kept for undo
      const existing = group.filter(({ state: rowState, targetId }) => rowState !== 'created' && targetId);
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
      group.forEach((row) => {
        const record = staged.get(row.sourceId);
        if (!record || !row.targetId) {
          return;
        }
        const now = current.get(to15(row.targetId));
        if (row.state !== 'created' && !now) {
          // Nothing is left to update, so it is not held against the updates that were approved either
          const error = {
            code: TARGET_NOT_FOUND_CODE,
            message: 'The record no longer exists in the target org, so its lookups were not updated',
          };
          settled.push({ sourceId: row.sourceId, patch: { patchError: error } });
          return;
        }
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
        const filledIn = handled.filter((fieldName) => !pendingPatch.includes(fieldName));
        const patchedWith =
          row.writtenWith === settingsIndex && !row.patchedWith
            ? undefined
            : { ...row.patchedWith, ...Object.fromEntries(filledIn.map((fieldName) => [fieldName, settingsIndex])) };
        const values: SfRecord = {};
        const before: SfRecord = { Id: row.targetId };
        Object.entries(payload).forEach(([fieldName, value]) => {
          if (value !== null && !(now && valuesEqual(value, now[fieldName], typesByTarget.get(fieldName) ?? 'reference'))) {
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
              patchedWith,
              ...(pendingPatch.length ? {} : { patchError: undefined }),
              ...(wasUpdated ? { state: 'updated' as const, action: 'update' as const } : {}),
            },
          });
          return;
        }
        items.push({
          row,
          payload: { ...values, Id: row.targetId },
          patch: {
            droppedLookups: dropped,
            patchedWith,
            ...(row.state === 'created' ? {} : { countedInApproval: approval.number }),
          },
          before: now ? before : undefined,
          keepPending: pendingPatch,
        });
      });
      await ledger.updateRecords(settled);
      await assertUpdatesApproved(
        context,
        objectPlan,
        approval,
        items.filter(({ row }) => row.state !== 'created').map(({ row }) => row.sourceId),
      );
      await sendBatch(context, objectPlan, state, 'update', 'patch', items, false);
    }
    if (!state.needsAnotherRound) {
      return;
    }
  }
  throw new Error(`Lookups of ${objectPlan.label} records could not be updated because requests kept failing. Continue to try again.`);
}

export interface LoadOptions {
  /**
   * Updates per object the user agreed to on the review. The run pauses before it writes more. Left out, an earlier
   * approval stays in force with what was already updated under it.
   */
  approvedUpdates?: Record<string, number>;
}

/**
 * Staging -> target org. Writes every record that is not in a final state, object by object in plan order, then
 * fills in deferred lookups. Starting it again after a pause, a crash or a retry continues where it left off.
 */
export async function runLoad(context: EngineContext, { approvedUpdates }: LoadOptions = {}): Promise<void> {
  const { ledger, plan } = context;
  const { phase, startedLoadAt, writeOrder = [] } = await ledger.getRun();
  if (phase === 'undoing' || phase === 'undone') {
    throw new Error('This migration was undone. Start a new one to write the records again.');
  }
  await ledger.patchRun({
    phase: 'loading',
    startedLoadAt: startedLoadAt ?? Date.now(),
    writeOrder: [...writeOrder.filter((sobject) => !plan.order.includes(sobject)), ...plan.order],
    outcome: undefined,
  });
  const session = await startSession(context, approvedUpdates);
  await reconcileSentBatches(context);
  await applyMatchPlanChanges(context);
  for (const sobject of plan.order) {
    checkpoint(context);
    await loadObject(context, plan.objects[sobject], session);
  }
  for (const sobject of plan.order) {
    checkpoint(context);
    await patchObject(context, plan.objects[sobject], session);
  }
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
      rows.map(({ sourceId, error, targetId, beforeImages }: LedgerRecord) => {
        // A target record that no longer exists would only fail the same way again, and has nothing to restore
        const isGone = error?.code === TARGET_NOT_FOUND_CODE;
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
