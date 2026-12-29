import type { EngineContext } from './context';
import { checkpoint } from './context';
import { isMaskSafeToMatch } from './mask';
import type { MatchInput } from './match';
import { findMatches, getRemembered } from './match';
import { getMatchPlanPatch, hasMatchPlanChanged } from './match-plan';
import { canCreate } from './modes';
import type { PreparedRow } from './prepare';
import { UNSETTLED_STATES, forEachStagedGroup, isBoundByUpdate } from './prepare';
import { getMatchPlanKey } from './recipe';
import { queryIn } from './resolve';
import { hashKey } from './review';
import { quoteSoqlValue, to15 } from './soql';
import type { LedgerRecord, MatchKey, ObjectPlan, RecordState, SfRecord } from './types';
import { canSeeEveryRecord } from './visibility';

/** Every state a record can still be written from, now or after a change of settings */
const COUNTED_STATES: RecordState[] = [...UNSETTLED_STATES, 'failed', 'blocked', 'skipped'];
const UPDATE_PAGE_SIZE = 1000;

/** Records of an object that would be inserted although nothing but the history was asked about them, and that does not know them */
export interface HistoryGap {
  sobject: string;
  missing: number;
  total: number;
  /** Stands for exactly these records, so that an answer cannot be taken for one about others */
  key: string;
}

type FieldsKey = Extract<MatchKey, { kind: 'fields' }>;

const isFieldsKey = (matchKey: MatchKey): matchKey is FieldsKey => matchKey.kind === 'fields';

/** A masked value only finds what an earlier migration masked the same way, so it says no more than the history */
function isMaskedKey({ masks, composedFields }: ObjectPlan, { fields }: FieldsKey): boolean {
  return fields.some((field) => !!composedFields[field] || masks.some((rule) => rule.field === field));
}

/** Whether records without a match are inserted while nothing but earlier migrations can tell that they exist */
function goesByHistoryAlone(objectPlan: ObjectPlan): boolean {
  const { writeMode, matchKeys } = objectPlan.settings;
  return (
    writeMode !== 'create' &&
    canCreate(writeMode) &&
    matchKeys.length > 0 &&
    matchKeys.every((matchKey) => matchKey.kind === 'previousRun' || (isFieldsKey(matchKey) && isMaskedKey(objectPlan, matchKey)))
  );
}

/** The records that have a target record by the history, or by a value an earlier migration masked the same way */
async function findKnown(context: EngineContext, objectPlan: ObjectPlan, rows: LedgerRecord[], staged: Map<string, SfRecord>) {
  const { sobject, settings, masks } = objectPlan;
  const known = new Set<string>();
  const historyKeys = settings.matchKeys.filter((matchKey) => matchKey.kind === 'previousRun');
  if (historyKeys.length) {
    const writtenOnly = historyKeys.every((matchKey) => matchKey.writtenOnly);
    const entries = await getRemembered(
      context,
      sobject,
      rows.map(({ sourceId }) => sourceId),
    );
    const targetIds = entries.map((entry) => (entry && (entry.isWritten || !writtenOnly) ? entry.targetId : null));
    // A refreshed sandbox no longer has the records an earlier migration created
    const literals = targetIds.filter((targetId) => targetId !== null).map((targetId) => quoteSoqlValue(targetId));
    const existing = new Set((await queryIn(context.target, sobject, [], 'Id', literals, context.signal)).map(({ Id }) => to15(Id)));
    // One the user may only not see was migrated before. It gets a question of its own when it is matched.
    const mayBeHidden =
      targetIds.some((targetId) => targetId && !existing.has(to15(targetId))) && !(await canSeeEveryRecord(context, sobject));
    rows.forEach(({ sourceId }, i) => {
      const targetId = targetIds[i];
      if (targetId && (mayBeHidden || existing.has(to15(targetId)))) {
        known.add(sourceId);
      }
    });
  }
  const matchKeys = settings.matchKeys
    .filter(isFieldsKey)
    .filter(({ fields }) =>
      fields.every((field) => !isMaskedKey(objectPlan, { kind: 'fields', fields: [field] }) || isMaskSafeToMatch(field, masks)),
    );
  const others = rows.filter(({ sourceId }) => !known.has(sourceId));
  if (matchKeys.length && others.length) {
    const inputs = others.map(({ sourceId }): MatchInput => {
      const record = staged.get(sourceId) ?? {};
      const payload = Object.fromEntries(
        matchKeys.flatMap(({ fields }) => fields.map((field) => [settings.fieldMap[field] ?? field, record[field]])),
      );
      return { sourceId, payload, record };
    });
    const { matches } = await findMatches(context, { ...objectPlan, settings: { ...settings, matchKeys } }, inputs);
    matches.forEach((_match, sourceId) => known.add(sourceId));
  }
  return known;
}

