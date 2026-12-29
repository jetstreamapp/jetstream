import type { EngineContext } from './context';
import { checkpoint, pickTargetFields } from './context';
import { fetchCurrentValues } from './match';
import type { RowPatch } from './prepare';
import { addMs, CLOCK_TOLERANCE_MS, type Moment, now, parseServerDate, syncClock, toServerIso, toServerMs } from './server-clock';
import { to15 } from './soql';
import { readStagedRecords, valuesEqual } from './transform';
import type { LedgerBatch, LedgerRecord, LedgerRun, RecordError, ServerMs, SfRecord } from './types';

/** Automation that runs after the save still counts as part of the run */
const EDIT_GRACE_MS = 5 * 60 * 1000;

export type WrittenRecord = LedgerRecord & { targetId: string };

export const changedSince = (message: string): RowPatch => ({ state: 'undoFailed', error: { code: 'CHANGED_SINCE', message } });

type TimeWindow = NonNullable<LedgerRun['undoWindows']>[number];

export interface EditCheck {
  /** When the run was writing. A run that was continued later has a gap in between. */
  writes: TimeWindow[];
  /** Undo changes records too: deleting a child changes the modified date of its parent */
  attempts: TimeWindow[];
  /** When this load or this undo started. It is not over yet. */
  since?: Moment;
}

/**
 * When a batch was changing records, as far as that is certain. Without it, what the batch changed besides its own
 * records looks like an edit, and undo keeps that.
 */
function getWriteWindow({ timing }: EngineContext, batch: LedgerBatch): TimeWindow[] {
  const { api, sentAtServerMs, settledAtServerMs, completedAtServerMs } = batch;
  if (sentAtServerMs === undefined) {
    // The end of a Bulk API batch comes from Salesforce. Any other end was worked out from when the batch was sent.
    return completedAtServerMs === undefined || api !== 'bulk'
      ? []
      : [{ startedAtServerMs: addMs(completedAtServerMs, -EDIT_GRACE_MS), endedAtServerMs: addMs(completedAtServerMs, EDIT_GRACE_MS) }];
  }
  // A request can be looked into days later, but it was over long before that
  const longest = addMs(sentAtServerMs, api === 'bulk' ? timing.bulkTimeoutMs : timing.lostRequestMs);
  // An end from before the request, or after its result was read, is not the end of it
  const isEndKnown =
    completedAtServerMs !== undefined &&
    completedAtServerMs >= sentAtServerMs - CLOCK_TOLERANCE_MS &&
    (settledAtServerMs === undefined || completedAtServerMs <= settledAtServerMs + CLOCK_TOLERANCE_MS);
  const end = isEndKnown ? completedAtServerMs : Math.min(settledAtServerMs ?? longest, longest);
  const endedAtServerMs = addMs(sentAtServerMs, Math.max(0, end - sentAtServerMs) + EDIT_GRACE_MS);
  return [{ startedAtServerMs: sentAtServerMs, endedAtServerMs }];
}

export async function createEditCheck(context: EngineContext): Promise<EditCheck> {
  const { undoWindows = [] } = await context.ledger.getRun();
  const writes: TimeWindow[] = [];
  (await context.ledger.listBatches('settled'))
    .flatMap((batch) => getWriteWindow(context, batch))
    .sort((windowA, windowB) => windowA.startedAtServerMs - windowB.startedAtServerMs)
    .forEach((window) => {
      const last = writes.at(-1);
      if (last && window.startedAtServerMs <= last.endedAtServerMs) {
        last.endedAtServerMs = addMs(last.endedAtServerMs, Math.max(0, window.endedAtServerMs - last.endedAtServerMs));
      } else {
        writes.push({ ...window });
      }
    });
  return { writes, attempts: undoWindows };
}

