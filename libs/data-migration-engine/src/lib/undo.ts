import { firstError, getFieldTypeLookup, getImageFields, reconcileSentBatches, TARGET_NOT_FOUND_CODE } from './batches';
import type { EngineContext } from './context';
import { checkpoint, getDescribe } from './context';
import { getBeforeDelete, needsChangeBeforeDelete } from './handlers';
import { fetchCurrentValues } from './match';
import type { RowPatch } from './prepare';
import { to15 } from './soql';
import { readStagedRecords, valuesEqual } from './transform';
import type { CollectionResult, LedgerRecord, LedgerRun, RecordState, SfRecord } from './types';
import { createUndoHold, type UndoHold } from './undo-hold';
import { createOthersCheck, getOtherKey, type OtherRecord, type OthersCheck } from './undo-others';

/** Automation that runs after the save still counts as part of the run */
const EDIT_GRACE_MS = 5 * 60 * 1000;
/** How far the measured difference between the clocks can be off */
const CLOCK_TOLERANCE_MS = 10 * 1000;
const MAX_BODY_BYTES = 6_000_000;
const MAX_FIELDS_NAMED = 5;
const STILL_REFERENCED_CODE = 'STILL_REFERENCED';
const MAX_OTHER_EXAMPLES = 10;
const CONFIRM_AGAIN_MESSAGE = 'The records to undo changed since you confirmed. Check the numbers and confirm again.';

type WrittenRecord = LedgerRecord & { targetId: string };

export interface UndoOptions {
  /**
   * Also take back records that were changed after the migration wrote them, and delete the ones that records the
   * migration did not create depend on. Off unless the user asks for it.
   */
  overwriteChanges?: boolean;
  /**
   * What the user agreed to. Undo stops before it changes anything when it would delete or restore a record that was
   * not part of it, take back an edit that was not there yet, or delete a record of somebody else that was not shown,
   * or when an object can no longer be checked for those.
   */
  confirmed?: Pick<UndoPlan, 'records'> & Partial<Pick<UndoPlan, 'others'>>;
}

/**
 * What undo is expected to do with one record. `edited` ones were changed since the migration, `held` ones are pointed
 * at by a record that is kept: both are only taken back with `overwriteChanges`. `kept` ones stay either way.
 */
export type PlannedUndo = 'delete' | 'deleteEdited' | 'deleteHeld' | 'deleteKept' | 'restore' | 'restoreEdited';

/** Records the migration did not create, but that depend on records it did: they go with them, or lose a lookup */
export interface UndoOthers {
  /** Deleted by Salesforce along with the record they belong to */
  deleted: number;
  /** Only lose the lookup that points at a deleted record */
  unlinked: number;
  examples: OtherRecord[];
  /** `getOtherKey` of each of them */
  keys: Set<string>;
  /** Objects that cannot be queried, so it is not known whether they have such records. Leaves out what every org has. */
  unchecked: string[];
}

/** What undo would do, worked out without changing anything in the target */
export interface UndoPlan {
  /** Records this run inserted that are still there */
  deletes: number;
  /** Records this run updated that do not have their previous values */
  restores: number;
  /** Inserted records that somebody changed since. Part of `deletes`, but kept unless the user asks to delete them too. */
  editedSince: number;
  /** Updated records that somebody changed since. Part of `restores`, but kept unless the user asks to restore them too. */
  restoresEditedSince: number;
  /** Other inserted records that stay because a record that is kept points at them. Part of `deletes`. */
  heldBack: number;
  /** The same when records changed since are undone too: all that is kept then is what the user left as it is */
  heldBackWithOverwrite: number;
  /** Target records (15 characters) of lost inserts the user confirmed. Part of `deletes`. */
  confirmedInserts: Set<string>;
  /** Records that need no change any more. Undo only marks them as undone. */
  alreadyUndone: number;
  /** Records of lost requests that nobody has decided about. They may exist and are left alone. */
  unknown: number;
  /** Kept, with the records they depend on (part of `heldBack`), unless the user asks to undo changes too */
  others: UndoOthers;
  /** Target record (15 characters) -> what undo is expected to do with it */
  records: Map<string, PlannedUndo>;
}

const isEdited = (planned: PlannedUndo) => planned === 'deleteEdited' || planned === 'restoreEdited';
const isDelete = (planned: PlannedUndo) => planned !== 'restore' && planned !== 'restoreEdited';

function isTakenBack(planned: PlannedUndo, overwriteChanges: boolean | undefined) {
  return planned === 'delete' || planned === 'restore' || (!!overwriteChanges && planned !== 'deleteKept');
}

