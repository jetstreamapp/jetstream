import type { EngineContext } from './context';
import type { RowPatch } from './prepare';
import { to15 } from './soql';
import { readStagedRecords, valuesEqual } from './transform';
import type { LedgerRecord, RecordError, SfRecord } from './types';

/** Automation that runs after the save still counts as part of the run */
const EDIT_GRACE_MS = 5 * 60 * 1000;
/** How far the measured difference between the clocks can be off */
const CLOCK_TOLERANCE_MS = 10 * 1000;

export type WrittenRecord = LedgerRecord & { targetId: string };

export const changedSince = (message: string): RowPatch => ({ state: 'undoFailed', error: { code: 'CHANGED_SINCE', message } });

/** On the server's clock */
interface TimeWindow {
  startedAt: number;
  endedAt: number;
}

export interface EditCheck {
  /** When the run was writing. A run that was continued later has a gap in between. */
  writes: TimeWindow[];
  /** Undo changes records too: deleting a child changes the modified date of its parent */
  attempts: TimeWindow[];
}

export async function createEditCheck({ ledger, timing }: EngineContext): Promise<EditCheck> {
  const { clockSkewMs: runSkewMs = 0, clockMeasuredWithinMs = 0, startedLoadAt, updatedAt, undoAttempts = [] } = await ledger.getRun();
  const writes: TimeWindow[] = [];
  const batches = (await ledger.listBatches('settled')).sort((batchA, batchB) => batchA.sentAt - batchB.sentAt);
  batches.forEach(({ sentAt, settledAt = sentAt, completedAt: givenEnd, clockSkewMs = runSkewMs, api }) => {
    const completedAt = givenEnd === undefined ? undefined : givenEnd - clockSkewMs;
    const toleranceMs = CLOCK_TOLERANCE_MS + clockMeasuredWithinMs;
    // An end from before the request, or after its result was read, is not the end of it
    const isEndKnown = completedAt !== undefined && completedAt >= sentAt - toleranceMs && completedAt <= settledAt + toleranceMs;
    // A request can be looked into days later, but it was over long before that
    const latest = isEndKnown ? completedAt : sentAt + (api === 'bulk' ? timing.bulkTimeoutMs : timing.lostRequestMs);
    const writtenAt = Math.min(settledAt, latest);
    const startedAt = sentAt + clockSkewMs;
    const endedAt = Math.max(sentAt, writtenAt) + clockSkewMs + EDIT_GRACE_MS;
    const last = writes.at(-1);
    if (last && startedAt <= last.endedAt && startedAt >= last.startedAt) {
      last.endedAt = Math.max(last.endedAt, endedAt);
    } else {
      writes.push({ startedAt, endedAt });
    }
  });
  if (!writes.length) {
    writes.push({ startedAt: 0, endedAt: (startedLoadAt || updatedAt) + runSkewMs + EDIT_GRACE_MS });
  }
  const attempts = undoAttempts.map(({ startedAt, endedAt }) => ({ startedAt: startedAt + runSkewMs, endedAt: endedAt + runSkewMs }));
  return { writes, attempts };
}

/**
 * The records somebody changed after the run created them, going by what the target has now. Changes saved by the
 * running user while the run was writing or an undo was under way are the migration's own, everything else is not.
 */
export async function findEdited(
  context: EngineContext,
  sobject: string,
  rows: WrittenRecord[],
  current: Map<string, SfRecord>,
  { writes, attempts }: EditCheck,
): Promise<{ sourceId: string; patch: RowPatch }[]> {
  const known: { sourceId: string; patch: RowPatch }[] = [];
  const suspects = rows.flatMap((row) => {
    const now = current.get(to15(row.targetId));
    if (!now) {
      return [];
    }
    if (row.editedAfterInsert) {
      known.push({ sourceId: row.sourceId, patch: { state: 'undoFailed', error: row.editedAfterInsert } });
      return [];
    }
    const isOther = !!now.LastModifiedById && to15(String(now.LastModifiedById)) !== to15(context.targetInfo.userId);
    const changedAt = Date.parse(String(now.LastModifiedDate));
    const isLater = ![...writes, ...attempts].some(
      ({ startedAt, endedAt }) => changedAt >= startedAt - CLOCK_TOLERANCE_MS && changedAt <= endedAt + CLOCK_TOLERANCE_MS,
    );
    return isOther || isLater ? [{ row, now, isOther }] : [];
  });
  if (!suspects.length) {
    return known;
  }
  // With audit fields carried over a record is created as last modified by someone else. Any edit since would have
  // replaced that date, so a record that still has the date from the source was not changed.
  const staged = await readStagedRecords(
    context,
    sobject,
    suspects.map(({ row }) => row),
  ).catch(() => new Map<string, SfRecord>());
  const found = suspects
    .filter(({ row, now }) => {
      const sourceDate = staged.get(row.sourceId)?.LastModifiedDate;
      return !sourceDate || !valuesEqual(sourceDate, now.LastModifiedDate, 'datetime');
    })
    .map(({ row, isOther }) => ({
      sourceId: row.sourceId,
      patch: changedSince(`${isOther ? 'Changed by another user' : 'Changed'} after the migration inserted it, so it was not deleted`),
    }));
  return [...known, ...found];
}

/**
 * Has to be called before the run updates records it created: from then on the target names the run as the last one
 * who changed them. What is found is kept with the record. While the run is writing, the running user is the run.
 */
export async function findEditedBeforeUpdate(
  context: EngineContext,
  sobject: string,
  rows: LedgerRecord[],
  current: Map<string, SfRecord>,
  check: EditCheck,
): Promise<Map<string, RecordError>> {
  const created = rows.filter((row): row is WrittenRecord => row.state === 'created' && !!row.targetId);
  const edited = created.length ? await findEdited(context, sobject, created, current, check) : [];
  return new Map(edited.flatMap(({ sourceId, patch }) => (patch.error ? [[sourceId, patch.error]] : [])));
}

/** Never clears what was found before */
export const getEditedPatch = (edited: Map<string, RecordError>, { sourceId }: LedgerRecord): RowPatch =>
  edited.has(sourceId) ? { editedAfterInsert: edited.get(sourceId) } : {};

export async function createRunningEditCheck(context: EngineContext): Promise<EditCheck> {
  const { clockSkewMs = 0 } = await context.ledger.getRun();
  const startedAt = Date.now() + clockSkewMs;
  const check = await createEditCheck(context);
  return { ...check, writes: [...check.writes, { startedAt, endedAt: Infinity }] };
}
