import { getFieldTypeLookup, getImageFields } from './batches';
import type { EngineContext } from './context';
import { EDIT_GRACE_MS, getWriteWindow, type TimeWindow } from './edit-check';
import { addMs, CLOCK_TOLERANCE_MS, parseServerDate } from './server-clock';
import { to15 } from './soql';
import { valuesEqual } from './transform';
import type { LedgerRecord, ServerMs, SfRecord } from './types';
import { isRestoredState, isWriteOfOther } from './write-log';

/** Salesforce cuts modified dates off to the second */
const DATE_PRECISION_MS = 1000;

export interface RowImages {
  /** The values from before the run, or the ones somebody else gave the fields between two of its requests */
  before: SfRecord;
  /** What the run left in those fields */
  after: SfRecord;
  /** The image that has who saved the record last before the run, or between two of its requests */
  first?: SfRecord;
  /** Why nobody knows which values to put back: `before` is from before the run, and others wrote the same fields since */
  conflict?: string;
}

/** Whether the record itself says that the first request of the run was not the last to save it */
const isSavedSince = (
  { userId }: EngineContext['targetInfo'],
  savedById: unknown,
  savedAt: ServerMs | undefined,
  window: TimeWindow | undefined,
): boolean =>
  (!!savedById && to15(String(savedById)) !== to15(userId)) ||
  (!!window && savedAt !== undefined && savedAt > window.endedAtServerMs + CLOCK_TOLERANCE_MS);

/**
 * Who saved a record between two requests of the run: another migration that can still be undone, or somebody, which is
 * another user, the undo of a migration, or anybody after the first request was over. A change while it ran can be from
 * automation, which is part of the run.
 */
async function findSavedBetween(
  { idMap, ledger, targetInfo }: EngineContext,
  { LastModifiedById, LastModifiedDate }: SfRecord,
  targetId: string,
  window: TimeWindow | undefined,
): Promise<{ conflict?: string } | null> {
  const { id: ownId } = await ledger.getRun();
  const writes = (await idMap?.getWrites(targetInfo.orgId, [targetId])) ?? [];
  const other = writes.find(({ isLeft, ...write }) => !!write.runId && !isLeft && isWriteOfOther(write, ownId, window?.startedAtServerMs));
  if (other) {
    return {
      conflict: `The migration "${other.runName ?? ''}" wrote the record between two updates of this one, so neither can be undone first. Undo this one with the option to undo later changes, or leave it as is.`,
    };
  }
  const savedAt = parseServerDate(LastModifiedDate);
  // A migration that was undone took its own change back. What is logged is when the answer was there, which is some time
  // after the record was saved.
  const isByUndone =
    savedAt !== undefined &&
    to15(String(LastModifiedById)) === to15(targetInfo.userId) &&
    writes.some(({ undoneWrites = [] }) =>
      undoneWrites.some(
        ({ fromServerMs, toServerMs }) =>
          savedAt >= addMs(fromServerMs, -EDIT_GRACE_MS) && savedAt <= addMs(toServerMs, CLOCK_TOLERANCE_MS),
      ),
    );
  // Seconds apart, the write and the undo of the same migration both match: only a save that is not before the undo is its
  const isPutBack = writes.some(
    ({ restored }) =>
      !!restored &&
      isRestoredState(restored, LastModifiedDate) &&
      (!isByUndone || (savedAt !== undefined && savedAt >= addMs(restored.fromServerMs, -DATE_PRECISION_MS))),
  );
  if (isPutBack) {
    return {};
  }
  if (isByUndone || !isSavedSince(targetInfo, LastModifiedById, savedAt, window)) {
    return null;
  }
  const isWrittenBefore = writes.some(({ undoneWrites = [] }) =>
    undoneWrites.some(({ toServerMs }) => !window || toServerMs >= addMs(window.startedAtServerMs, -CLOCK_TOLERANCE_MS)),
  );
  // Whoever saved it last need not have changed the field that the other migration wrote
  return isWrittenBefore
    ? {
        conflict:
          'Another migration, which was undone, and somebody else changed the record between two updates of this one, so it is not known which values to put back. Undo this one with the option to undo later changes to get the values from before it, or leave it as is.',
      }
    : {};
}

/** What the updates of the run changed in these records, by source Id */
export async function readImages(context: EngineContext, sobject: string, rows: LedgerRecord[]): Promise<Map<string, RowImages>> {
  const { staging, ledger } = context;
  const getType = getFieldTypeLookup(context, sobject);
  const chunks = new Map<string, SfRecord[]>();
  let windows: Map<number, TimeWindow> | undefined;
  /** When the request ran that this image was taken for */
  const getWindow = async (image: string) => {
    windows ??= new Map(
      (await ledger.listBatches('settled')).flatMap((batch) =>
        batch.sobject === sobject && batch.beforeChunk !== undefined
          ? getWriteWindow(context, batch).map((window) => [batch.beforeChunk as number, window] as const)
          : [],
      ),
    );
    return windows.get(Number(image.split(':')[0]));
  };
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
  const images = new Map<string, RowImages>();
  for (const row of rows) {
    const before: SfRecord = {};
    const after: SfRecord = {};
    let first: SfRecord | undefined;
    let previousImage: string | undefined;
    let conflict: string | undefined;
    for (const image of row.beforeImages ?? []) {
      const values = await readImage('before', image);
      // In older runs a retry could match a record to another target, whose values must not end up in this one
      if (!values || (values.Id && to15(values.Id) !== to15(row.targetId ?? ''))) {
        continue;
      }
      first ??= values;
      const isOther = (fieldName: string, known: SfRecord) => !valuesEqual(values[fieldName], known[fieldName], getType(fieldName));
      const fields = getImageFields(values);
      const isNew = (fieldName: string) => !(fieldName in before);
      // Neither what was there before the run nor what the run wrote
      const changed = fields.filter((fieldName) => !isNew(fieldName) && isOther(fieldName, before) && isOther(fieldName, after));
      const window = previousImage ? await getWindow(previousImage) : undefined;
      const mayBeSavedBetween =
        !!previousImage &&
        (changed.length > 0 || isSavedSince(context.targetInfo, values.LastModifiedById, parseServerDate(values.LastModifiedDate), window));
      const saved = mayBeSavedBetween ? await findSavedBetween(context, values, row.targetId ?? '', window) : null;
      conflict ??= changed.length ? saved?.conflict : undefined;
      const isChangedByOther = !!saved && saved.conflict === undefined;
      if (isChangedByOther) {
        first = values;
      }
      // The oldest image of a field holds its value from before the run, the newest what the run left in it
      [...fields.filter(isNew), ...(isChangedByOther ? changed : [])].forEach((fieldName) => (before[fieldName] = values[fieldName]));
      Object.assign(after, await readImage('intended', image), await readImage('after', image));
      previousImage = image;
    }
    images.set(row.sourceId, { before, after, first, ...(conflict === undefined ? {} : { conflict }) });
  }
  return images;
}