/** Whether a record was last saved by the run. Undefined dates, and times that are not known, are no reason to think so. */
function isSavedByRun(
  context: EngineContext,
  { writes, attempts, since }: EditCheck,
  { CreatedDate, LastModifiedDate }: SfRecord,
): boolean {
  const changedAt = parseServerDate(LastModifiedDate);
  if (changedAt === undefined) {
    return false;
  }
  // Both dates are from Salesforce, so this needs no clock at all
  const createdAt = parseServerDate(CreatedDate);
  if (createdAt !== undefined && changedAt >= createdAt && changedAt <= createdAt + EDIT_GRACE_MS + CLOCK_TOLERANCE_MS) {
    return true;
  }
  const startedAt = since && toServerMs(context, since);
  return (
    (startedAt !== undefined && changedAt >= startedAt - CLOCK_TOLERANCE_MS) ||
    [...writes, ...attempts].some(
      ({ startedAtServerMs, endedAtServerMs }) =>
        changedAt >= startedAtServerMs - CLOCK_TOLERANCE_MS && changedAt <= endedAtServerMs + CLOCK_TOLERANCE_MS,
    )
  );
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
  check: EditCheck,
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
    const isLater = !isSavedByRun(context, check, now);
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
  await syncClock(context);
  const since = now(context);
  return { ...(await createEditCheck(context)), since };
}

/** More records than this are not read by date, 2,000 per request. Then the created ones are read by Id, 200 per request. */
const MAX_CHANGED_RECORDS = 100_000;

/** The records saved since then by target Id (15 characters), or null when that is not known */
async function readChangedSince(
  context: EngineContext,
  sobject: string,
  since: ServerMs | undefined,
): Promise<Map<string, SfRecord> | null> {
  if (since === undefined) {
    return null;
  }
  const { target, logger, signal } = context;
  const fields = pickTargetFields(context, sobject, ['CreatedDate', 'LastModifiedDate', 'LastModifiedById']);
  const changed = new Map<string, SfRecord>();
  try {
    await target.queryPages(
      `SELECT Id, ${fields.join(', ')} FROM ${sobject} WHERE LastModifiedDate >= ${toServerIso(since)} LIMIT ${MAX_CHANGED_RECORDS}`,
      async (records) => records.forEach((record) => changed.set(to15(record.Id), record)),
      { signal },
    );
  } catch (ex) {
    checkpoint(context);
    logger.info('Changed records could not be read by date', { sobject, message: ex instanceof Error ? ex.message : String(ex) });
    return null;
  }
  return changed.size < MAX_CHANGED_RECORDS ? changed : null;
}

/**
 * Keeps with each created record that somebody edited it since the load last ran. Has to come before a load that is
 * continued writes anything. Updated records do not need it: undo compares their values, not their dates.
 */
export async function keepEditsBeforeLoad(context: EngineContext): Promise<void> {
  const { ledger, recipe } = context;
  const counts = await ledger.summarize();
  const sobjects = Object.keys(counts).filter(
    (sobject) => counts[sobject].created && pickTargetFields(context, sobject, ['LastModifiedDate']).length,
  );
  if (!sobjects.length) {
    return;
  }
  const check = await createEditCheck(context);
  const batches = await ledger.listBatches('settled');
  for (const sobject of sobjects) {
    // From the first request for the object, because an edit can also have been made while the load was still running
    const sentAt = batches.filter((batch) => batch.sobject === sobject).map(({ sentAtServerMs }) => sentAtServerMs);
    const isKnown = sentAt.length > 0 && sentAt.every((serverMs) => serverMs !== undefined);
    const first = isKnown ? sentAt.reduce((earliest, serverMs) => ((serverMs ?? 0) < (earliest ?? 0) ? serverMs : earliest)) : undefined;
    const changed = await readChangedSince(context, sobject, first && addMs(first, -CLOCK_TOLERANCE_MS));
    if (changed && !changed.size) {
      continue;
    }
    await ledger.iterateRecords(
      { sobject, states: ['created'] },
      async (page) => {
        checkpoint(context);
        const rows = page.filter(
          (row): row is WrittenRecord => !!row.targetId && !row.editedAfterInsert && (!changed || changed.has(to15(row.targetId))),
        );
        if (!rows.length) {
          return;
        }
        const targetIds = rows.map(({ targetId }) => targetId);
        const edited = await findEdited(
          context,
          sobject,
          rows,
          changed ?? (await fetchCurrentValues(context, sobject, targetIds, [])),
          check,
        );
        await ledger.updateRecords(edited.map(({ sourceId, patch }) => ({ sourceId, patch: { editedAfterInsert: patch.error } })));
      },
      recipe.options.batchSize,
    );
  }
}
