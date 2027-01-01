import type { EngineContext } from './context';
import { findOtherRuns } from './edit-check';
import type { LedgerRecord } from './types';

const WRITTEN_LATER_CODE = 'WRITTEN_LATER';

/**
 * Kept records say which later migration to undo first. That is stored when the undo stops, and the other migration
 * can be undone since, so it is worked out again for the records that are shown. Nothing is stored.
 */
export async function refreshWrittenLater(
  context: Pick<EngineContext, 'idMap' | 'ledger' | 'targetInfo'>,
  rows: LedgerRecord[],
): Promise<LedgerRecord[]> {
  const kept = rows.flatMap(({ error, targetId }) => (error?.code === WRITTEN_LATER_CODE && targetId ? [{ targetId }] : []));
  if (!kept.length || !context.idMap) {
    return rows;
  }
  const { writtenLater } = await findOtherRuns(context, kept);
  return rows.map((row) => {
    if (row.error?.code !== WRITTEN_LATER_CODE || !row.targetId) {
      return row;
    }
    const later = writtenLater.get(row.targetId.slice(0, 15));
    const error = later?.patch.error ?? {
      code: WRITTEN_LATER_CODE,
      message: 'No later migration holds this record back any more. Continue the undo to take it back.',
    };
    return { ...row, error };
  });
}
