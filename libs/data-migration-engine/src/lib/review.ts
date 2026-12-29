import type { EngineContext } from './context';
import type { PreparedRow, SettleItem, WriteItem } from './prepare';
import { normalizeRecipe } from './recipe';
import { to15 } from './soql';
import { isAssumedId, normalizeValue } from './transform';
import type {
  DriftedRecord,
  LedgerRun,
  MigrationRecipe,
  RecordReview,
  RecordState,
  ReviewDrift,
  ReviewedAction,
  RunOptions,
} from './types';
import { BOUND_STATES, MigrationPausedError } from './types';

const CHANGE_KEY_LENGTH = 11;
export const MAX_DRIFT_RECORDS = 50;
const MAX_VALUE_CHARS = 250;
/** How much of what is the same is shown before the first difference of two long values */
const CHARS_BEFORE_DIFFERENCE = 60;

/** How records are sent, not what happens to them: changing one of these leaves a review as it is */
const DELIVERY_OPTIONS = [
  'canary',
  'batchSize',
  'bulkSerial',
  'allowDuplicates',
  'runAssignmentRules',
] as const satisfies (keyof RunOptions)[];

/** 53 bit hash (cyrb53) in a fixed number of characters. Runs for every value of every record, so it has to be quick. */
export function hashKey(text: string): string {
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
  return (4294967296 * (2097151 & low) + (high >>> 0)).toString(36).padStart(CHANGE_KEY_LENGTH, '0');
}

/** Two recipes with the same settings have the same review */
export function getReviewSettings({ name: _name, description: _description, options, ...recipe }: MigrationRecipe): string {
  const outcomeOptions = Object.fromEntries(Object.entries(options).filter(([key]) => !(DELIVERY_OPTIONS as string[]).includes(key)));
  return JSON.stringify({ ...recipe, options: outcomeOptions });
}

export const getReviewSettingsKey = (recipe: MigrationRecipe) => hashKey(getReviewSettings(recipe));

/** Identifies one change of a record. Values Salesforce stores the same way give the same key. */
export function getChangeKey(fieldName: string, fieldType: string, from: unknown, to: unknown): string {
  return hashKey(JSON.stringify([fieldName, normalizeValue(from, fieldType), normalizeValue(to, fieldType)]));
}

/** Adds changes to what was reviewed for a record */
export function addChangeKeys(review: RecordReview, keys: Iterable<string>): RecordReview {
  return { ...review, changeKeys: (review.changeKeys ?? '') + Array.from(keys).join('') };
}

function readChangeKeys({ changeKeys = '' }: RecordReview): Set<string> {
  const keys = new Set<string>();
  for (let i = 0; i < changeKeys.length; i += CHANGE_KEY_LENGTH) {
    keys.add(changeKeys.slice(i, i + CHANGE_KEY_LENGTH));
  }
  return keys;
}

const ACTIONS_BY_STATE: Partial<Record<RecordState, ReviewedAction>> = {
  needsDecision: 'needsDecision',
  unchanged: 'unchanged',
  updated: 'unchanged',
  linked: 'link',
  blocked: 'blocked',
  // Such as a chosen target record that is gone: nothing is written, and not because anybody wanted it skipped
  failed: 'blocked',
};

export function getReviewedAction(item: PreparedRow): ReviewedAction {
  return item.kind === 'settle' ? (ACTIONS_BY_STATE[item.patch.state as RecordState] ?? 'skip') : item.kind;
}

function toText(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  return isAssumedId(value) ? 'The migrated record' : String(value);
}

function findFirstDifference(textA: string, textB: string): number {
  const length = Math.min(textA.length, textB.length);
  for (let i = 0; i < length; i++) {
    if (textA[i] !== textB[i]) {
      return i;
    }
  }
  return length;
}

/** The old and new value as they are shown. Long ones are cut to the part where they differ. */
export function toDisplayChange(fromValue: unknown, toValue: unknown): { from: string | null; to: string | null } {
  const from = toText(fromValue);
  const to = toText(toValue);
  const isLong = Math.max(from?.length ?? 0, to?.length ?? 0) > MAX_VALUE_CHARS;
  const start = isLong && from && to ? Math.max(0, findFirstDifference(from, to) - CHARS_BEFORE_DIFFERENCE) : 0;
  const cut = (text: string | null) =>
    text && `${start ? '…' : ''}${text.slice(start, start + MAX_VALUE_CHARS)}${text.length > start + MAX_VALUE_CHARS ? '…' : ''}`;
  return { from: cut(from), to: cut(to) };
}

/** The parts of a write that are compared with the review, which lookups that are set later have as well */
export type ReviewedWrite = Pick<WriteItem, 'kind' | 'row' | 'payload' | 'current' | 'patch' | 'changeKeys'>;

/** A lookup that is set later belongs to a record that has its target already */
const getTargetId = ({ patch, row }: Pick<PreparedRow, 'patch' | 'row'>) => patch.targetId ?? row.targetId;

