import type { EngineContext } from './context';
import { checkpoint } from './context';
import { addFieldStats, getRecordName } from './extract';
import { createLostChoiceHider } from './lost-choices';
import { isMaskSafeToMatch, maskRecord } from './mask';
import { isFieldExcluded } from './plan';
import { getMatchFields } from './recipe';
import { createIdentityHider } from './resolve';
import { markReviewOutdated } from './review';
import type {
  CompiledPlan,
  Ledger,
  LedgerRecord,
  LedgerRun,
  ObjectPlan,
  ObjectStats,
  PendingMasks,
  PlanProblem,
  RecordState,
  RunPhase,
  SfRecord,
  StagedRewrite,
  StoredMasks,
} from './types';

const WRITING_PHASES: RunPhase[] = ['loading', 'loaded', 'undoing', 'undone'];

/**
 * Whether records may have been written. From then on undo and verify need the values as they were sent, so what is
 * stored stays as it is. A load that stopped before its first request changed nothing in the target.
 */
export async function hasWrittenRecords(ledger: Ledger): Promise<boolean> {
  return (
    (await ledger.listBatches('sent')).length > 0 ||
    (await ledger.listBatches('settled')).length > 0 ||
    (await ledger.countRecords({ states: ['created', 'updated', 'unknown', 'undone', 'undoFailed'] })) > 0
  );
}

/** Whether the state of a record says that it was written, or may have been. A new state has to be added here. */
const SAYS_WRITTEN: Record<RecordState, boolean> = {
  created: true,
  updated: true,
  unknown: true,
  undone: true,
  undoFailed: true,
  pending: false,
  needsDecision: false,
  unchanged: false,
  linked: false,
  skipped: false,
  failed: false,
  blocked: false,
};

export const STATES_WITHOUT_WRITE = (Object.keys(SAYS_WRITTEN) as RecordState[]).filter((state) => !SAYS_WRITTEN[state]);

/**
 * An update that got no result, or one from an earlier version of the app, leaves its record with the old values. The
 * record can have been looked at again since, so its state says nothing about that. The old values are dropped when it is
 * certain that nothing was written. One the user chose to leave as it is while undoing stays that way.
 */
export const mayHaveBeenUpdated = ({ beforeImages, targetId, decision, decisionIsOutcome, skippedOutcome }: LedgerRecord): boolean =>
  !!beforeImages?.length && !!targetId && (skippedOutcome === 'skipped' || !(decisionIsOutcome && decision?.kind === 'skip'));

/** Whether a request to insert the record may have left one in the target that the migration does not know */
export const hasLostInsert = ({ lostInserts, targetId, decisionIsOutcome }: LedgerRecord): boolean =>
  // Runs from an earlier version did not count them, but a lost request without a target record can only have been an insert
  lostInserts === undefined ? !!decisionIsOutcome && !targetId : lostInserts > 0;

/** Whether the record was sent and has no result yet */
export const isSent = ({ state, batchId }: LedgerRecord): boolean => state === 'pending' && !!batchId;

/**
 * Whether the record may be in the target, or changed there, because a response was lost. That does not depend on what
 * became of it since: inserting it again leaves two records. `unknown` ones are not included, they still need a decision,
 * and neither are the ones without a result, which are looked into first.
 */
export const isOutcomeLost = (row: LedgerRecord): boolean =>
  row.state !== 'unknown' &&
  !isSent(row) &&
  (hasLostInsert(row) || (STATES_WITHOUT_WRITE.includes(row.state) && (!!row.skippedOutcome || mayHaveBeenUpdated(row))));

/** A lost update that was skipped before undo was started, so undo puts the old values back as for any other update */
export const isRestorableSkip = (row: LedgerRecord): boolean => row.state === 'skipped' && !!row.skippedOutcome && mayHaveBeenUpdated(row);

/** Whether there may be something in the target that undo can take back */
export async function hasSomethingToUndo(ledger: Ledger): Promise<boolean> {
  if (
    (await ledger.listBatches('sent')).length ||
    (await ledger.countRecords({ states: ['created', 'updated', 'undoFailed', 'unknown'] }))
  ) {
    return true;
  }
  let hasOldValues = false;
  await ledger.iterateRecords({ states: STATES_WITHOUT_WRITE }, async (rows) => {
    hasOldValues ||= rows.some(mayHaveBeenUpdated);
  });
  return hasOldValues;
}