/** Whether undo would do something the user did not agree to. Records that need nothing any more are fine. */
function isBeyondConfirmed(
  { records, others }: Pick<UndoPlan, 'records' | 'others'>,
  { records: confirmed, others: confirmedOthers }: NonNullable<UndoOptions['confirmed']>,
  { overwriteChanges }: Pick<UndoOptions, 'overwriteChanges'>,
): boolean {
  if (others.unchecked.some((name) => !confirmedOthers?.unchecked.includes(name))) {
    return true;
  }
  if (overwriteChanges && Array.from(others.keys).some((key) => !confirmedOthers?.keys.has(key))) {
    return true;
  }
  return Array.from(records).some(([targetId, planned]) => {
    if (!isTakenBack(planned, overwriteChanges)) {
      return false;
    }
    const agreed = confirmed.get(targetId);
    return (
      !agreed ||
      !isTakenBack(agreed, overwriteChanges) ||
      isDelete(agreed) !== isDelete(planned) ||
      (isEdited(planned) && !isEdited(agreed))
    );
  });
}

const getCreatedIds = ({ records }: UndoPlan) =>
  new Set(Array.from(records).flatMap(([targetId, planned]) => (isDelete(planned) ? [targetId] : [])));

/** How many records an undo with these options is expected to change */
export function getUndoCounts(plan: UndoPlan, { overwriteChanges }: Pick<UndoOptions, 'overwriteChanges'> = {}) {
  const { deletes, restores, editedSince, restoresEditedSince, heldBack, heldBackWithOverwrite } = plan;
  /** The part of the deletes that rests on what the user said about a lost request */
  const confirmedInserts = Array.from(plan.confirmedInserts).filter((targetId) => {
    const planned = plan.records.get(targetId);
    return !!planned && isTakenBack(planned, overwriteChanges);
  }).length;
  return overwriteChanges
    ? { deletes: deletes - heldBackWithOverwrite, restores, heldBack: heldBackWithOverwrite, confirmedInserts }
    : { deletes: deletes - editedSince - heldBack, restores: restores - restoresEditedSince, heldBack, confirmedInserts };
}

const changedSince = (message: string): RowPatch => ({ state: 'undoFailed', error: { code: 'CHANGED_SINCE', message } });

const stillReferenced: RowPatch = {
  state: 'undoFailed',
  error: { code: STILL_REFERENCED_CODE, message: 'Not deleted, because a record that stays in the org still points at it' },
};

const isEditedSince = ({ state, error }: LedgerRecord) => state === 'undoFailed' && error?.code === 'CHANGED_SINCE';

/** Objects in the order they were written, whatever has become of the plan since */
async function getWriteOrder({ ledger, plan }: EngineContext): Promise<string[]> {
  const { writeOrder = plan.order } = await ledger.getRun();
  return Array.from(new Set([...writeOrder, ...plan.order, ...Object.keys(await ledger.summarize())]));
}

interface TimeWindow {
  startedAt: number;
  endedAt: number;
}

interface EditCheck {
  /** When the run was writing, on this device's clock. A run that was continued later has a gap in between. */
  writes: TimeWindow[];
  clockSkewMs: number;
  /** Undo changes records too: deleting a child changes the modified date of its parent */
  attempts: NonNullable<LedgerRun['undoAttempts']>;
}

async function createEditCheck({ ledger, timing }: EngineContext): Promise<EditCheck> {
  const { clockSkewMs = 0, startedLoadAt, updatedAt, undoAttempts: attempts = [] } = await ledger.getRun();
  const writes: TimeWindow[] = [];
  const batches = (await ledger.listBatches('settled')).sort((batchA, batchB) => batchA.sentAt - batchB.sentAt);
  batches.forEach(({ sentAt, settledAt = sentAt, completedAt, api }) => {
    // A request can be looked into days later, but it was over long before that
    const latest =
      completedAt === undefined ? sentAt + (api === 'bulk' ? timing.bulkTimeoutMs : timing.lostRequestMs) : completedAt - clockSkewMs;
    const writtenAt = Math.min(settledAt, latest);
    const endedAt = Math.max(sentAt, writtenAt) + EDIT_GRACE_MS;
    const last = writes.at(-1);
    if (last && sentAt <= last.endedAt) {
      last.endedAt = Math.max(last.endedAt, endedAt);
    } else {
      writes.push({ startedAt: sentAt, endedAt });
    }
  });
  if (!writes.length) {
    writes.push({ startedAt: 0, endedAt: (startedLoadAt || updatedAt) + EDIT_GRACE_MS });
  }
  return { writes, clockSkewMs, attempts };
}

/**
 * The records somebody changed after the run created them, going by what the target has now. Changes saved by the
 * running user while the run was writing or an undo was under way are the migration's own, everything else is not.
 */
