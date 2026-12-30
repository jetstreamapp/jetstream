import { addMs, CLOCK_TOLERANCE_MS, parseServerDate } from './server-clock';
import { looksLikeId, to15 } from './soql';
import type { IdMapEntry, IdMapPut, IdMapRemoval, IdMapRun, LoggedWrite, RestoredState, ServerMs } from './types';

/**
 * What every migration did with each target record, next to the Id map that only knows what a source record became last.
 * Who a record belongs to, whether a migration wrote it and what the user chose for it all follow from here, so undoing
 * one migration or moving a source record on never loses what the other ones did. Each store keeps the rows its own way
 * and leaves the decisions to these functions.
 *
 * There is one row per source record, target record and migration. Migrations that are no longer on this device share
 * one, so the log does not grow with every migration there ever was.
 */
export interface StoredWrite extends LoggedWrite {
  key: string;
  /** The two orgs */
  pair: string;
  sourceKey: string;
  targetKey: string;
}

/** The entries and rows to store and to delete */
export interface HistoryChanges {
  /** In the order of what was asked for: the new entry, null to delete it, undefined to leave it as it is */
  entries: (IdMapEntry | null | undefined)[];
  put: StoredWrite[];
  deletedKeys: string[];
}

interface HistoryState {
  pair: string;
  /** What is remembered for each of the source records, in the order of what is asked for */
  entries: (IdMapEntry | undefined)[];
  /** Every row of these source records and of these target records */
  log: StoredWrite[];
}

/** Ids come with 15 or 18 characters. Rows added to a package by hand have any text as their Id. */
export const getHistoryKey = (id: string) => (looksLikeId(id) ? to15(id) : id);

export const isWrite = ({ kind }: Pick<LoggedWrite, 'kind'>) => kind === 'inserted' || kind === 'updated';

export const getLastWrittenAt = ({ writtenAtServerMs, lastWrittenAtServerMs }: LoggedWrite) => lastWrittenAtServerMs ?? writtenAtServerMs;

/** Whether another run than this one wrote the record since then, as far as that is known */
export function isWriteOfOther(row: LoggedWrite, runId: string, since: ServerMs | undefined) {
  const writtenAt = getLastWrittenAt(row);
  return (
    row.runId !== runId &&
    isWrite(row) &&
    (since === undefined || writtenAt === undefined || writtenAt >= addMs(since, -CLOCK_TOLERANCE_MS))
  );
}

/** What the rows of one source record and one target record come down to */
function toEntry(rows: StoredWrite[], targetId: string): IdMapEntry {
  const latest = rows.reduce((last, row) => (row.order > last.order ? row : last));
  const isUnknown = rows.some(({ kind }) => kind === 'unknown');
  return {
    targetId,
    isWritten: rows.some(isWrite) || (isUnknown ? undefined : false),
    ...(latest.kind === 'linked' ? { isLinked: true } : {}),
    ...(rows.some(({ isChosen }) => isChosen) ? { isChosen: true } : {}),
  };
}

/** Rows by source record and by target record: a batch can have 10,000 of them */
function createEditor({ pair, log }: HistoryState) {
  const rows = new Map<string, StoredWrite>();
  const bySource = new Map<string, Set<string>>();
  const byTarget = new Map<string, Set<string>>();
  const changedKeys = new Set<string>();
  const add = (row: StoredWrite) => {
    rows.set(row.key, row);
    if (row.pair === pair) {
      bySource.set(row.sourceKey, (bySource.get(row.sourceKey) ?? new Set()).add(row.key));
    }
    byTarget.set(row.targetKey, (byTarget.get(row.targetKey) ?? new Set()).add(row.key));
  };
  const read = (keys: Set<string> | undefined) => Array.from(keys ?? []).flatMap((key) => rows.get(key) ?? []);
  const ofSource = (sourceId: string) => read(bySource.get(getHistoryKey(sourceId)));
  const ofTarget = (targetId: string) => read(byTarget.get(to15(targetId)));
  const replace = (row: StoredWrite) => {
    add(row);
    changedKeys.add(row.key);
  };
  log.forEach(add);
  return {
    ofSource,
    ofTarget,
    replace,
    find: (sourceId: string, targetId: string) => ofSource(sourceId).filter(({ targetKey }) => targetKey === to15(targetId)),
    /** Later than anything that is known of either record */
    getNextOrder: (sourceId: string, targetId: string) =>
      Math.max(0, ...ofTarget(targetId).map(({ order }) => order), ...(sourceId ? ofSource(sourceId).map(({ order }) => order) : [])) + 1,
    set(write: LoggedWrite) {
      const [sourceKey, targetKey] = [getHistoryKey(write.sourceId), to15(write.targetId)];
      replace({ ...write, key: [pair, sourceKey, targetKey, write.runId].join('|'), pair, sourceKey, targetKey });
    },
    delete({ key }: StoredWrite) {
      rows.delete(key);
      changedKeys.add(key);
    },
    getChanges: () => ({
      put: Array.from(changedKeys).flatMap((key) => rows.get(key) ?? []),
      deletedKeys: Array.from(changedKeys).filter((key) => !rows.has(key)),
    }),
  };
}