const isSameTarget = (targetId: string | null | undefined, reviewedId: string | undefined) =>
  !!targetId && !!reviewedId && to15(targetId) === to15(reviewedId);

function isAsReviewed(item: ReviewedWrite | SettleItem, review: RecordReview | undefined): boolean {
  if (item.kind === 'settle') {
    // Nothing is written, but lookups of other records will point at the target record it is bound to
    const { state } = item.patch;
    return !state || !BOUND_STATES.includes(state) || isSameTarget(getTargetId(item), review?.targetId);
  }
  if (review?.action !== item.kind || (item.kind === 'update' && !isSameTarget(getTargetId(item), review.targetId))) {
    return false;
  }
  const reviewedKeys = readChangeKeys(review);
  return Array.from(item.changeKeys.values()).every((key) => reviewedKeys.has(key));
}

/** The records that would not be written exactly as they were reviewed. Writing fewer of the reviewed changes is fine. */
export function findDrift(items: (ReviewedWrite | SettleItem)[], reviewId: number): DriftedRecord[] {
  return items.flatMap((item) => {
    const { row } = item;
    const targetId = getTargetId(item);
    const review = row.review?.id === reviewId ? row.review : undefined;
    if (isAsReviewed(item, review)) {
      return [];
    }
    const action = item.kind === 'settle' ? getReviewedAction(item) : item.kind;
    const isSameWrite = review?.action === action && (action === 'insert' || isSameTarget(targetId, review.targetId));
    const reviewedKeys = isSameWrite ? readChangeKeys(review) : new Set<string>();
    const changes =
      item.kind === 'settle'
        ? []
        : Array.from(item.changeKeys)
            .filter(([, key]) => !reviewedKeys.has(key))
            .map(([field]) => ({ field, ...toDisplayChange(item.current?.[field], item.payload[field]) }));
    return [
      {
        sourceId: row.sourceId,
        name: row.name,
        reviewed: review ? { action: review.action, targetId: review.targetId ?? null } : null,
        now: { action, targetId, changes },
      },
    ];
  });
}

/** Stops before anything that was not reviewed is written */
export async function pauseForReview({ ledger }: Pick<EngineContext, 'ledger'>, drift: ReviewDrift, label: string): Promise<never> {
  await ledger.patchRun({ needsReview: true, reviewDrift: { ...drift, records: drift.records.slice(0, MAX_DRIFT_RECORDS) } });
  const isOne = drift.count === 1;
  throw new MigrationPausedError(
    `${drift.count.toLocaleString()} ${label} ${isOne ? 'record is' : 'records are'} no longer as reviewed, and ${isOne ? 'was' : 'were'} not written. Review the changes before continuing.`,
  );
}

/**
 * Whether a run that was approved before may not simply go on: something changed, or a later review took the place of
 * the approved one. Runs that were never approved, which headless ones are, are not held to anything.
 */
export function isApprovalOutdated({
  needsReview,
  approvedReview,
  approvedUpdates,
  review,
}: Pick<LedgerRun, 'needsReview' | 'approvedReview' | 'approvedUpdates' | 'review'>): boolean {
  return !!needsReview || (approvedReview === undefined ? !!approvedUpdates : approvedReview !== review?.id);
}

/** Whether the user has to review before anything may be written */
export function mustReview(run: Pick<LedgerRun, 'needsReview' | 'approvedReview' | 'approvedUpdates' | 'review'>): boolean {
  return run.approvedReview === undefined || isApprovalOutdated(run);
}

/** Whether this review can be approved: it is the last one, it finished, and nothing it was based on changed since */
export function isReviewCurrent({ review, recipe }: Pick<LedgerRun, 'review' | 'recipe'>, reviewId: number, settings: MigrationRecipe) {
  const settingsKey = getReviewSettingsKey(settings);
  return (
    review?.id === reviewId &&
    review.state === 'ready' &&
    review.settingsKey === settingsKey &&
    // The settings may have been saved by another tab since this one read them
    getReviewSettingsKey(normalizeRecipe(recipe)) === settingsKey
  );
}

/** What the last review was based on changed, so it can no longer be approved */
export async function markReviewOutdated({ ledger }: Pick<EngineContext, 'ledger'>): Promise<void> {
  const { review } = await ledger.getRun();
  if (review?.state === 'ready') {
    await ledger.patchRun({ review: { ...review, state: 'outdated' } });
  }
}

/** The target record a prepared record ends up as, if it exists already */
export function toRecordReview(id: number, item: PreparedRow): RecordReview {
  const action = getReviewedAction(item);
  const { targetId } = item.patch;
  const hasTarget = !!targetId && (action === 'update' || action === 'unchanged' || action === 'link');
  const review: RecordReview = { id, action, ...(hasTarget ? { targetId } : {}) };
  return item.kind === 'settle' ? review : addChangeKeys(review, item.changeKeys.values());
}