async function findEdited(
  context: EngineContext,
  sobject: string,
  rows: WrittenRecord[],
  current: Map<string, SfRecord>,
  { writes, clockSkewMs, attempts }: EditCheck,
): Promise<{ sourceId: string; patch: RowPatch }[]> {
  const suspects = rows.flatMap((row) => {
    const now = current.get(to15(row.targetId));
    if (!now) {
      return [];
    }
    const isOther = !!now.LastModifiedById && to15(String(now.LastModifiedById)) !== to15(context.targetInfo.userId);
    const changedAt = Date.parse(String(now.LastModifiedDate)) - clockSkewMs;
    const isLater = ![...writes, ...attempts].some(
      ({ startedAt, endedAt }) => changedAt >= startedAt - CLOCK_TOLERANCE_MS && changedAt <= endedAt + CLOCK_TOLERANCE_MS,
    );
    return isOther || isLater ? [{ row, now, isOther }] : [];
  });
  if (!suspects.length) {
    return [];
  }
  // With audit fields carried over a record is created as last modified by someone else. Any edit since would have
  // replaced that date, so a record that still has the date from the source was not changed.
  const staged = await readStagedRecords(
    context,
    sobject,
    suspects.map(({ row }) => row),
  ).catch(() => new Map<string, SfRecord>());
  return suspects
    .filter(({ row, now }) => {
      const sourceDate = staged.get(row.sourceId)?.LastModifiedDate;
      return !sourceDate || !valuesEqual(sourceDate, now.LastModifiedDate, 'datetime');
    })
    .map(({ row, isOther }) => ({
      sourceId: row.sourceId,
      patch: changedSince(`${isOther ? 'Changed by another user' : 'Changed'} after the migration inserted it, so it was not deleted`),
    }));
}

/**
 * Hands the records of one object that undo has to take back to `onPage`, a batch at a time, so the size of the run
 * never decides how much is held in memory. Records a previous undo could not take back come first: the ones that
 * fail in this pass must not be picked up a second time by it.
 */
async function forEachUndoPage(
  context: EngineContext,
  sobject: string,
  state: 'created' | 'updated',
  onPage: (rows: WrittenRecord[]) => Promise<void>,
  step = 'undo',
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
        const rows = page.filter((row): row is WrittenRecord => !!row.targetId && (row.state === state || row.action === action));
        if (rows.length) {
          await onPage(rows);
        }
        done += page.length;
        context.progress({ step, sobject, done, total });
      },
      context.recipe.options.batchSize,
    );
  }
}

/** Sends records in as many requests as their size needs. Results are in the order of the records. */
async function sendInParts(
  context: EngineContext,
  op: 'update' | 'delete',
  sobject: string,
  records: SfRecord[],
): Promise<CollectionResult[]> {
  const size = new TextEncoder().encode(JSON.stringify(records)).length;
  if (records.length > 1 && size > MAX_BODY_BYTES) {
    const middle = Math.ceil(records.length / 2);
    return [
      ...(await sendInParts(context, op, sobject, records.slice(0, middle))),
      ...(await sendInParts(context, op, sobject, records.slice(middle))),
    ];
  }
  // Putting a value back is not something a duplicate rule should be able to stop
  return context.target.collections(op, sobject, records, { allowDuplicates: true, runAssignmentRules: false });
}

/** Keeps how far this attempt got, so a later one can tell its changes from edits made in between */
async function recordAttempt({ ledger }: EngineContext, { attempts }: EditCheck, stillRunningMs = 0) {
  const endsAt = Date.now() + stillRunningMs;
  await ledger.patchRun({
    undoAttempts: attempts.map(({ startedAt, endedAt }) => ({ startedAt, endedAt: Number.isFinite(endedAt) ? endedAt : endsAt })),
  });
}

/** Stored before the request as well: when its response is lost, what it changed must not look like somebody's edit */
async function sendInAttempt(context: EngineContext, check: EditCheck, op: 'update' | 'delete', sobject: string, records: SfRecord[]) {
  await recordAttempt(context, check, context.timing.lostRequestMs);
  const results = await sendInParts(context, op, sobject, records);
  await recordAttempt(context, check);
  return results;
}

/**
 * Forgets what the undone records became, or puts back what an earlier migration had remembered for them. That one
 * can be undone first, so its record only counts while it exists.
 */
async function forgetTargets(context: EngineContext, sobject: string, rows: WrittenRecord[]) {
  const { idMap, sourceOrgId, targetInfo } = context;
  if (!idMap || !sourceOrgId || !rows.length) {
    return;
  }
  const replaced = rows.map(({ replacedTargetId }) => replacedTargetId).filter((targetId): targetId is string => !!targetId);
  const existing = replaced.length ? await fetchCurrentValues(context, sobject, replaced, []) : new Map<string, SfRecord>();
  await idMap.remove(
    sourceOrgId,
    targetInfo.orgId,
    rows.map(({ sourceId, targetId, replacedTargetId, replacedIsWritten }) => ({
      sourceId,
      targetId,
      previousIsWritten: replacedIsWritten,
      previousTargetId: replacedTargetId && existing.has(to15(replacedTargetId)) ? replacedTargetId : undefined,
    })),
  );
}