type Editor = ReturnType<typeof createEditor>;

/** Entries from before there was a log say nothing about who wrote the record, only whether somebody did */
function adoptEntry(editor: Editor, sourceId: string, sobject: string, entry: IdMapEntry) {
  if (!editor.find(sourceId, entry.targetId).length) {
    const writtenKind = entry.isWritten === undefined ? 'unknown' : entry.isWritten ? 'updated' : 'matched';
    editor.set({
      sourceId,
      sobject,
      targetId: entry.targetId,
      runId: '',
      kind: entry.isLinked && !entry.isWritten ? 'linked' : writtenKind,
      order: 0,
      ...(entry.isChosen ? { isChosen: true } : {}),
    });
  }
}

/** Joins the rows of migrations whose data was deleted: nobody can undo those any more */
function joinDeletedRuns(editor: Editor, sourceId: string, targetId: string, isRunStored: (runId: string) => boolean) {
  const rows = editor.find(sourceId, targetId).filter(({ runId }) => !isRunStored(runId));
  if (rows.length < 2 && rows.every(({ runId }) => !runId)) {
    return;
  }
  const latest = rows.reduce((last, row) => (row.order > last.order ? row : last));
  const written = rows.find(isWrite);
  const { writtenAtServerMs } = latest;
  rows.forEach(editor.delete);
  editor.set({
    sourceId: latest.sourceId,
    targetId: latest.targetId,
    sobject: latest.sobject,
    order: latest.order,
    runId: '',
    kind: written?.kind ?? latest.kind,
    ...(writtenAtServerMs === undefined ? {} : { writtenAtServerMs }),
    ...(rows.some(({ isChosen }) => isChosen) ? { isChosen: true } : {}),
    ...(rows.some(({ wasChosen }) => wasChosen) ? { wasChosen: true } : {}),
  });
}

/** Puts back what this run's answer took the place of, as far as nothing else happened to it since */
function planSkipTakenBack(editor: Editor, own: StoredWrite, entry: IdMapEntry | undefined): IdMapEntry | undefined {
  const { sourceId, replaced: { skip, chosen } = {} } = own;
  editor.delete(own);
  if (skip) {
    editor.set(skip);
  }
  if (!chosen || !entry || to15(entry.targetId) !== to15(chosen.targetId)) {
    return undefined;
  }
  editor
    .find(sourceId, chosen.targetId)
    .filter(({ runId }) => chosen.runIds.includes(runId))
    .forEach((row) => editor.replace({ ...row, isChosen: true }));
  return { ...entry, isChosen: true };
}

/** The user skipped a record, which takes the place of what was answered for it before. Resolves to its new entry. */
function planSkip(
  editor: Editor,
  { sourceId, sobject, question, isTakenBack }: IdMapPut,
  entry: IdMapEntry | undefined,
  run: IdMapRun,
): IdMapEntry | undefined {
  const skips = editor.ofSource(sourceId).filter(({ kind }) => kind === 'skipped');
  const own = skips.find(({ runId }) => runId === run.id);
  if (isTakenBack) {
    return own && planSkipTakenBack(editor, own, entry);
  }
  skips.forEach(editor.delete);
  if (!question) {
    return undefined;
  }
  const isUnchosen = !!entry?.isChosen && question.includes(to15(entry.targetId));
  const chosenRows = isUnchosen ? editor.find(sourceId, entry.targetId).filter(({ isChosen }) => isChosen) : [];
  // Answering twice does not make the first answer one from before this run
  const earlier = own ? own.replaced?.skip : skips.at(0);
  const { replaced: _replaced, ...skip } = earlier ?? {};
  const chosen = isUnchosen ? { targetId: entry.targetId, runIds: chosenRows.map(({ runId }) => runId) } : own?.replaced?.chosen;
  editor.set({
    sourceId,
    targetId: '',
    sobject,
    runId: run.id,
    runName: run.name,
    kind: 'skipped',
    order: 0,
    question,
    ...(earlier || chosen ? { replaced: { ...(earlier ? { skip: skip as LoggedWrite } : {}), ...(chosen ? { chosen } : {}) } } : {}),
  });
  if (!isUnchosen) {
    return undefined;
  }
  // Not the record the user wants for it any more
  chosenRows.forEach(({ isChosen: _isChosen, ...row }) => editor.replace(row));
  const { isChosen: _isChosen, ...remaining } = entry;
  return remaining;
}

