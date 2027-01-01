import {
  firstError,
  getFieldTypeLookup,
  getRememberedSourceId,
  reconcileSentBatches,
  repairHistory,
  TARGET_NOT_FOUND_CODE,
} from './batches';
import type { EngineContext } from './context';
import { checkpoint, getDescribe } from './context';
import {
  changedSince,
  createEditCheck,
  type EditCheck,
  findEdited,
  findOtherRuns,
  isLastSavedByRun,
  type WrittenRecord,
} from './edit-check';
import { getBeforeDelete, needsChangeBeforeDelete } from './handlers';
import { fetchCurrentValues } from './match';
import { getPossibleMatches, mayHaveSecondRecord } from './own-decisions';
import type { RowPatch } from './prepare';
import { addMs, getElapsedMs, now, parseServerDate, syncClock, toServerMs } from './server-clock';
import { to15 } from './soql';
import {
  createResultHider,
  hasLostInsert,
  isOutcomeLost,
  isRestorableSkip,
  mayHaveBeenUpdated,
  STATES_WITHOUT_WRITE,
} from './stored-fields';
import { forEachPageByChunk, valuesEqual } from './transform';
import type { CollectionResult, IdMapRemoval, LedgerRecord, LoggedWrite, RecordState, RestoredState, ServerMs, SfRecord } from './types';
import { createUndoHold, type UndoHold } from './undo-hold';
import { readImages, type RowImages } from './undo-images';
import { createOthersCheck, getOtherKey, type OtherRecord, type OthersCheck } from './undo-others';
import { restoreWithoutLookups } from './undo-restore';
import { canSeeEveryRecord } from './visibility';
import { getHistoryKey } from './write-log';

const MAX_BODY_BYTES = 6_000_000;
const MAX_FIELDS_NAMED = 5;
const STILL_REFERENCED_CODE = 'STILL_REFERENCED';
/** What Salesforce answers for a record the user has no access to. A record that was purged can get the same answer. */
const NO_ACCESS_CODES = new Set(['INVALID_CROSS_REFERENCE_KEY', 'INSUFFICIENT_ACCESS_OR_READONLY', 'INSUFFICIENT_ACCESS', 'NOT_FOUND']);
const NOT_VISIBLE_CODE = 'NOT_VISIBLE';
const notVisible: RowPatch = {
  state: 'undoFailed',
  error: {
    code: NOT_VISIBLE_CODE,
    message: 'The connected user cannot see this record. It may still be in the target org, so it does not count as undone.',
  },
};
const MAX_OTHER_EXAMPLES = 10;
const MAX_SKIPPED_EXAMPLES = 10;
const CONFIRM_AGAIN_MESSAGE = 'The records to undo changed since you confirmed. Check the numbers and confirm again.';