/** A record that is back to what it was before any migration wrote it is only remembered as a match */
async function forgetFirstWrites({ idMap, sourceOrgId, targetInfo }: EngineContext, rows: WrittenRecord[]) {
  // The record a lost insert became was made by the run and stays in the target
  const written = rows.filter(
    ({ isFirstWrite, replacedTargetId, decision, decisionIsOutcome }) =>
      isFirstWrite && !replacedTargetId && !(decisionIsOutcome && decision?.kind === 'link'),
  );
  if (!idMap || !sourceOrgId || !written.length) {
    return;
  }
  const entries = await idMap.getEntries(
    sourceOrgId,
    targetInfo.orgId,
    written.map(({ sourceId }) => sourceId),
  );
  await idMap.put(
    sourceOrgId,
    targetInfo.orgId,
    written
      .filter(({ targetId }, i) => to15(entries[i]?.targetId ?? '') === to15(targetId))
      .map(({ sourceId, targetId, sobject }) => ({ sourceId, targetId, sobject, isWritten: false })),
  );
}

/** Settles everything that is still open, so the ledger says what this run wrote before any of it is taken back */
async function settleOutcomes(context: EngineContext) {
  const { ledger } = context;
  await reconcileSentBatches(context);
  // A record that holds a before image but does not count as updated was left behind by an earlier version, which put
  // it back in line, or by an update that got no result: either may have been applied
  await ledger.iterateRecords({ states: ['pending', 'unchanged', 'failed'] }, async (rows) => {
    await ledger.updateRecords(
      rows
        .filter(({ beforeImages, targetId }) => beforeImages?.length && targetId)
        .map(({ sourceId }) => ({ sourceId, patch: { state: 'updated', action: 'update' } })),
    );
  });
}

/**
 * Looks at every record the run created that is still there. Done on every attempt and before the first record is
 * deleted, because a record can be edited while an undo is paused.
 */
async function inspectCreated(
  context: EngineContext,
  sobject: string,
  check: EditCheck,
  onInspected?: (rows: { existing: WrittenRecord[]; edited: WrittenRecord[] }) => Promise<void>,
) {
  const edited: { sourceId: string; patch: RowPatch }[] = [];
  let existing = 0;
  let gone = 0;
  /** Records found to be edited by an earlier attempt, which stay that way */
  let editedBefore = 0;
  await forEachUndoPage(
    context,
    sobject,
    'created',
    async (rows) => {
      const current = await fetchCurrentValues(
        context,
        sobject,
        rows.map(({ targetId }) => targetId),
        [],
      );
      const found = rows.filter(({ targetId }) => current.has(to15(targetId)));
      const unmarked = found.filter((row) => !isEditedSince(row));
      existing += found.length;
      gone += rows.length - found.length;
      editedBefore += found.length - unmarked.length;
      const newlyEdited = await findEdited(context, sobject, unmarked, current, check);
      edited.push(...newlyEdited);
      const editedIds = new Set(newlyEdited.map(({ sourceId }) => sourceId));
      await onInspected?.({ existing: found, edited: found.filter((row) => isEditedSince(row) || editedIds.has(row.sourceId)) });
    },
    'undoCheck',
  );
  return { edited, existing, gone, editedCount: edited.length + editedBefore };
}

/**
 * Records that stay whatever this undo does: the user left them as they are, has not decided about them, or said that a
 * lost insert became a record that nothing shows it created. That one is never deleted, only the lookups filled in
 * later are taken back.
 */
const isLeftAlone = ({ state, decision, decisionIsOutcome, isConfirmedInsert }: LedgerRecord) =>
  state === 'skipped' || state === 'unknown' || (!!decisionIsOutcome && !isConfirmedInsert && decision?.kind === 'link');

/** Holds back what the matching records point at. Has to come before the first delete. */
async function holdForKept(context: EngineContext, hold: UndoHold, order: string[], isKept: (row: LedgerRecord) => boolean) {
  for (const sobject of order) {
    await context.ledger.iterateRecords(
      { sobject, states: ['skipped', 'unknown', 'undoFailed', 'unchanged', 'linked', 'updated', 'undone'] },
      async (page) => {
        checkpoint(context);
        await hold.keep(sobject, page.filter(isKept));
      },
      context.recipe.options.batchSize,
    );
  }
}

export async function planUndo(context: EngineContext): Promise<UndoPlan> {
  return (await inspectWritten(context)).plan;
}

interface InspectedRun {
  plan: UndoPlan;
  /** Created records found to be changed since */
  edited: { sourceId: string; patch: RowPatch }[];
  /** Object -> created records that a record of somebody else depends on */
  parentsOfOthers: Map<string, Set<string>>;
}