async function findUnknownRecords(context: EngineContext, objectPlan: ObjectPlan): Promise<{ sourceIds: string[]; total: number }> {
  const { sobject, settings } = objectPlan;
  const planKey = getMatchPlanKey(settings);
  const hasChanged = hasMatchPlanChanged(await context.ledger.getRun(), sobject, planKey);
  const sourceIds: string[] = [];
  let total = 0;
  await forEachStagedGroup(context, sobject, COUNTED_STATES, async (group, staged) => {
    checkpoint(context);
    // As they will be once the settings of now are applied, which is what the review and the load start with
    const rows = group
      .map((row) => ({ ...row, ...getMatchPlanPatch(row, planKey, hasChanged) }))
      .filter(({ state }) => state !== 'skipped');
    total += rows.length;
    const open = rows.filter((row) => row.confirmedNewPlan !== planKey && !row.decision && !isBoundByUpdate(row));
    if (open.length) {
      const known = await findKnown(context, objectPlan, open, staged);
      sourceIds.push(...open.filter(({ sourceId }) => !known.has(sourceId)).map(({ sourceId }) => sourceId));
    }
  });
  return { sourceIds, total };
}

function toGap(sobject: string, { sourceIds, total }: { sourceIds: string[]; total: number }): HistoryGap {
  const key = [...sourceIds].sort().reduce((result, sourceId) => hashKey(`${result}${sourceId}`), '');
  return { sobject, missing: sourceIds.length, total, key };
}

/**
 * Objects that only go by the history, with the records it does not know. Those can be in the target all the same, so
 * the user has to say what identifies them, or that they are new.
 */
export async function findHistoryGaps(context: EngineContext): Promise<HistoryGap[]> {
  if (context.insertsUnknownRecords) {
    return [];
  }
  const { order, objects } = context.plan;
  const gaps: HistoryGap[] = [];
  for (const sobject of order.filter((name) => goesByHistoryAlone(objects[name]))) {
    const unknown = await findUnknownRecords(context, objects[sobject]);
    if (unknown.sourceIds.length) {
      gaps.push(toGap(sobject, unknown));
    }
  }
  return gaps;
}

/**
 * The last check before a request is sent. The question was asked long before, so whatever happened since, a record
 * that nothing was found for is only inserted when the user said that it is new.
 */
export function assertInsertsAllowed({ insertsUnknownRecords }: EngineContext, objectPlan: ObjectPlan, prepared: PreparedRow[]): void {
  if (insertsUnknownRecords || !goesByHistoryAlone(objectPlan)) {
    return;
  }
  const planKey = getMatchPlanKey(objectPlan.settings);
  const count = prepared.filter((item) => item.kind === 'insert' && item.isUnmatched && item.row.confirmedNewPlan !== planKey).length;
  if (count) {
    throw new Error(
      `${count.toLocaleString()} ${objectPlan.label} records were not migrated before and may already exist in the target org. They were not inserted. Check how ${objectPlan.label} records are matched, then review the changes again.`,
    );
  }
}

/**
 * Keeps with the records that the user said they are new. It is not a setting: another run, another target or a record
 * that is added later is asked about again.
 */
export async function confirmHistoryGap(context: EngineContext, gap: Pick<HistoryGap, 'sobject' | 'key'>): Promise<void> {
  const objectPlan = context.plan.objects[gap.sobject];
  const unknown =
    objectPlan && goesByHistoryAlone(objectPlan) ? await findUnknownRecords(context, objectPlan) : { sourceIds: [], total: 0 };
  if (toGap(gap.sobject, unknown).key !== gap.key) {
    throw new Error('The records that were not migrated before have changed. Check them again.');
  }
  const confirmedNewPlan = objectPlan && getMatchPlanKey(objectPlan.settings);
  for (let i = 0; i < unknown.sourceIds.length; i += UPDATE_PAGE_SIZE) {
    checkpoint(context);
    const page = unknown.sourceIds.slice(i, i + UPDATE_PAGE_SIZE);
    await context.ledger.updateRecords(page.map((sourceId) => ({ sourceId, patch: { confirmedNewPlan } })));
  }
}

export function describeHistoryGap({ missing, total }: Pick<HistoryGap, 'missing' | 'total'>, label: string): string {
  return `${missing.toLocaleString()} of ${total.toLocaleString()} ${label} records were not migrated before and may already exist in the target org. Choose a field to match them on, or insert them as new records.`;
}