export interface UndoOptions {
  /**
   * Also take back records that were changed after the migration wrote them, by somebody or by a later migration, and delete the ones that records the
   * migration did not create depend on. Off unless the user asks for it.
   */
  overwriteChanges?: boolean;
  /**
   * What the user agreed to. Undo stops before it changes anything when it would delete or restore a record that was
   * not part of it, take back an edit that was not there yet, or delete a record of somebody else that was not shown,
   * or when an object can no longer be checked for those.
   */
  confirmed?: Pick<UndoPlan, 'records'> & Partial<Pick<UndoPlan, 'others' | 'mayHideOthers'>>;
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

export interface SkippedOutcome extends Pick<LedgerRecord, 'sourceId' | 'sobject' | 'name' | 'candidateTargetIds'> {
  isSecondRecord: boolean;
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
  /** The part of `editedSince` and `restoresEditedSince` that later migrations on this device wrote, which can be undone first */
  writtenLater: { count: number; migrations: string[] };
  /** Other inserted records that stay because a record that is kept points at them. Part of `deletes`. */
  heldBack: number;
  /** The same when records changed since are undone too: all that is kept then is what the user left as it is */
  heldBackWithOverwrite: number;
  /** Target records (15 characters) of lost inserts the user confirmed. Part of `deletes`. */
  confirmedInserts: Set<string>;
  /** Records that need no change any more. Undo only marks them as undone. */
  alreadyUndone: number;
  /** Inserted records that were not found, while the user may not see all records. Undo asks Salesforce about each. */
  notFound: number;
  /**
   * Updated records that cannot be seen any more, or not all fields that were written. Not restored, and the inserted
   * records they may point at are always kept.
   */
  hiddenUpdates: number;
  /** Records other migrations wrote since that cannot be seen. All inserted records they could point at are always kept. */
  hiddenLater: { count: number; migrations: string[] };
  /** Records of others that the user cannot see may depend on what is deleted. Nobody can tell which. */
  mayHideOthers: boolean;
  /** Later migrations that need some of the held back records: undoing those points a lookup back at them */
  neededByLater: string[];
  /** Records of lost requests that nobody has decided about. They may exist and are left alone. */
  unknown: number;
  /** Other records that may exist because a response was lost, which undo leaves alone (`isOutcomeLost`) */
  skippedOutcomes: {
    count: number;
    /** How many of them were matched to an existing record, which may have been changed */
    updates: number;
    /** How many may exist next to a record that is known, and can no longer be matched (`mayHaveSecondRecord`) */
    secondRecords: number;
    examples: SkippedOutcome[];
  };
  /** Kept, with the records they depend on (part of `heldBack`), unless the user asks to undo changes too */
  others: UndoOthers;
  /** About how many API requests to the target undo will take */
  apiRequests: number;
  /** How many the target org has left today, when it says so */
  apiRequestsLeft?: number;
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
  { records, others, mayHideOthers }: Pick<UndoPlan, 'records' | 'others' | 'mayHideOthers'>,
  { records: confirmed, others: confirmedOthers, mayHideOthers: confirmedHidden }: NonNullable<UndoOptions['confirmed']>,
  { overwriteChanges }: Pick<UndoOptions, 'overwriteChanges'>,
): boolean {
  if (mayHideOthers && confirmedHidden === false) {
    return true;
  }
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

const stillReferenced: RowPatch = {
  state: 'undoFailed',
  error: { code: STILL_REFERENCED_CODE, message: 'Not deleted, because a record that stays in the org still points at it' },
};

const neededForUndo = (name: string): RowPatch => ({
  state: 'undoFailed',
  error: {
    code: STILL_REFERENCED_CODE,
    message: `Not deleted, because undoing the migration "${name}" makes a record point at it again. Undo that one first.`,
  },
});

/** For good, unlike a record that a later migration wrote: that one is free again once the later one is undone */
const isEditedSince = ({ state, error }: LedgerRecord) => state === 'undoFailed' && error?.code === 'CHANGED_SINCE';

/** Objects in the order they were written, whatever has become of the plan since */
async function getWriteOrder({ ledger, plan }: EngineContext): Promise<string[]> {
  const { writeOrder = plan.order } = await ledger.getRun();
  return Array.from(new Set([...writeOrder, ...plan.order, ...Object.keys(await ledger.summarize())]));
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
  const stateGroups: RecordState[][] = [['undoFailed'], [state], ...(state === 'updated' ? [['skipped'] as RecordState[]] : [])];
  for (const states of stateGroups) {
    await forEachPageByChunk(
      context,
      { sobject, states },
      async (page) => {
        checkpoint(context);
        const rows = page.filter(
          (row): row is WrittenRecord =>
            !!row.targetId && (row.state === 'skipped' ? isRestorableSkip(row) : row.state === state || row.action === action),
        );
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

/**
 * Keeps how far this attempt got, so a later one can tell its changes from edits made in between. While the time in the
 * org is not known there is nothing to keep, and what this attempt changed stays with a reason for the user to look at.
 */
async function recordAttempt(context: EngineContext, { attempts, since }: EditCheck, stillRunningMs = 0) {
  const startedAtServerMs = since && toServerMs(context, since);
  if (since && startedAtServerMs !== undefined) {
    const endedAtServerMs = addMs(now(context).serverMs ?? addMs(startedAtServerMs, getElapsedMs(since)), stillRunningMs);
    await context.ledger.patchRun({ undoWindows: [...attempts, { startedAtServerMs, endedAtServerMs }] });
  }
}

/** Stored before the request as well: when its response is lost, what it changed must not look like somebody's edit */
async function sendInAttempt(context: EngineContext, check: EditCheck, op: 'update' | 'delete', sobject: string, records: SfRecord[]) {
  await syncClock(context);
  await recordAttempt(context, check, context.timing.lostRequestMs);
  const results = await sendInParts(context, op, sobject, records);
  await recordAttempt(context, check);
  return results;
}

/**
 * Takes the undone records out of the history. A source record goes back to what the other migrations made of it, as far
 * as that still exists. A target record that stays is still the match when nothing else is known, but no longer one this
 * migration wrote.
 */
async function forgetTargets(
  context: EngineContext,
  sobject: string,
  rows: WrittenRecord[],
  { stays, restored }: { stays: boolean; restored?: Map<string, RestoredState> },
) {
  const { idMap, sourceOrgId, targetInfo, ledger } = context;
  if (!idMap || !sourceOrgId || !rows.length) {
    return;
  }
  const { id: runId } = await ledger.getRun();
  const sourceIds = rows.map((row) => getRememberedSourceId(context, row));
  const history = await idMap.getHistory(
    sourceOrgId,
    targetInfo.orgId,
    sourceIds.filter((sourceId) => sourceId),
  );
  const known = new Map<string, typeof history>();
  history
    .filter(({ kind }) => kind !== 'skipped')
    .forEach((write) => known.set(getHistoryKey(write.sourceId), [...(known.get(getHistoryKey(write.sourceId)) ?? []), write]));
  /** What each of them became in the other migrations, the latest first */
  const previous = rows.map((row, i) => {
    const writes = known.get(getHistoryKey(sourceIds[i])) ?? [];
    const isSameTarget = ({ targetId }: { targetId: string }) => to15(targetId) === to15(row.targetId);
    const own = writes.find((write) => write.runId === runId && isSameTarget(write));
    // This one can have left a record of a lost request behind, which is not what the source record goes back to
    const others = writes.filter(({ runId: otherRunId }) => otherRunId !== runId).sort((writeA, writeB) => writeB.order - writeA.order);
    const sameTargetAt = others.findIndex(isSameTarget);
    const later = stays && sameTargetAt >= 0 ? others.slice(0, sameTargetAt) : others.filter((write) => !isSameTarget(write));
    // Runs from before writes were logged only know what they replaced
    const replaced = !own && !others.length && row.replacedTargetId ? [row.replacedTargetId] : [];
    return Array.from(new Set([...later.map(({ targetId }) => targetId), ...replaced]));
  });
  const candidates = previous.flat();
  const existing = candidates.length ? await fetchCurrentValues(context, sobject, candidates, []) : new Map<string, SfRecord>();
  // One the user cannot see may still exist, and is only forgotten when it certainly does not
  const mayBeHidden = candidates.some((targetId) => !existing.has(to15(targetId))) && !(await canSeeEveryRecord(context, sobject));
  await idMap.remove(
    sourceOrgId,
    targetInfo.orgId,
    rows.map(({ targetId, replacedIsWritten, replacedIsLinked, isFirstWrite }, i): IdMapRemoval => ({
      sourceId: sourceIds[i],
      targetId,
      stays,
      isFirstWrite,
      previousTargetId: previous[i].find((previousId) => mayBeHidden || existing.has(to15(previousId))),
      previousIsWritten: replacedIsWritten,
      previousIsLinked: replacedIsLinked,
      restored: restored?.get(to15(targetId)),
    })),
    runId,
  );
}

/** Created records that stay by default: a later migration wrote them, or somebody edited them */
async function findKept(context: EngineContext, sobject: string, rows: WrittenRecord[], current: Map<string, SfRecord>, check: EditCheck) {
  const { writtenLater } = await findOtherRuns(context, rows);
  const later = rows.flatMap(({ sourceId, targetId }) => {
    const found = current.has(to15(targetId)) ? writtenLater.get(to15(targetId)) : undefined;
    return found ? [{ sourceId, ...found }] : [];
  });
  const laterIds = new Set(later.map(({ sourceId }) => sourceId));
  const edited = await findEdited(
    context,
    sobject,
    rows.filter(({ sourceId }) => !laterIds.has(sourceId)),
    current,
    check,
  );
  return { later, kept: [...later.map(({ sourceId, patch }) => ({ sourceId, patch })), ...edited] };
}

/** Settles everything that is still open, so the ledger says what this run wrote before any of it is taken back */
async function settleOutcomes(context: EngineContext) {
  const { ledger } = context;
  await reconcileSentBatches(context);
  await ledger.iterateRecords({ states: STATES_WITHOUT_WRITE }, async (rows) => {
    await ledger.updateRecords(
      rows
        // Undo finds those as they are, so looking at what it would do does not hide that they were skipped
        .filter((row) => mayHaveBeenUpdated(row) && !isRestorableSkip(row))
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
  onInspected?: (rows: { existing: WrittenRecord[]; edited: WrittenRecord[]; missing: WrittenRecord[] }) => Promise<void>,
) {
  const edited: { sourceId: string; patch: RowPatch }[] = [];
  let existing = 0;
  let gone = 0;
  /** Records found to be edited by an earlier attempt, which stay that way */
  let editedBefore = 0;
  /** The ones that can be undone first */
  const later: { name: string }[] = [];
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
      const { kept: newlyEdited, later: writtenLater } = await findKept(context, sobject, unmarked, current, check);
      edited.push(...newlyEdited);
      // Records that were already kept can have been written by another migration since
      const { writtenLater: writtenSince } = await findOtherRuns(context, found.filter(isEditedSince));
      later.push(...[...writtenLater, ...writtenSince.values()].filter(({ isLeft }) => !isLeft));
      const editedIds = new Set(newlyEdited.map(({ sourceId }) => sourceId));
      await onInspected?.({
        existing: found,
        edited: found.filter((row) => isEditedSince(row) || editedIds.has(row.sourceId)),
        missing: rows.filter(({ targetId }) => !current.has(to15(targetId))),
      });
    },
    'undoCheck',
  );
  return { edited, existing, gone, later, editedCount: edited.length + editedBefore };
}

/**
 * Records that stay whatever this undo does: the user left them as they are, has not decided about them, or said that a
 * lost insert became a record that nothing shows it created. That one is never deleted, only the lookups filled in
 * later are taken back.
 */
function isLeftAlone(row: LedgerRecord) {
  const { state, decision, decisionIsOutcome, isConfirmedInsert } = row;
  return (
    (state === 'skipped' && !isRestorableSkip(row)) ||
    state === 'unknown' ||
    (STATES_WITHOUT_WRITE.includes(state) && hasLostInsert(row)) ||
    (!!decisionIsOutcome && !isConfirmedInsert && decision?.kind === 'link')
  );
}

async function findSkippedOutcomes(context: EngineContext): Promise<UndoPlan['skippedOutcomes']> {
  let count = 0;
  let updates = 0;
  let secondRecords = 0;
  const { phase } = await context.ledger.getRun();
  const isSecondRecord = (row: LedgerRecord) => mayHaveSecondRecord(row, phase === 'undoing' || phase === 'undone');
  const found: LedgerRecord[] = [];
  await context.ledger.iterateRecords(
    {},
    async (page) => {
      const rows = page.filter((row) => isOutcomeLost(row) && (hasLostInsert(row) || !isRestorableSkip(row)));
      count += rows.length;
      updates += rows.filter((row) => !hasLostInsert(row)).length;
      secondRecords += rows.filter(isSecondRecord).length;
      found.push(...rows.slice(0, MAX_SKIPPED_EXAMPLES - found.length));
    },
    context.recipe.options.batchSize,
  );
  const shown = found.length ? await (await createResultHider(context))(found) : [];
  return {
    count,
    updates,
    secondRecords,
    examples: shown.map((row) => ({
      sourceId: row.sourceId,
      sobject: row.sobject,
      name: row.name,
      candidateTargetIds: getPossibleMatches(row),
      isSecondRecord: isSecondRecord(row),
    })),
  };
}

/** Holds back what the matching records point at. Has to come before the first delete. */
async function holdForKept(context: EngineContext, hold: UndoHold, order: string[], isKept: (row: LedgerRecord) => boolean) {
  for (const sobject of order) {
    await context.ledger.iterateRecords(
      { sobject, states: [...STATES_WITHOUT_WRITE, 'unknown', 'undoFailed', 'created', 'updated', 'undone'] },
      async (page) => {
        checkpoint(context);
        await hold.keep(sobject, page.filter(isKept));
        await hold.keepLost(
          sobject,
          page.filter((row) => !isKept(row)),
        );
      },
      context.recipe.options.batchSize,
    );
  }
}

export async function planUndo(context: EngineContext): Promise<UndoPlan> {
  const { plan } = await inspectWritten(context);
  // Afterwards, because looking takes requests too. Not knowing it is no reason to refuse an undo.
  const limits = await context.target.limits().catch(() => null);
  return { ...plan, apiRequestsLeft: limits?.dailyApiRequests?.remaining };
}

interface InspectedRun {
  plan: UndoPlan;
  /** Created records found to be changed since */
  edited: { sourceId: string; patch: RowPatch }[];
  /** Object -> created records that a record of somebody else depends on */
  parentsOfOthers: Map<string, Set<string>>;
  /** Objects with created records that are not found, and may be hidden */
  hiddenCreated: Set<string>;
  /** Objects with records that other migrations wrote since and that are not found, and may be hidden */
  hiddenLater: Set<string>;
  /** Target Id (15 characters) -> the migration that moved a lookup away from it, and points it back when it is undone */
  neededByLater: Map<string, string>;
}

/** What the other migrations on this device wrote since this one began */
async function getWritesSince({ idMap, ledger, targetInfo }: EngineContext): Promise<LoggedWrite[]> {
  if (!idMap) {
    return [];
  }
  const { id: runId } = await ledger.getRun();
  const sentAt = [...(await ledger.listBatches('settled')), ...(await ledger.listBatches('sent'))].map(
    ({ sentAtServerMs }) => sentAtServerMs,
  );
  // Nothing can point at an inserted record before the first request
  const since = sentAt.reduce(
    (earliest, serverMs) => (earliest === undefined || serverMs === undefined ? undefined : serverMs < earliest ? serverMs : earliest),
    sentAt[0],
  );
  return idMap.getWritesOfOthers(targetInfo.orgId, runId, since);
}

/**
 * Looks for records that other migrations on this device wrote since this one began, and that cannot be seen. What they
 * point at is only known to those migrations.
 */
async function findHiddenLater(context: EngineContext, hold: UndoHold, plan: UndoPlan, laterWrites: LoggedWrite[]): Promise<Set<string>> {
  const hidden = new Set<string>();
  const byObject = new Map<string, LoggedWrite[]>();
  laterWrites.forEach((write) => {
    byObject.set(write.sobject, [...(byObject.get(write.sobject) ?? []), write]);
  });
  const names = new Set<string>();
  for (const [sobject, writes] of byObject) {
    checkpoint(context);
    if (!(await hold.canReference(sobject)) || (await canSeeEveryRecord(context, sobject))) {
      continue;
    }
    const targetIds = Array.from(new Set(writes.map(({ targetId }) => targetId)));
    const current = await fetchCurrentValues(context, sobject, targetIds, []);
    const missing = writes.filter(({ targetId }) => !current.has(to15(targetId)));
    if (missing.length) {
      hidden.add(sobject);
      plan.hiddenLater.count += new Set(missing.map(({ targetId }) => to15(targetId))).size;
      missing.forEach(({ runName }) => runName && names.add(runName));
    }
  }
  plan.hiddenLater.migrations = Array.from(names);
  return hidden;
}

/** Whether records the user cannot see may depend on records of these objects */
async function mayHideChildren(context: EngineContext, check: OthersCheck, sobjects: string[]): Promise<boolean> {
  for (const sobject of sobjects) {
    for (const childObject of await check.getChildObjects(sobject)) {
      checkpoint(context);
      if (!(await canSeeEveryRecord(context, childObject))) {
        return true;
      }
    }
  }
  return false;
}

/** The plan, and what it found on the way, for an undo that goes on from here */
async function inspectWritten(context: EngineContext): Promise<InspectedRun> {
  const { ledger } = context;
  await settleOutcomes(context);
  await repairHistory(context);
  const check = await createEditCheck(context);
  const order = await getWriteOrder(context);
  const hold = createUndoHold(context, order);
  /** For what stays even when changes are undone too: left alone by the user, or not to be seen */
  const fixedHold = createUndoHold(context, order);
  const plan: UndoPlan = {
    deletes: 0,
    restores: 0,
    editedSince: 0,
    restoresEditedSince: 0,
    writtenLater: { count: 0, migrations: [] },
    heldBack: 0,
    heldBackWithOverwrite: 0,
    confirmedInserts: new Set(),
    alreadyUndone: 0,
    notFound: 0,
    hiddenUpdates: 0,
    hiddenLater: { count: 0, migrations: [] },
    neededByLater: [],
    mayHideOthers: false,
    unknown: await ledger.countRecords({ states: ['unknown'] }),
    skippedOutcomes: await findSkippedOutcomes(context),
    others: { deleted: 0, unlinked: 0, examples: [], keys: new Set(), unchecked: [] },
    apiRequests: 0,
    records: new Map(),
  };
  const { records } = plan;
  const updatedCounts = new Map<string, number>();
  const createdIds = new Map<string, string[]>();
  /** Lookups undo puts back before it deletes anything: child record -> fields */
  const restoredFields = new Map<string, Set<string>>();
  const edited: { sourceId: string; patch: RowPatch }[] = [];
  await holdForKept(context, fixedHold, order, (row) => isLeftAlone(row) || (row.state === 'undone' && row.action === 'update'));
  const laterWrites = await getWritesSince(context);
  const hiddenLater = await findHiddenLater(context, fixedHold, plan, laterWrites);
  await fixedHold.keepAllReferenced(hiddenLater);
  // One that is no longer on this device, or left its change as it is, does not point anything back
  const neededByLater = new Map(
    laterWrites
      .filter(({ runId, isLeft }) => runId && !isLeft)
      .flatMap(({ replacedIds = [], runName = '' }) => replacedIds.map((targetId) => [targetId, runName] as const)),
  );
  await hold.holdIds(neededByLater.keys());
  const hiddenCreated = new Set<string>();
  const editedTargetIds = new Set<string>();
  const addWrittenLater = (later: { name: string }[]) => {
    plan.writtenLater.count += later.length;
    plan.writtenLater.migrations = Array.from(new Set([...plan.writtenLater.migrations, ...later.map(({ name }) => name)]));
  };
  for (const sobject of order) {
    const {
      existing,
      gone,
      later,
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
      if (inspected.missing.length && !(await canSeeEveryRecord(context, sobject))) {
        hiddenCreated.add(sobject);
        await fixedHold.keep(sobject, inspected.missing);
      }
    });
    edited.push(...newlyEdited);
    addWrittenLater(later);
    plan.deletes += existing;
    if (gone) {
      plan[(await canSeeEveryRecord(context, sobject)) ? 'alreadyUndone' : 'notFound'] += gone;
    }
    plan.editedSince += editedCount;
    await forEachUndoPage(
      context,
      sobject,
      'updated',
      async (rows) => {
        const { toRestore, changed, unchanged, gone, unreadable } = await compareUpdated(context, sobject, rows, check);
        updatedCounts.set(sobject, (updatedCounts.get(sobject) ?? 0) + rows.length);
        plan.restores += toRestore.length + changed.length;
        plan.restoresEditedSince += changed.length;
        addWrittenLater(changed.flatMap(({ laterName }) => (laterName === undefined ? [] : [{ name: laterName }])));
        plan.alreadyUndone += unchanged.length;
        // One that was changed since is not put back by default, but then it is kept and holds what it points at
        [...toRestore, ...changed].forEach(({ row, payload }) => restoredFields.set(to15(row.targetId), new Set(Object.keys(payload))));
        toRestore.forEach(({ row }) => records.set(to15(row.targetId), 'restore'));
        changed.forEach(({ row }) => records.set(to15(row.targetId), 'restoreEdited'));
        await hold.keep(
          sobject,
          changed.map(({ row }) => row),
        );
        const hidden = [...unreadable.map(({ row }) => row), ...(gone.length && !(await canSeeEveryRecord(context, sobject)) ? gone : [])];
        plan.hiddenUpdates += hidden.length;
        await fixedHold.keep(sobject, hidden);
      },
      'undoCheck',
    );
  }
  const othersCheck = await createOthersCheck(context, order, getCreatedIds(plan));
  const parentsOfOthers = await findOthers(context, othersCheck, plan.others, {
    // What the user left as it is stays anyway, with everything it points at
    createdIds: new Map(
      Array.from(createdIds, ([sobject, ids]) => [sobject, ids.filter((targetId) => !fixedHold.heldIds.has(to15(targetId)))]),
    ),
    isPutBack: ({ id, field }) => !!restoredFields.get(to15(id))?.has(field),
  });
  plan.apiRequests = await estimateRequests(context, othersCheck, { createdIds, updatedCounts });
  for (const [sobject, parentIds] of parentsOfOthers) {
    await hold.holdTargets(sobject, parentIds);
  }
  // One that cannot be seen itself is not part of the deletes either
  const heldIds = Array.from(new Set([...hold.heldIds, ...fixedHold.heldIds])).filter((targetId) => records.has(targetId));
  plan.heldBack = heldIds.filter((targetId) => !editedTargetIds.has(targetId)).length;
  plan.heldBackWithOverwrite = heldIds.filter((targetId) => fixedHold.heldIds.has(targetId)).length;
  heldIds.forEach((targetId) => {
    if (fixedHold.heldIds.has(targetId)) {
      records.set(targetId, 'deleteKept');
    } else if (records.get(targetId) === 'delete') {
      records.set(targetId, 'deleteHeld');
    }
  });
  plan.neededByLater = Array.from(new Set(heldIds.flatMap((targetId) => neededByLater.get(targetId) ?? [])));
  const parents = Array.from(createdIds).filter(([, ids]) => ids.some((targetId) => records.get(to15(targetId)) !== 'deleteKept'));
  plan.mayHideOthers = await mayHideChildren(
    context,
    othersCheck,
    parents.map(([sobject]) => sobject),
  );
  return { plan, edited, parentsOfOthers, hiddenCreated, hiddenLater, neededByLater };
}

/**
 * Undo looks at everything once more before it starts. Then it reads and writes the updated records, and reads, checks
 * and deletes the created ones, a page at a time.
 */
async function estimateRequests(
  context: EngineContext,
  othersCheck: OthersCheck,
  { createdIds, updatedCounts }: { createdIds: Map<string, string[]>; updatedCounts: Map<string, number> },
): Promise<number> {
  const { batchSize } = context.recipe.options;
  const createdCounts = new Map(Array.from(createdIds, ([sobject, ids]) => [sobject, ids.length]));
  let requests = othersCheck.getRequestCount() + (await othersCheck.estimateBeforeDelete(createdCounts, batchSize));
  createdCounts.forEach((count, sobject) => {
    requests += Math.ceil(count / batchSize) * (needsChangeBeforeDelete(sobject) ? 5 : 3);
  });
  updatedCounts.forEach((count) => {
    requests += Math.ceil(count / batchSize) * 3;
  });
  return requests;
}

/** Counts in `others` what depends on the created records, and returns those records by object */
async function findOthers(
  context: EngineContext,
  check: OthersCheck,
  others: UndoOthers,
  { createdIds, isPutBack }: { createdIds: Map<string, string[]>; isPutBack: (other: OtherRecord) => boolean },
): Promise<InspectedRun['parentsOfOthers']> {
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
    const edited = overwriteChanges ? [] : (await findKept(context, sobject, rows, current, check)).kept;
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
  { isOnlyHidden = false, neededByLater }: { isOnlyHidden?: boolean; neededByLater: InspectedRun['neededByLater'] },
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
    const undone: RowPatch = { state: 'undone', error: undefined, pendingPatch: [], editedAfterInsert: undefined };
    const isMissing = ({ targetId }: WrittenRecord) => !current.has(to15(targetId));
    // Without access to all records only the delete itself can tell whether one that is not found was deleted
    const seesAll = page.some(isMissing) && (await canSeeEveryRecord(context, sobject));
    const isGone = (row: WrittenRecord) => seesAll && isMissing(row);
    const isHidden = (row: WrittenRecord) => !seesAll && isMissing(row);
    const wasTried = ({ state, error }: LedgerRecord) => state === 'undoFailed' && error?.code === NOT_VISIBLE_CODE;
    // On their own: what they point at can be in the same page, and has to stay when they turn out to be there
    await takeBack(page.filter((row) => isHidden(row) && (isOnlyHidden || !wasTried(row))));
    if (!isOnlyHidden) {
      // Marked before the first delete. A record that was edited stays edited, so only the user can let it go.
      await takeBack(page.filter((row) => !isHidden(row) && (overwriteChanges || !isEditedSince(row) || isGone(row))));
    }

    async function takeBack(rows: WrittenRecord[]) {
      if (!rows.length) {
        return;
      }
      // Checked once more right before the delete: an undo of many records takes long enough for somebody to edit one
      const edited = overwriteChanges ? [] : (await findKept(context, sobject, rows, current, check)).kept;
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
        ...remaining.filter(isHeld).map(({ sourceId, targetId }) => {
          const neededBy = neededByLater.get(to15(targetId));
          return { sourceId, patch: neededBy === undefined ? stillReferenced : neededForUndo(neededBy) };
        }),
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
          const code = result?.errors[0]?.code ?? '';
          if (isMissing(row) && !result?.success && NO_ACCESS_CODES.has(code)) {
            failed.push(row);
            changes.push({ sourceId: row.sourceId, patch: notVisible });
            return;
          }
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
        { stays: false },
      );
      await ledger.updateRecords(changes);
      await hold.keep(sobject, failed);
    }
  });
}

/**
 * Compares the records the run updated with their previous values. A field may only be restored while it still holds
 * the value the run left in it: any other value means it was changed since, by whoever, and restoring would lose that.
 */
async function compareUpdated(context: EngineContext, sobject: string, page: WrittenRecord[], check: EditCheck) {
  const { targetInfo } = context;
  const getType = getFieldTypeLookup(context, sobject);
  const getLabel = (fieldName: string) =>
    context.targetDescribes[sobject]?.fields.find(({ name }) => name === fieldName)?.label ?? fieldName;
  const nameFields = (fieldNames: string[]) => {
    const more = fieldNames.length > MAX_FIELDS_NAMED ? ` and ${fieldNames.length - MAX_FIELDS_NAMED} more` : '';
    return `${fieldNames.slice(0, MAX_FIELDS_NAMED).map(getLabel).join(', ')}${more}`;
  };
  const output = {
    toRestore: [] as { row: WrittenRecord; payload: SfRecord }[],
    /** Changed since, with what putting the previous values back would send. Has a `laterName` when a later migration did that can be undone first. */
    changed: [] as { row: WrittenRecord; payload: SfRecord; patch: RowPatch; laterName?: string }[],
    /** Have their previous values already */
    unchanged: [] as WrittenRecord[],
    gone: [] as WrittenRecord[],
    /** Still there, but a field that was written cannot be read any more, so nobody knows what it holds */
    unreadable: [] as { row: WrittenRecord; patch: RowPatch }[],
    /** Source record -> who saved it last before the run, or since then when that was somebody else */
    savedBefore: new Map<string, SavedBefore>(),
    /** Source record -> when it was saved last, if that was by the run or by an attempt to undo it that was cut off */
    savedAt: new Map<string, ServerMs | undefined>(),
  };
  const rows = page.filter(({ beforeImages }) => beforeImages?.length);
  if (!rows.length) {
    return output;
  }
  const images = await readImages(context, sobject, rows);
  const current = await fetchCurrentValues(
    context,
    sobject,
    rows.map(({ targetId }) => targetId),
    Array.from(new Set(Array.from(images.values()).flatMap(({ before }) => Object.keys(before)))),
  );

  const { writtenLater, restored } = await findOtherRuns(context, rows);
  rows.forEach((row) => {
    const { before, after, first, conflict } = images.get(row.sourceId) as RowImages;
    const now = current.get(to15(row.targetId));
    if (!now) {
      output.gone.push(row);
      return;
    }
    const unreadable = Object.keys(before).filter(
      (fieldName) => !(fieldName in now) && fieldName in after && !valuesEqual(after[fieldName], before[fieldName], getType(fieldName)),
    );
    if (unreadable.length) {
      const message = `The connected user cannot read all fields the migration changed, so it was not restored: ${nameFields(unreadable)}`;
      output.unreadable.push({ row, patch: { state: 'undoFailed', error: { code: NOT_VISIBLE_CODE, message } } });
      return;
    }
    const toRestore = Object.keys(before).filter((fieldName) => !valuesEqual(now[fieldName], before[fieldName], getType(fieldName)));
    const later = writtenLater.get(to15(row.targetId));
    if (later) {
      // Whatever the values say: the same value can be the later migration's, and its undo needs the ones that are there
      output.changed.push({
        row,
        payload: { ...Object.fromEntries(toRestore.map((fieldName) => [fieldName, before[fieldName]])), Id: row.targetId },
        patch: later.patch,
        ...(later.isLeft ? {} : { laterName: later.name }),
      });
      return;
    }
    if (conflict !== undefined && toRestore.length) {
      const payload = { ...Object.fromEntries(toRestore.map((fieldName) => [fieldName, before[fieldName]])), Id: row.targetId };
      output.changed.push({ row, payload, patch: changedSince(conflict) });
      return;
    }
    if (first?.LastModifiedDate && first.LastModifiedById && isLastSavedByRun(context, check, now, restored.get(to15(row.targetId)))) {
      output.savedBefore.set(row.sourceId, { lastModifiedDate: first.LastModifiedDate, lastModifiedById: first.LastModifiedById });
    } else if (row.savedBefore && !toRestore.length && isLastSavedByRun(context, { writes: check.attempts }, now)) {
      // An earlier attempt did put the record back, although its response was lost. One that never arrived says nothing:
      // whoever saved the record since would be taken for this undo.
      output.savedBefore.set(row.sourceId, row.savedBefore);
    } else if (toRestore.length && now.LastModifiedDate && now.LastModifiedById) {
      // Somebody else's edit, which the undo of an earlier migration would no longer see
      output.savedBefore.set(row.sourceId, { lastModifiedDate: now.LastModifiedDate, lastModifiedById: now.LastModifiedById });
    }
    if (output.savedBefore.has(row.sourceId) || isLastSavedByRun(context, { writes: check.attempts }, now)) {
      output.savedAt.set(row.sourceId, parseServerDate(now.LastModifiedDate));
    }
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
    output.changed.push({
      row,
      payload,
      patch: changedSince(
        changedFields.length
          ? `Changed after the migration, so it was not restored: ${nameFields(changedFields)}`
          : 'Changed by another user after the migration, so it was not restored',
      ),
    });
  });
  return output;
}

type SavedBefore = NonNullable<LedgerRecord['savedBefore']>;

/**
 * What the undo of an earlier migration has to know about records that are back to how they were before this one: their
 * modified date is from now, which does not mean that somebody edited them.
 */
function getRestoredStates(
  rows: WrittenRecord[],
  savedBefore: Map<string, SavedBefore>,
  getWindow: (row: WrittenRecord) => (ServerMs | undefined)[],
) {
  const output = new Map<string, RestoredState>();
  rows.forEach((row) => {
    const saved = savedBefore.get(row.sourceId);
    const [fromServerMs, toServerMs] = getWindow(row);
    if (saved && fromServerMs !== undefined && toServerMs !== undefined) {
      output.set(to15(row.targetId), { fromServerMs, toServerMs, ...saved });
    }
  });
  return output;
}

/** Puts back the previous values of the records the run updated, except the ones that were changed since */
async function undoUpdated(context: EngineContext, sobject: string, { overwriteChanges }: UndoOptions, check: EditCheck) {
  const { ledger } = context;
  const undone: RowPatch = { state: 'undone', error: undefined };
  await forEachUndoPage(context, sobject, 'updated', async (page) => {
    const { toRestore, changed, unchanged, gone, unreadable, savedBefore, savedAt } = await compareUpdated(context, sobject, page, check);
    const isHidden = gone.length > 0 && !(await canSeeEveryRecord(context, sobject));
    const hasValues = ({ payload }: { payload: SfRecord }) => Object.keys(payload).length > 1;
    const agreed = overwriteChanges ? [...toRestore, ...changed] : toRestore;
    const items = agreed.filter(hasValues);
    const asBefore = [...unchanged, ...agreed.filter((item) => !hasValues(item)).map(({ row }) => row)];
    const restored = [...asBefore];
    const changes: { sourceId: string; patch: RowPatch }[] = [
      ...asBefore.map(({ sourceId }) => ({ sourceId, patch: undone })),
      ...gone.map(({ sourceId }) => ({
        sourceId,
        patch: isHidden
          ? notVisible
          : {
              state: 'undoFailed' as const,
              error: { code: TARGET_NOT_FOUND_CODE, message: 'The record no longer exists in the target org' },
            },
      })),
      ...unreadable.map(({ row, patch }) => ({ sourceId: row.sourceId, patch })),
      ...(overwriteChanges ? [] : changed.map(({ row, patch }) => ({ sourceId: row.sourceId, patch }))),
    ];
    const startedAt = now(context);
    if (items.length) {
      // Before the request: when its response is lost, the next attempt only sees that this one saved the record
      await ledger.updateRecords(items.map(({ row: { sourceId } }) => ({ sourceId, patch: { savedBefore: savedBefore.get(sourceId) } })));
      const results = await sendInAttempt(
        context,
        check,
        'update',
        sobject,
        items.map(({ payload }) => payload),
      );
      const lookupErrors = await restoreWithoutLookups(context, sobject, items, results, (records) =>
        sendInAttempt(context, check, 'update', sobject, records),
      );
      items.forEach(({ row }, i) => {
        const lookupError = lookupErrors.get(row.sourceId);
        if (lookupError) {
          changes.push({ sourceId: row.sourceId, patch: { state: 'undoFailed', error: lookupError } });
          return;
        }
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
    const window = [toServerMs(context, startedAt), now(context).serverMs];
    const sentIds = new Set(items.map(({ row }) => row.sourceId));
    // Before they are marked, like for created records. What a lost insert became was made by the run and stays, so that
    // is still its record.
    await forgetTargets(
      context,
      sobject,
      restored.filter(({ decisionIsOutcome, decision }) => !(decisionIsOutcome && decision?.kind === 'link')),
      {
        stays: true,
        restored: getRestoredStates(restored, savedBefore, ({ sourceId }) =>
          sentIds.has(sourceId) ? window : [savedAt.get(sourceId), savedAt.get(sourceId)],
        ),
      },
    );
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
  await syncClock(context, { isStart: true });
  const { plan, edited, parentsOfOthers, hiddenCreated, hiddenLater, neededByLater } = await inspectWritten(context);
  if (confirmed && isBeyondConfirmed(plan, confirmed, options)) {
    throw new Error(CONFIRM_AGAIN_MESSAGE);
  }
  const check = await createEditCheck(context);
  if (!options.overwriteChanges) {
    await ledger.updateRecords(edited);
  }
  const editedIds = new Set(edited.map(({ sourceId }) => sourceId));
  await ledger.patchRun({ phase: 'undoing' });
  // Not over yet: automation that runs after a delete may still touch the parents of what was deleted
  await syncClock(context);
  check.since = now(context);
  const reversed = [...order].reverse();
  for (const sobject of reversed) {
    await undoUpdated(context, sobject, options, check);
  }
  const hold = createUndoHold(context, order);
  await holdForKept(
    context,
    hold,
    order,
    (row) =>
      isLeftAlone(row) || row.action === 'update' || (!options.overwriteChanges && (isEditedSince(row) || editedIds.has(row.sourceId))),
  );
  if (!options.overwriteChanges) {
    for (const [sobject, parentIds] of parentsOfOthers) {
      await hold.holdTargets(sobject, parentIds);
    }
    await hold.holdIds(neededByLater.keys());
  }
  await hold.keepAllReferenced(hiddenLater);
  const othersCheck = await createOthersCheck(context, order, getCreatedIds(plan));
  // First of all, because what a hidden record points at is only free once Salesforce says that the record is gone
  for (const sobject of reversed.filter((name) => hiddenCreated.has(name))) {
    await undoCreated(context, sobject, options, check, hold, othersCheck, { isOnlyHidden: true, neededByLater });
  }
  for (const sobject of reversed) {
    await prepareDeletes(context, sobject, options, check, hold);
  }
  for (const sobject of reversed) {
    await undoCreated(context, sobject, options, check, hold, othersCheck, { neededByLater });
  }
  // The run stays in `undoing` while something is not taken back, or may not be, so undo can be run again
  const open = await ledger.countRecords({ states: ['undoFailed', 'unknown'] });
  await ledger.patchRun({
    phase: open ? 'undoing' : 'undone',
    finishedAt: Date.now(),
  });
}