/** Where a write goes that is only logged now: before everything that was written after it */
function getLateOrder(editor: Editor, { sourceId, targetId }: IdMapPut, isLater: (row: StoredWrite) => boolean) {
  const others = [...editor.ofTarget(targetId), ...(sourceId ? editor.ofSource(sourceId) : [])];
  const nextOrder = Math.min(...others.filter(isLater).map(({ order }) => order));
  if (nextOrder === Infinity) {
    return editor.getNextOrder(sourceId, targetId);
  }
  return (Math.max(0, ...others.map(({ order }) => order).filter((order) => order < nextOrder)) + nextOrder) / 2;
}

/** What changes when a migration wrote, linked or matched these records. Without a run only the entries change. */
export function planHistoryPut(
  rows: IdMapPut[],
  state: HistoryState,
  run: IdMapRun | undefined,
  isRunStored: (runId: string) => boolean,
): HistoryChanges {
  const editor = createEditor(state);
  const entries = rows.map((given, i) => {
    const { sourceId, sobject, targetId, isWritten, isLinked, isChosen, kind: givenKind, isLate, writtenAtServerMs, replacedIds } = given;
    if (givenKind === 'skipped') {
      return run && planSkip(editor, given, state.entries[i], run);
    }
    if (!run) {
      return { targetId, isWritten: !!isWritten, ...(isLinked ? { isLinked } : {}), ...(isChosen ? { isChosen } : {}) };
    }
    const entry = state.entries[i];
    const kind = givenKind ?? (isWritten ? 'updated' : isLinked ? 'linked' : 'matched');
    const isSame = !!entry && to15(entry.targetId) === to15(targetId);
    const saysNothingNew = kind === 'matched' ? !isChosen || (entry?.isChosen && !entry.isLinked) : kind === 'linked' && entry?.isLinked;
    if (isSame && saysNothingNew) {
      return undefined;
    }
    /** When a write is logged late, which of the others came after it. Without its time, all of which the time is known. */
    const isLater = (row: StoredWrite) =>
      row.runId !== run.id && row.writtenAtServerMs !== undefined && row.writtenAtServerMs > (writtenAtServerMs ?? 0);
    const isReplaced = !!given.replacedTargetId && !!entry && to15(entry.targetId) === to15(given.replacedTargetId);
    const entryRows = entry ? editor.find(sourceId, entry.targetId) : [];
    // It became another record since, or may have
    const keepsEntry = !!isLate && !!entry && !isSame && !isReplaced && (!entryRows.length || entryRows.some(isLater));
    if (entry) {
      adoptEntry(editor, sourceId, sobject, entry);
    }
    if (sourceId) {
      editor
        .ofSource(sourceId)
        .filter((row) => row.kind === 'skipped' && !isLate)
        .forEach(editor.delete);
    }
    joinDeletedRuns(editor, sourceId, targetId, (runId) => runId === run.id || isRunStored(runId));
    const own = editor.find(sourceId, targetId).find(({ runId }) => runId === run.id);
    // Storing the same outcome again after a crash does not make it a later one
    const isKnownWrite = !!own && (isWrite(own) || !isWrite({ kind }));
    const writtenAt = isKnownWrite ? own.writtenAtServerMs : isLate ? writtenAtServerMs : run.serverMs;
    editor.set({
      sourceId,
      targetId,
      sobject,
      runId: run.id,
      runName: run.name,
      kind: own && isWrite(own) && (own.kind === 'inserted' || !isWrite({ kind })) ? own.kind : kind,
      order: isKnownWrite ? own.order : isLate ? getLateOrder(editor, given, isLater) : editor.getNextOrder(sourceId, targetId),
      ...(writtenAt === undefined ? {} : { writtenAtServerMs: writtenAt }),
      ...(isKnownWrite && !isLate && run.serverMs !== undefined ? { lastWrittenAtServerMs: run.serverMs } : {}),
      ...(own?.restored ? { restored: own.restored } : {}),
      ...(own?.undoneWrites ? { undoneWrites: own.undoneWrites } : {}),
      ...(isChosen || own?.isChosen ? { isChosen: true } : {}),
      ...(own?.wasChosen ? { wasChosen: true } : {}),
      ...(replacedIds?.length ? { replacedIds } : own?.replacedIds ? { replacedIds: own.replacedIds } : {}),
    });
    return sourceId && !keepsEntry ? toEntry(editor.find(sourceId, targetId), targetId) : undefined;
  });
  return { entries, ...editor.getChanges() };
}