/** The plan, and what it found on the way, for an undo that goes on from here */
async function inspectWritten(context: EngineContext): Promise<InspectedRun> {
  const { ledger } = context;
  await settleOutcomes(context);
  const check = await createEditCheck(context);
  const order = await getWriteOrder(context);
  const hold = createUndoHold(context, order);
  const plan: UndoPlan = {
    deletes: 0,
    restores: 0,
    editedSince: 0,
    restoresEditedSince: 0,
    heldBack: 0,
    heldBackWithOverwrite: 0,
    confirmedInserts: new Set(),
    alreadyUndone: 0,
    unknown: await ledger.countRecords({ states: ['unknown'] }),
    others: { deleted: 0, unlinked: 0, examples: [], keys: new Set(), unchecked: [] },
    records: new Map(),
  };
  const { records } = plan;
  const createdIds = new Map<string, string[]>();
  /** Lookups undo puts back before it deletes anything: child record -> fields */
  const restoredFields = new Map<string, Set<string>>();
  const edited: { sourceId: string; patch: RowPatch }[] = [];
  await holdForKept(context, hold, order, isLeftAlone);
  plan.heldBackWithOverwrite = hold.heldIds.size;
  const alwaysHeld = new Set(hold.heldIds);
  const editedTargetIds = new Set<string>();
  for (const sobject of order) {
    const {
      existing,
      gone,
      editedCount,
      edited: newlyEdited,
    } = await inspectCreated(context, sobject, check, async (inspected) => {
      inspected.existing.forEach(({ targetId, isConfirmedInsert }) => {
        records.set(to15(targetId), 'delete');
        if (isConfirmedInsert) {
          plan.confirmedInserts.add(to15(targetId));
        }
      });
      createdIds.set(sobject, [...(createdIds.get(sobject) ?? []), ...inspected.existing.map(({ targetId }) => targetId)]);
      inspected.edited.forEach(({ targetId }) => {
        editedTargetIds.add(to15(targetId));
        records.set(to15(targetId), 'deleteEdited');
      });
      await hold.keep(sobject, inspected.edited);
    });
    edited.push(...newlyEdited);
    plan.deletes += existing;
    plan.alreadyUndone += gone;
    plan.editedSince += editedCount;
    await forEachUndoPage(
      context,
      sobject,
      'updated',
      async (rows) => {
        const { toRestore, changed, unchanged } = await compareUpdated(context, sobject, rows);
        plan.restores += toRestore.length + changed.length;
        plan.restoresEditedSince += changed.length;
        plan.alreadyUndone += unchanged.length;
        // One that was changed since is not put back by default, but then it is kept and holds what it points at
        [...toRestore, ...changed].forEach(({ row, payload }) => restoredFields.set(to15(row.targetId), new Set(Object.keys(payload))));
        toRestore.forEach(({ row }) => records.set(to15(row.targetId), 'restore'));
        changed.forEach(({ row }) => records.set(to15(row.targetId), 'restoreEdited'));
        await hold.keep(
          sobject,
          changed.map(({ row }) => row),
        );
      },
      'undoCheck',
    );
  }
  const parentsOfOthers = await findOthers(context, order, plan.others, {
    // What the user left as it is stays anyway, with everything it points at
    createdIds: new Map(Array.from(createdIds, ([sobject, ids]) => [sobject, ids.filter((targetId) => !alwaysHeld.has(to15(targetId)))])),
    ownIds: getCreatedIds(plan),
    isPutBack: ({ id, field }) => !!restoredFields.get(to15(id))?.has(field),
  });
  for (const [sobject, parentIds] of parentsOfOthers) {
    await hold.holdTargets(sobject, parentIds);
  }
  plan.heldBack = Array.from(hold.heldIds).filter((targetId) => !editedTargetIds.has(targetId)).length;
  hold.heldIds.forEach((targetId) => {
    if (alwaysHeld.has(targetId)) {
      records.set(targetId, 'deleteKept');
    } else if (records.get(targetId) === 'delete') {
      records.set(targetId, 'deleteHeld');
    }
  });
  return { plan, edited, parentsOfOthers };
}

/** Counts in `others` what depends on the created records, and returns those records by object */
async function findOthers(
  context: EngineContext,
  order: string[],
  others: UndoOthers,
  { createdIds, ownIds, isPutBack }: { createdIds: Map<string, string[]>; ownIds: Set<string>; isPutBack: (other: OtherRecord) => boolean },
): Promise<InspectedRun['parentsOfOthers']> {
  const check = await createOthersCheck(context, order, ownIds);
  const parentsOfOthers: InspectedRun['parentsOfOthers'] = new Map();
  const deletedIds = new Set<string>();
  const unlinkedIds = new Set<string>();
  for (const [sobject, targetIds] of createdIds) {
    context.progress({ step: 'undoCheck', sobject, message: 'Looking for records added by others' });
    const parentIds = new Set<string>();
    await check.find(sobject, targetIds, (found) => {
      found
        .filter((other) => !isPutBack(other))
        .forEach((other) => {
          parentIds.add(to15(other.parentId));
          others.keys.add(getOtherKey(other));
          const ids = other.isDeleted ? deletedIds : unlinkedIds;
          if (!ids.has(to15(other.id)) && others.examples.length < MAX_OTHER_EXAMPLES) {
            others.examples.push(other);
          }
          ids.add(to15(other.id));
        });
    });
    parentsOfOthers.set(sobject, parentIds);
  }
  others.deleted = deletedIds.size;
  others.unlinked = Array.from(unlinkedIds).filter((id) => !deletedIds.has(id)).length;
  others.unchecked = Array.from(check.unchecked).sort();
  return parentsOfOthers;
}