export async function countLostOutcomes(ledger: Ledger, pageSize?: number): Promise<number> {
  let count = 0;
  if (await hasWrittenRecords(ledger)) {
    await ledger.iterateRecords(
      {},
      async (rows) => {
        count += rows.filter(isOutcomeLost).length;
      },
      pageSize,
    );
  }
  return count;
}

/** Whether there may be something of the migration in the target, also when undo cannot tell what */
export async function mayHaveWritten(ledger: Ledger): Promise<boolean> {
  return (await hasSomethingToUndo(ledger)) || (await countLostOutcomes(ledger)) > 0;
}

/** Reading starts a migration over, which would hide what it wrote and take away the way back */
export async function assertNothingWritten(ledger: Ledger): Promise<void> {
  if (await hasWrittenRecords(ledger)) {
    throw new Error('This migration has already written records, so its records cannot be read again.');
  }
}

/** What has to be done to stored records of an object that were masked as `stored` says, or null */
export function getPendingMasks({ masks, composedFields }: StoredMasks, stored: StoredMasks | undefined): PendingMasks | null {
  // A value that is masked already cannot be masked another way, because the original is not there
  const added = masks.filter(({ field }) => !stored?.masks.some((rule) => rule.field === field));
  const recomposed = Object.fromEntries(
    Object.entries(composedFields).filter(
      ([field, parts]) =>
        JSON.stringify(stored?.composedFields[field]) !== JSON.stringify(parts) || added.some((rule) => parts.includes(rule.field)),
    ),
  );
  const again = (stored?.masks ?? []).filter(({ field }) => recomposed[field]);
  return added.length || Object.keys(recomposed).length
    ? { masks: [...added, ...again], composedFields: recomposed, appliedBefore: again.map(({ field }) => field) }
    : null;
}

/** Fields that were stored with another mask than the one chosen now, or are no longer masked. That takes a new read. */
export function getOutdatedMasks(
  { sobject, masks, queryFields, settings }: Pick<ObjectPlan, 'sobject' | 'masks' | 'queryFields' | 'settings'>,
  { extract: { masked } }: Pick<LedgerRun, 'extract'>,
): string[] {
  return (masked?.[sobject]?.masks ?? [])
    .filter(({ field, kind, value }) => {
      const current = masks.find((rule) => rule.field === field);
      const isSame = current?.kind === kind && (current.value ?? '') === (value ?? '');
      return !isSame && queryFields.includes(field) && !isFieldExcluded(settings, field);
    })
    .map(({ field }) => field);
}

/**
 * Match fields whose stored values were masked, whatever the settings say now. The plan reports the ones that are masked
 * by the settings, but a mask that was removed or changed since is still in the values.
 */
export function getStoredMatchProblems(
  { order, objects }: CompiledPlan,
  { extract: { masked } }: Pick<LedgerRun, 'extract'>,
): PlanProblem[] {
  return order.flatMap((sobject) => {
    const { settings } = objects[sobject];
    const { masks = [], composedFields = {} } = masked?.[sobject] ?? {};
    const isChanged = (field: string) => !!composedFields[field] || masks.some((rule) => rule.field === field);
    return Array.from(new Set(settings.writeMode === 'create' ? [] : getMatchFields(settings)))
      .filter((field) => isChanged(field) && !isMaskSafeToMatch(field, masks))
      .map((field): PlanProblem => ({
        severity: 'error',
        sobject,
        field,
        message: `${sobject}.${field} was masked when it was read, so its value could match an unrelated record in the target org. Read the records again, or match on another field.`,
      }));
  });
}

/** What has to change in the stored records for them to hold no more than the settings allow */
function planRewrites(context: EngineContext, { extract }: LedgerRun): Omit<StagedRewrite, 'firstNewChunk'>[] {
  const { plan, sourceDescribes } = context;
  return plan.order.flatMap((sobject) => {
    const objectPlan = plan.objects[sobject];
    // Runs of an earlier version do not say what was read
    const readFields = extract.readFields?.[sobject] ?? sourceDescribes[sobject]?.fields.map(({ name }) => name) ?? [];
    const removedFields = readFields.filter(
      (field) => field !== 'Id' && !objectPlan.queryFields.includes(field) && isFieldExcluded(objectPlan.settings, field),
    );
    const isKept = (field: string) => readFields.includes(field) && !removedFields.includes(field);
    const pending = getPendingMasks(
      { masks: objectPlan.masks.filter(({ field }) => isKept(field)), composedFields: objectPlan.composedFields },
      extract.masked?.[sobject],
    );
    return removedFields.length || pending
      ? [
          {
            sobject,
            removedFields,
            masks: pending?.masks ?? [],
            composedFields: pending?.composedFields ?? {},
            appliedBefore: pending?.appliedBefore ?? [],
          },
        ]
      : [];
  });
}