/** Whether a record that was saved then was saved by the undo that is described here, and by nobody since */
export function isRestoredState({ fromServerMs, toServerMs }: RestoredState, lastModifiedDate: unknown): boolean {
  const savedAt = parseServerDate(lastModifiedDate);
  return savedAt !== undefined && savedAt >= addMs(fromServerMs, -CLOCK_TOLERANCE_MS) && savedAt <= addMs(toServerMs, CLOCK_TOLERANCE_MS);
}

/** What changes when a migration was undone for these records */
export function planHistoryRemoval(removals: IdMapRemoval[], state: HistoryState, runId: string | undefined): HistoryChanges {
  const editor = createEditor(state);
  const entries = removals.map((removal, i): IdMapEntry | null | undefined => {
    const { sourceId, targetId, previousTargetId, previousIsWritten, previousIsLinked, stays, isFirstWrite, restored } = removal;
    const rows = editor.find(sourceId, targetId);
    const own = rows.find((row) => row.runId === runId);
    if (removal.isLeft) {
      if (own) {
        editor.replace({ ...own, isLeft: true });
      }
      return undefined;
    }
    // Migrations from before there was a log have no row of their own
    const outdated = stays ? [own ?? (isFirstWrite ? rows.find((row) => !row.runId) : undefined)] : rows;
    outdated.forEach((row) => row && editor.delete(row));
    const entry = state.entries[i];
    // Undo takes the answer back too. What later migrations wrote because of it counts until those are undone.
    const isChoice = rows.length ? outdated.some((row) => row?.isChosen || row?.wasChosen) : !!entry?.isChosen;
    if (stays && isChoice) {
      editor.find(sourceId, targetId).forEach((row) => editor.replace({ ...row, wasChosen: true }));
    } else if (stays && own && rows.length === 1) {
      // Still what the source record was matched to, which counts when nothing better is left
      const { targetId: matchedId, sobject } = own;
      editor.set({ sourceId, targetId: matchedId, sobject, runId: '', kind: 'matched', order: 0 });
    }
    const fromServerMs = own && isWrite(own) ? own.writtenAtServerMs : undefined;
    if (own && stays && fromServerMs !== undefined) {
      const undone = { fromServerMs, toServerMs: getLastWrittenAt(own) ?? fromServerMs };
      editor.ofTarget(targetId).forEach((row) => editor.replace({ ...row, undoneWrites: [...(row.undoneWrites ?? []), undone] }));
    }
    if (restored) {
      editor.ofTarget(targetId).forEach((row) => {
        const { restored: earlier } = row;
        const isChained = !!earlier && isRestoredState(earlier, restored.lastModifiedDate);
        editor.replace({
          ...row,
          restored: isChained
            ? { ...restored, lastModifiedDate: earlier.lastModifiedDate, lastModifiedById: earlier.lastModifiedById }
            : restored,
        });
      });
    }
    if (!entry || to15(entry.targetId) !== to15(targetId)) {
      return undefined;
    }
    if (previousTargetId) {
      const previousRows = editor.find(sourceId, previousTargetId);
      return previousRows.length
        ? toEntry(previousRows, previousTargetId)
        : { targetId: previousTargetId, isWritten: !!previousIsWritten, ...(previousIsLinked ? { isLinked: true } : {}) };
    }
    if (!stays) {
      return null;
    }
    const remaining = editor.find(sourceId, targetId);
    if (remaining.length) {
      return toEntry(remaining, targetId);
    }
    if (isChoice) {
      return null;
    }
    return own || isFirstWrite ? { targetId: entry.targetId, isWritten: false } : undefined;
  });
  return { entries, ...editor.getChanges() };
}

/** Source records a migration wrote these target records for, although they became another record since */
export function getFormerOwners(log: StoredWrite[], current: (IdMapEntry & { sourceId: string })[]): (IdMapEntry & { sourceId: string })[] {
  const getKey = (sourceKey: string, targetId: string) => `${sourceKey}|${to15(targetId)}`;
  const known = new Set(current.map(({ sourceId, targetId }) => getKey(getHistoryKey(sourceId), targetId)));
  const former = new Map<string, StoredWrite[]>();
  log
    .filter((row) => row.sourceId && (isWrite(row) || row.kind === 'unknown') && !known.has(getKey(row.sourceKey, row.targetId)))
    .forEach((row) => {
      const key = getKey(row.sourceKey, row.targetId);
      former.set(key, [...(former.get(key) ?? []), row]);
    });
  return Array.from(former.values(), (rows) => ({
    sourceId: rows[0].sourceId,
    targetId: rows[0].targetId,
    isWritten: toEntry(rows, '').isWritten,
  }));
}