/** Some records cannot be deleted in the state the run left them in, an activated order for one */
async function prepareDeletes(
  context: EngineContext,
  sobject: string,
  { overwriteChanges }: UndoOptions,
  check: EditCheck,
  hold: UndoHold,
) {
  if (!needsChangeBeforeDelete(sobject)) {
    return;
  }
  const change = getBeforeDelete(sobject, await getDescribe(context, 'target', sobject));
  if (!change) {
    return;
  }
  await forEachUndoPage(context, sobject, 'created', async (page) => {
    const rows = overwriteChanges ? page : page.filter((row) => !isEditedSince(row));
    const current = await fetchCurrentValues(
      context,
      sobject,
      rows.map(({ targetId }) => targetId),
      [change.field],
    );
    const edited = overwriteChanges ? [] : await findEdited(context, sobject, rows, current, check);
    await context.ledger.updateRecords(edited);
    const editedIds = new Set(edited.map(({ sourceId }) => sourceId));
    await hold.keep(
      sobject,
      rows.filter(({ sourceId }) => editedIds.has(sourceId)),
    );
    const toChange = rows.filter(({ sourceId, targetId }) => {
      if (editedIds.has(sourceId) || hold.heldIds.has(to15(targetId))) {
        return false;
      }
      const now = current.get(to15(targetId));
      return now && now[change.field] !== change.value;
    });
    if (toChange.length) {
      // A record that refuses is reported with its reason when it is deleted
      await sendInAttempt(
        context,
        check,
        'update',
        sobject,
        toChange.map(({ targetId }) => ({ [change.field]: change.value, Id: targetId })),
      );
    }
  });
}

/**
 * Deletes the records the run created, except the ones that were changed since and the ones a kept record points at:
 * Salesforce deletes the children of a record along with it, or empties their lookup.
 */
async function undoCreated(
  context: EngineContext,
  sobject: string,
  { overwriteChanges, confirmed }: UndoOptions,
  check: EditCheck,
  hold: UndoHold,
  othersCheck: OthersCheck,
) {
  const { ledger } = context;
  // Without a confirmation there is nobody who was shown a list, only the choice itself
  const isAgreed = (other: OtherRecord) => !!overwriteChanges && (!confirmed || !!confirmed.others?.keys.has(getOtherKey(other)));
  await forEachUndoPage(context, sobject, 'created', async (page) => {
    const current = await fetchCurrentValues(
      context,
      sobject,
      page.map(({ targetId }) => targetId),
      [],
    );
    const undone: RowPatch = { state: 'undone', error: undefined, pendingPatch: [] };
    const isGone = ({ targetId }: WrittenRecord) => !current.has(to15(targetId));
    // Marked before the first delete. A record that was edited stays edited, so only the user can let it go.
    const rows = overwriteChanges ? page : page.filter((row) => !isEditedSince(row) || isGone(row));
    // Checked once more right before the delete: an undo of many records takes long enough for somebody to edit one
    const edited = overwriteChanges ? [] : await findEdited(context, sobject, rows, current, check);
    const editedIds = new Set(edited.map(({ sourceId }) => sourceId));
    await hold.keep(
      sobject,
      rows.filter(({ sourceId }) => editedIds.has(sourceId)),
    );
    const remaining = rows.filter((row) => !isGone(row) && !editedIds.has(row.sourceId));
    const isHeld = ({ targetId }: WrittenRecord) => hold.heldIds.has(to15(targetId));
    if (!overwriteChanges || confirmed) {
      // Also checked right before the delete: Salesforce would take along what was added in the meantime
      const parentIds = new Set<string>();
      await othersCheck.find(
        sobject,
        remaining.filter((row) => !isHeld(row)).map(({ targetId }) => targetId),
        (found) => found.filter((other) => !isAgreed(other)).forEach(({ parentId }) => parentIds.add(to15(parentId))),
        { isBeforeDelete: true },
      );
      if (confirmed && Array.from(othersCheck.unchecked).some((name) => !confirmed.others?.unchecked.includes(name))) {
        throw new Error(CONFIRM_AGAIN_MESSAGE);
      }
      await hold.hold(
        sobject,
        remaining.filter(({ targetId }) => parentIds.has(to15(targetId))),
      );
    }
    const changes: { sourceId: string; patch: RowPatch }[] = [
      ...rows.filter(isGone).map(({ sourceId }) => ({ sourceId, patch: undone })),
      ...edited,
      ...remaining.filter(isHeld).map(({ sourceId }) => ({ sourceId, patch: stillReferenced })),
    ];
    const toDelete = remaining.filter((row) => !isHeld(row));
    const failed: WrittenRecord[] = [];
    if (toDelete.length) {
      const results = await sendInAttempt(
        context,
        check,
        'delete',
        sobject,
        toDelete.map(({ targetId }) => ({ Id: targetId })),
      );
      toDelete.forEach((row, i) => {
        const result = results[i];
        const alreadyGone = result?.errors.some(({ code }) => code === 'ENTITY_IS_DELETED' || code === 'INVALID_CROSS_REFERENCE_KEY');
        const isUndone = result?.success || alreadyGone;
        if (!isUndone) {
          failed.push(row);
        }
        changes.push({
          sourceId: row.sourceId,
          patch: isUndone ? undone : { state: 'undoFailed', error: result ? firstError(result) : undefined },
        });
      });
    }
    const undoneIds = new Set(changes.filter(({ patch }) => patch.state === 'undone').map(({ sourceId }) => sourceId));
    // Before they are marked: undone records are not looked at again, while this can be repeated
    await forgetTargets(
      context,
      sobject,
      rows.filter(({ sourceId }) => undoneIds.has(sourceId)),
    );
    await ledger.updateRecords(changes);
    await hold.keep(sobject, failed);
  });
}