/** Whether stored records still have to be changed because a field was excluded or masked after they were read */
export async function hasPendingRewrites(context: EngineContext): Promise<boolean> {
  if (await hideDriftValues(context, { isDryRun: true })) {
    return true;
  }
  if (await hasWrittenRecords(context.ledger)) {
    return false;
  }
  const run = await context.ledger.getRun();
  if (run.extract.rewrites?.length) {
    return true;
  }
  for (const { sobject } of planRewrites(context, run)) {
    if ((await context.staging.listChunks('source', sobject)).length) {
      return true;
    }
  }
  return (await hideStoredIdentities(context, { isDryRun: true })) || (await hideLostChoices(context, { isDryRun: true }));
}

/**
 * Takes names and values that are now excluded or masked out of what a stopped load found to differ from the review. It
 * is only shown, never written from, so this also happens once records were written. The run still needs a new review.
 * Resolves to whether there was anything to take out.
 */
async function hideDriftValues(context: EngineContext, { isDryRun = false } = {}): Promise<boolean> {
  const { ledger, plan } = context;
  const run = await ledger.getRun();
  const { reviewDrift } = run;
  const rewrite = reviewDrift && planRewrites(context, run).find(({ sobject }) => sobject === reviewDrift.sobject);
  if (!reviewDrift || !rewrite) {
    return false;
  }
  const { nameField, settings } = plan.objects[reviewDrift.sobject];
  const hidden = new Set([...rewrite.removedFields, ...getMaskedNames(rewrite)]);
  const hiddenTargets = new Set(Array.from(hidden, (field) => settings.fieldMap[field] ?? field));
  const isNameHidden = !!nameField && hidden.has(nameField);
  const hasHiddenValue = reviewDrift.records.some(
    ({ sourceId, name, now }) => (isNameHidden && name !== sourceId) || now.changes.some(({ field }) => hiddenTargets.has(field)),
  );
  if (hasHiddenValue && !isDryRun) {
    const records = reviewDrift.records.map((record) => ({
      ...record,
      name: isNameHidden ? record.sourceId : record.name,
      now: { ...record.now, changes: record.now.changes.filter(({ field }) => !hiddenTargets.has(field)) },
    }));
    await ledger.patchRun({ needsReview: true, reviewDrift: { ...reviewDrift, records } });
  }
  return hasHiddenValue;
}

/** Shorter values would be found in the middle of other words */
const MIN_HIDDEN_LENGTH = 3;

/**
 * Gives records as the settings allow them to leave this device. Once records were written the stored values stay as
 * they were sent, so names and messages can still have what was excluded or masked since. Nothing stored is changed.
 */
