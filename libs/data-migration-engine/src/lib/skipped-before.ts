import { getRememberedSourceId, rememberSkips } from './batches';
import type { EngineContext } from './context';
import type { PreparedRow, SettleItem } from './prepare';
import { getMatchPlanKey } from './recipe';
import { to15 } from './soql';
import type { LedgerRecord, LoggedWrite, ObjectPlan, ObjectSettings } from './types';
import { getHistoryKey } from './write-log';

/** In front of the reason why the record would be asked about */
const SKIPPED_BEFORE = 'You skipped this record in an earlier migration. ';
const DUPLICATE_KEY_CODE = 'DUPLICATE_KEY';

/**
 * What the user is asked about a record: which of these target records it is, under these matching settings. Without any,
 * the kind of question says what it is about.
 */
export function getQuestion(
  { candidateTargetIds = [], error }: Pick<LedgerRecord, 'candidateTargetIds' | 'error'>,
  settings: ObjectSettings,
) {
  return `${candidateTargetIds.map(to15).sort().join() || error?.code} ${getMatchPlanKey(settings)}`;
}

/**
 * Two records had the same name and one of them was skipped, the other one inserted. That one is what is found from then
 * on, which is no reason to ask again.
 */
async function findInsertedInstead(
  { idMap, targetInfo }: EngineContext,
  settings: ObjectSettings,
  asked: { item: SettleItem; skip: LoggedWrite }[],
): Promise<Set<SettleItem>> {
  const getCandidates = ({ patch }: SettleItem) => patch.candidateTargetIds ?? [];
  const duplicateQuestion = getQuestion({ error: { code: DUPLICATE_KEY_CODE, message: '' } }, settings);
  const duplicates = asked.filter(({ item, skip }) => skip.question === duplicateQuestion && getCandidates(item).length);
  if (!idMap || !duplicates.length) {
    return new Set();
  }
  const writes = await idMap.getWrites(targetInfo.orgId, Array.from(new Set(duplicates.flatMap(({ item }) => getCandidates(item)))));
  const inserted = new Set(
    writes.filter(({ kind, runId }) => kind === 'inserted' && runId).map(({ targetId, runId }) => `${to15(targetId)}|${runId}`),
  );
  return new Set(
    duplicates
      .filter(({ item, skip }) => getCandidates(item).every((targetId) => inserted.has(`${to15(targetId)}|${skip.runId}`)))
      .map(({ item }) => item),
  );
}

/** Skips the records the user skipped in an earlier migration when asked the same, instead of asking again */
export async function applyEarlierSkips(context: EngineContext, { settings }: ObjectPlan, prepared: PreparedRow[]): Promise<PreparedRow[]> {
  const { idMap, sourceOrgId, targetInfo } = context;
  const questions = prepared.filter(
    (item): item is SettleItem =>
      item.kind === 'settle' && item.patch.state === 'needsDecision' && !!getRememberedSourceId(context, item.row),
  );
  if (!idMap || !sourceOrgId || !questions.length) {
    return prepared;
  }
  const history = await idMap.getHistory(
    sourceOrgId,
    targetInfo.orgId,
    questions.map(({ row }) => row.sourceId),
  );
  const { id: runId } = await context.ledger.getRun();
  // What was skipped in this migration is a decision of its own, which is asked again once the settings make it void
  const skips = new Map(
    history.filter((write) => write.kind === 'skipped' && write.runId !== runId).map((skip) => [getHistoryKey(skip.sourceId), skip]),
  );
  const asked = questions.flatMap((item) => {
    const skip = skips.get(getHistoryKey(item.row.sourceId));
    return skip ? [{ item, skip }] : [];
  });
  const insertedInstead = await findInsertedInstead(context, settings, asked);
  const skipped = new Set(
    asked
      .filter(({ item, skip }) => skip.question === getQuestion(item.patch, settings) || insertedInstead.has(item))
      .map(({ item }): PreparedRow => item),
  );
  return prepared.map((item): PreparedRow => {
    const { error } = item.patch;
    if (!skipped.has(item) || !error) {
      return item;
    }
    return {
      kind: 'settle',
      row: item.row,
      patch: {
        ...item.patch,
        state: 'skipped',
        isSkippedBefore: true,
        decisionPlan: getMatchPlanKey(settings),
        error: { ...error, message: `${SKIPPED_BEFORE}${error.message}` },
      },
    };
  });
}

/** Asks about these records after all. The answer from before is forgotten first, so it does not come back. */
export async function askSkippedAgain(context: EngineContext | Parameters<typeof rememberSkips>[0], rows: LedgerRecord[]): Promise<void> {
  await rememberSkips(
    context,
    rows.map((row) => ({ row, question: undefined })),
  );
  await context.ledger.updateRecords(
    rows.map(({ sourceId, error }) => ({
      sourceId,
      patch: {
        state: 'needsDecision',
        isSkippedBefore: undefined,
        decisionPlan: undefined,
        error: error && { ...error, message: error.message.replace(SKIPPED_BEFORE, '') },
      },
    })),
  );
}