/**
 * Compares the records the run updated with their previous values. A field may only be restored while it still holds
 * the value the run left in it: any other value means it was changed since, by whoever, and restoring would lose that.
 */
async function compareUpdated(context: EngineContext, sobject: string, page: WrittenRecord[]) {
  const { staging, targetInfo } = context;
  const getType = getFieldTypeLookup(context, sobject);
  const getLabel = (fieldName: string) =>
    context.targetDescribes[sobject]?.fields.find(({ name }) => name === fieldName)?.label ?? fieldName;
  const output = {
    toRestore: [] as { row: WrittenRecord; payload: SfRecord }[],
    /** Changed since, with what putting the previous values back would send */
    changed: [] as { row: WrittenRecord; payload: SfRecord; patch: RowPatch }[],
    /** Have their previous values already */
    unchanged: [] as WrittenRecord[],
    gone: [] as WrittenRecord[],
  };
  const rows = page.filter(({ beforeImages }) => beforeImages?.length);
  if (!rows.length) {
    return output;
  }
  const chunks = new Map<string, SfRecord[]>();
  const readImage = async (area: 'before' | 'intended' | 'after', image: string): Promise<SfRecord | undefined> => {
    const [chunk, index] = image.split(':').map(Number);
    const key = `${area}:${chunk}`;
    if (!chunks.has(key)) {
      // Only the before image is always there: the others are missing in older runs, or when the read failed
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
    for (const image of row.beforeImages ?? []) {
      const values = await readImage('before', image);
      // In older runs a retry could match a record to another target, whose values must not end up in this one
      if (values?.Id && to15(values.Id) !== to15(row.targetId)) {
        continue;
      }
      // The oldest image of a field holds its value from before the run, the newest what the run left in it
      getImageFields(values)
        .filter((fieldName) => !(fieldName in before))
        .forEach((fieldName) => (before[fieldName] = values?.[fieldName]));
      Object.assign(after, await readImage('intended', image), await readImage('after', image));
    }
    images.set(row.sourceId, { before, after });
  }
  const current = await fetchCurrentValues(
    context,
    sobject,
    rows.map(({ targetId }) => targetId),
    Array.from(new Set(Array.from(images.values()).flatMap(({ before }) => Object.keys(before)))),
  );

  rows.forEach((row) => {
    const { before, after } = images.get(row.sourceId) as { before: SfRecord; after: SfRecord };
    const now = current.get(to15(row.targetId));
    if (!now) {
      output.gone.push(row);
      return;
    }
    const toRestore = Object.keys(before).filter((fieldName) => !valuesEqual(now[fieldName], before[fieldName], getType(fieldName)));
    if (!toRestore.length) {
      output.unchanged.push(row);
      return;
    }
    const payload: SfRecord = { ...Object.fromEntries(toRestore.map((fieldName) => [fieldName, before[fieldName]])), Id: row.targetId };
    const changedFields = toRestore.filter(
      (fieldName) => fieldName in after && !valuesEqual(now[fieldName], after[fieldName], getType(fieldName)),
    );
    // In runs from before the written values were kept, all that is known is who changed the record last
    const changedByOther =
      toRestore.some((fieldName) => !(fieldName in after)) && to15(String(now.LastModifiedById)) !== to15(targetInfo.userId);
    if (!changedFields.length && !changedByOther) {
      output.toRestore.push({ row, payload });
      return;
    }
    const named = changedFields.slice(0, MAX_FIELDS_NAMED).map(getLabel).join(', ');
    const more = changedFields.length > MAX_FIELDS_NAMED ? ` and ${changedFields.length - MAX_FIELDS_NAMED} more` : '';
    output.changed.push({
      row,
      payload,
      patch: changedSince(
        changedFields.length
          ? `Changed after the migration, so it was not restored: ${named}${more}`
          : 'Changed by another user after the migration, so it was not restored',
      ),
    });
  });
  return output;
}

/** Puts back the previous values of the records the run updated, except the ones that were changed since */
async function undoUpdated(context: EngineContext, sobject: string, { overwriteChanges }: UndoOptions, check: EditCheck) {
  const { ledger } = context;
  const undone: RowPatch = { state: 'undone', error: undefined };
  await forEachUndoPage(context, sobject, 'updated', async (page) => {
    const { toRestore, changed, unchanged, gone } = await compareUpdated(context, sobject, page);
    const items = overwriteChanges ? [...toRestore, ...changed] : toRestore;
    const restored = [...unchanged];
    const changes: { sourceId: string; patch: RowPatch }[] = [
      ...unchanged.map(({ sourceId }) => ({ sourceId, patch: undone })),
      ...gone.map(({ sourceId }) => ({
        sourceId,
        patch: {
          state: 'undoFailed' as const,
          error: { code: TARGET_NOT_FOUND_CODE, message: 'The record no longer exists in the target org' },
        },
      })),
      ...(overwriteChanges ? [] : changed.map(({ row, patch }) => ({ sourceId: row.sourceId, patch }))),
    ];
    if (items.length) {
      const results = await sendInAttempt(
        context,
        check,
        'update',
        sobject,
        items.map(({ payload }) => payload),
      );
      items.forEach(({ row }, i) => {
        const result = results[i];
        if (result?.success) {
          restored.push(row);
        }
        changes.push({
          sourceId: row.sourceId,
          patch: result?.success ? undone : { state: 'undoFailed', error: result ? firstError(result) : undefined },
        });
      });
    }
    // Without a record of an earlier migration, the match with an existing record is still right. Before they are
    // marked, like for created records.
    await forgetTargets(
      context,
      sobject,
      restored.filter(({ replacedTargetId }) => replacedTargetId),
    );
    await forgetFirstWrites(context, restored);
    await ledger.updateRecords(changes);
  });
}

/**
 * Takes back what a run wrote: puts back the previous values of the records it updated, then deletes the records it
 * created, children first. In that order nothing that existed before still points at a record when it is deleted. A record that was changed since is left alone and reported, unless `overwriteChanges`.
 */
export async function runUndo(context: EngineContext, options: UndoOptions = {}): Promise<void> {
  const { ledger } = context;
  const { confirmed } = options;
  const order = await getWriteOrder(context);

  // Looked at right before the first change, also after it was shown: records can be edited while the user reads it
  const { plan, edited, parentsOfOthers } = await inspectWritten(context);
  if (confirmed && isBeyondConfirmed(plan, confirmed, options)) {
    throw new Error(CONFIRM_AGAIN_MESSAGE);
  }
  const check = await createEditCheck(context);
  if (!options.overwriteChanges) {
    await ledger.updateRecords(edited);
  }
  await ledger.patchRun({ phase: 'undoing' });
  // Not over yet: automation that runs after a delete may still touch the parents of what was deleted
  check.attempts = [...check.attempts, { startedAt: Date.now(), endedAt: Infinity }];
  const reversed = [...order].reverse();
  for (const sobject of reversed) {
    await undoUpdated(context, sobject, options, check);
  }
  const hold = createUndoHold(context, order);
  await holdForKept(
    context,
    hold,
    order,
    (row) => isLeftAlone(row) || row.action === 'update' || (!options.overwriteChanges && isEditedSince(row)),
  );
  if (!options.overwriteChanges) {
    for (const [sobject, parentIds] of parentsOfOthers) {
      await hold.holdTargets(sobject, parentIds);
    }
  }
  const othersCheck = await createOthersCheck(context, order, getCreatedIds(plan));
  for (const sobject of reversed) {
    await prepareDeletes(context, sobject, options, check, hold);
  }
  for (const sobject of reversed) {
    await undoCreated(context, sobject, options, check, hold, othersCheck);
  }
  // The run stays in `undoing` while something is not taken back, or may not be, so undo can be run again
  const open = await ledger.countRecords({ states: ['undoFailed', 'unknown'] });
  await ledger.patchRun({ phase: open ? 'undoing' : 'undone', finishedAt: Date.now() });
}