export async function createResultHider(context: EngineContext) {
  const { ledger, staging, plan } = context;
  const rewrites = new Map(planRewrites(context, await ledger.getRun()).map((rewrite) => [rewrite.sobject, rewrite]));
  let chunks = new Map<string, SfRecord[]>();

  function hideValues(row: LedgerRecord, original: SfRecord | undefined): LedgerRecord {
    const rewrite = rewrites.get(row.sobject);
    if (!rewrite) {
      return row;
    }
    const { sourceId, error, patchError, droppedLookups } = row;
    const record = original?.Id === sourceId ? removeValues(rewrite, original) : null;
    const hiddenValues = Object.entries(record && original ? original : {})
      .filter(([field, value]) => value !== record?.[field] && String(value ?? '').length >= MIN_HIDDEN_LENGTH)
      .map(([, value]) => String(value))
      .sort((valueA, valueB) => valueB.length - valueA.length);
    // Without the original it cannot be told what a message gives away
    const hideIn = (text: string) =>
      record
        ? hiddenValues.reduce((output, value) => output.replaceAll(new RegExp(escapeRegExp(value), 'gi'), '(hidden)'), text)
        : '(hidden)';
    return {
      ...row,
      name: record ? getRecordName(plan.objects[row.sobject].nameField, record) : sourceId,
      error: error && { ...error, message: hideIn(error.message) },
      patchError: patchError && { ...patchError, message: hideIn(patchError.message) },
      droppedLookups: droppedLookups?.map(hideIn),
    };
  }

  return async (rows: LedgerRecord[]): Promise<LedgerRecord[]> => {
    const getKey = ({ sobject, chunk }: LedgerRecord) => `${sobject}/${chunk}`;
    const needed = new Map<string, SfRecord[]>();
    for (const row of rows) {
      const key = getKey(row);
      if (rewrites.has(row.sobject) && !needed.has(key)) {
        needed.set(key, chunks.get(key) ?? (await staging.readChunk('source', row.sobject, row.chunk)));
      }
    }
    chunks = needed;
    return rows.map((row) => hideValues(row, chunks.get(getKey(row))?.[row.row]));
  };
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A copy of a stored record that holds no more than the settings allow */
function removeValues({ sobject, removedFields, ...masks }: Omit<StagedRewrite, 'firstNewChunk'>, record: SfRecord): SfRecord {
  const copy = Object.fromEntries(Object.entries(record).filter(([field]) => !removedFields.includes(field))) as SfRecord;
  maskRecord(sobject, masks, copy);
  return copy;
}

/** Resolves to whether references hold, or held, what identifies a record by a value that is now masked or excluded */
async function hideStoredIdentities(context: EngineContext, { isDryRun = false } = {}): Promise<boolean> {
  const { ledger } = context;
  const hideIdentity = createIdentityHider(context);
  if ((await ledger.getRun()).phase === 'new') {
    return false;
  }
  let hasChanged = false;
  await ledger.iterateReferences({}, async (references) => {
    checkpoint(context);
    const hidden = await Promise.all(references.map(hideIdentity));
    const changed = hidden.filter((reference, i) => reference !== references[i]);
    hasChanged ||= changed.length > 0;
    if (changed.length && !isDryRun) {
      await ledger.putReferences(changed);
    }
  });
  return hasChanged;
}

/** The same for the choices that were lost when the selection was edited, which are listed by name */
async function hideLostChoices(context: EngineContext, { isDryRun = false } = {}): Promise<boolean> {
  const { ledger } = context;
  const { carriedOver } = await ledger.getRun();
  if (!carriedOver?.lost.length) {
    return false;
  }
  const lost = await Promise.all(carriedOver.lost.map(createLostChoiceHider(context)));
  const hasChanged = lost.some((choice, i) => choice !== carriedOver.lost[i]);
  if (hasChanged && !isDryRun) {
    await ledger.patchRun({ carriedOver: { ...carriedOver, lost } });
  }
  return hasChanged;
}

/**
 * Takes the values of fields that were excluded after reading out of the stored records, and masks the ones a mask was
 * chosen for. What is going to be done is saved first, so an interrupted run continues with it. The records go into new
 * chunks, because masking a value twice would give another value than masking it once.
 */
export async function syncStoredFields(context: EngineContext): Promise<void> {
  const { ledger } = context;
  // First, because afterwards the settings no longer say that anything changed
  await hideDriftValues(context);
  if (await hasWrittenRecords(ledger)) {
    return;
  }
  await finishRewrites(context);
  await startRewrites(context);
  await hideStoredIdentities(context);
  await hideLostChoices(context);
}

async function startRewrites(context: EngineContext) {
  const { ledger, staging } = context;

  const run = await ledger.getRun();
  const rewrites: StagedRewrite[] = [];
  for (const rewrite of planRewrites(context, run)) {
    const chunks = await staging.listChunks('source', rewrite.sobject);
    if (chunks.length) {
      rewrites.push({ ...rewrite, firstNewChunk: chunks[chunks.length - 1] + 1 });
    }
  }
  if (!rewrites.length) {
    return;
  }
  await markReviewOutdated(context);
  const readFields = { ...run.extract.readFields };
  const masked = { ...run.extract.masked };
  const stats = { ...run.stats };
  rewrites.forEach(({ sobject, removedFields, masks, composedFields }) => {
    const previousFields = readFields[sobject] ?? context.sourceDescribes[sobject].fields.map(({ name }) => name);
    readFields[sobject] = previousFields.filter((field) => !removedFields.includes(field));
    const stored = masked[sobject];
    const newMasks = masks.filter(({ field }) => !stored?.masks.some((rule) => rule.field === field));
    masked[sobject] = {
      masks: [...(stored?.masks ?? []), ...newMasks],
      composedFields: { ...stored?.composedFields, ...composedFields },
    };
    const changedFields = new Set([...removedFields, ...getMaskedNames({ masks, composedFields })]);
    if (stats[sobject]) {
      const kept = Object.entries(stats[sobject].fields).filter(([field]) => !changedFields.has(field));
      stats[sobject] = { ...stats[sobject], fields: Object.fromEntries(kept) };
    }
  });
  await ledger.patchRun({
    stats,
    extract: { ...run.extract, readFields, masked, rewrites },
    // A load that stopped before its first request was approved with the values from before
    ...(WRITING_PHASES.includes(run.phase) ? { needsReview: true } : {}),
  });
  await finishRewrites(context);
}

function getMaskedNames({ masks, composedFields }: StoredMasks) {
  return [...masks.map(({ field }) => field), ...Object.keys(composedFields)];
}

async function finishRewrites(context: EngineContext) {
  const { ledger } = context;
  const { rewrites = [] } = (await ledger.getRun()).extract;
  for (const rewrite of rewrites) {
    await rewriteChunks(context, rewrite);
    await rewriteReferences(context, rewrite);
    const fields = await countMaskedValues(context, rewrite);
    const { stats, extract } = await ledger.getRun();
    const { sobject } = rewrite;
    await ledger.patchRun({
      stats: stats[sobject] ? { ...stats, [sobject]: { ...stats[sobject], fields: { ...stats[sobject].fields, ...fields } } } : stats,
      extract: { ...extract, rewrites: extract.rewrites?.slice(1) },
    });
  }
}

async function rewriteChunks(context: EngineContext, { firstNewChunk, ...rewrite }: StagedRewrite) {
  const { sobject } = rewrite;
  const { ledger, staging, plan } = context;
  const nameField = plan.objects[sobject]?.nameField ?? null;
  const chunks = (await staging.listChunks('source', sobject)).filter((chunk) => chunk < firstNewChunk);
  for (const chunk of chunks) {
    checkpoint(context);
    const records = await staging.readChunk('source', sobject, chunk);
    const ledgerRows = await ledger.getRecords(records.map(({ Id }) => Id));
    // None for a chunk whose rows were moved before an interruption, or were never saved
    const isInUse = ledgerRows.some((ledgerRow) => ledgerRow?.sobject === sobject && ledgerRow.chunk === chunk);
    if (isInUse) {
      const rewritten = records.map((record) => removeValues(rewrite, record));
      const newChunk = firstNewChunk + chunk;
      await staging.writeChunk('source', sobject, newChunk, rewritten);
      await ledger.updateRecords(
        rewritten.flatMap((record, row) => {
          const ledgerRow = ledgerRows[row];
          return ledgerRow?.sobject === sobject && ledgerRow.chunk === chunk && ledgerRow.row === row
            ? [{ sourceId: ledgerRow.sourceId, patch: { chunk: newChunk, name: getRecordName(nameField, record) } }]
            : [];
        }),
      );
    }
    await staging.deleteChunk('source', sobject, chunk);
  }
}

/** Forgets the records that only a removed lookup pointed at */
async function rewriteReferences(context: EngineContext, { sobject, removedFields }: StagedRewrite) {
  const { ledger } = context;
  const removedKeys = new Set(removedFields.map((field) => `${sobject}.${field}`));
  if (!removedKeys.size) {
    return;
  }
  await ledger.iterateReferences({}, async (references) => {
    const unused: string[] = [];
    const changed: typeof references = [];
    for (const reference of references) {
      const usedBy = Object.fromEntries(Object.entries(reference.usedBy).filter(([key]) => !removedKeys.has(key)));
      if (!Object.keys(usedBy).length && Object.keys(reference.usedBy).length) {
        unused.push(reference.sourceId);
      } else {
        changed.push({ ...reference, usedBy });
      }
    }
    await ledger.putReferences(changed);
    await ledger.deleteReferences(unused);
  });
}

async function countMaskedValues({ staging, sourceDescribes }: EngineContext, { sobject, ...masks }: StagedRewrite) {
  const names = new Set(getMaskedNames(masks));
  const fields = (sourceDescribes[sobject]?.fields ?? [])
    .filter(({ name }) => names.has(name))
    .map(({ name, type }) => ({ source: name, type }));
  const stats: ObjectStats = { staged: 0, fields: {} };
  if (fields.length) {
    for (const chunk of await staging.listChunks('source', sobject)) {
      (await staging.readChunk('source', sobject, chunk)).forEach((record) => addFieldStats(stats, fields, record));
    }
  }
  return stats.fields;
}

/** What is stored of an object in a plan that was applied from the start, for records that did not come from an org */
export function getStoredMasks({ order, objects }: Pick<CompiledPlan, 'order' | 'objects'>): Record<string, StoredMasks> {
  return Object.fromEntries(
    order.map((sobject) => [sobject, { masks: objects[sobject].masks, composedFields: objects[sobject].composedFields }]),
  );
}
