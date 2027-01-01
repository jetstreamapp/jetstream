import { getFieldTypeLookup, TARGET_NOT_FOUND_CODE } from './batches';
import type { EngineContext } from './context';
import { checkpoint } from './context';
import { BLOCKED_CODE } from './error-groups';
import { adjustPayload, getDeferredOnInsert } from './handlers';
import type { HiddenMatch, MatchCandidates, MatchOutput } from './match';
import { fetchCurrentValues, findMatches, PREVIOUS_MIGRATION, SAME_ID } from './match';
import { canCreate, canUpdate, getAmbiguousRule } from './modes';
import { getMatchFields } from './recipe';
import { getChangeKey } from './review';
import { applyEarlierSkips } from './skipped-before';
import { to15 } from './soql';
import { hasLostInsert } from './stored-fields';
import type { PredictedBindings } from './transform';
import {
  bindLookups,
  collectLookupValues,
  noteDefaultOwner,
  parentKeptNote,
  transformRecord,
  valuesEqual,
  type TransformResult,
} from './transform';
import type { CandidateOrigin, FieldPlan, LedgerFilter, LedgerRecord, ObjectPlan, RecordState, SfRecord } from './types';
import { LOADABLE_STATES } from './types';
import { canSeeEveryRecord } from './visibility';

export const PREPARE_GROUP_SIZE = 200;
const MAX_CANDIDATES_KEPT = 20;
/** The target record was not found, and it is not certain that it does not exist */
export const TARGET_NOT_VISIBLE_CODE = 'TARGET_NOT_VISIBLE';

export type RowPatch = Partial<LedgerRecord>;

export interface WriteItem {
  kind: 'insert' | 'update';
  /** Inserted because nothing was found for it, not because the user or a setting said to create it */
  isUnmatched?: boolean;
  row: LedgerRecord;
  payload: SfRecord;
  /** Written to the ledger before the request is sent, so a lost response can be reconciled */
  patch: RowPatch;
  before?: SfRecord;
  /** What the target has in the fields that are written. See `SendItem`. */
  current?: SfRecord;
  comparedAt?: number;
  /** Target field -> key of the change made to it, to compare with what was reviewed */
  changeKeys: Map<string, string>;
}

export interface SettleItem {
  kind: 'settle';
  row: LedgerRecord;
  patch: RowPatch;
}

export type PreparedRow = WriteItem | SettleItem;

interface Candidate {
  row: LedgerRecord;
  record: SfRecord;
  payload: SfRecord;
  /** See `TransformResult` */
  stableValues: SfRecord;
  patch: RowPatch;
  /** What differs when the record turns out to be in the target already */
  forExisting?: Pick<TransformResult, 'payload' | 'droppedLookups'>;
  /** Why it cannot be a new record. It can still update an existing one. */
  blockedAsNew?: TransformResult['blocked'];
}

const toBlockedItem = (row: LedgerRecord, { by, message, code }: NonNullable<TransformResult['blocked']>): SettleItem => ({
  kind: 'settle',
  row,
  patch: { state: 'blocked', blockedBy: by, error: { code, message } },
});

/**
 * A name found a record that the history of earlier migrations speaks against. It can have nothing to do with the source
 * record, so it is never written without asking.
 * - `otherRecord`: an earlier migration made another record of this one.
 * - `writtenForOther`: an earlier migration wrote the record it found for another source record.
 */
type HistoryConflict = 'otherRecord' | 'writtenForOther';

export interface TargetPicks {
  /** Rows that are settled or inserted whatever the other records of the object match */
  output: PreparedRow[];
  /** Records that keep their target record: the user chose it, or an earlier update of it may have been saved */
  decided: { candidate: Candidate; targetId: string; matchedBy: string; linkOnly: boolean; isLostInsert: boolean }[];
  /** Records that matched. No `target` means several records match and the user is asked which one. */
  picks: { candidate: Candidate; match: MatchCandidates; target?: SfRecord; hiddenMatch?: HiddenMatch; conflict?: HistoryConflict }[];
  /** Records without a match that will be created, with what they would be found by the next time */
  creates: { candidate: Candidate; keys: string[] }[];
  /** The same keys for the records the user asked to create, which count when looking for duplicates */
  decidedKeys: string[];
}

/**
 * Who writes to which target record, over every record of an object. Records are prepared 200 at a time, and whether
 * two of them land in the same group must not decide whether the first is written before the second is noticed.
 */
export interface TargetClaims {
  /** Target record -> the source record this run already bound to it */
  taken: Map<string, string>;
  decided: Map<string, number>;
  picked: Map<string, number>;
  /** The part of `picked` that was found by a value that cannot repeat, which counts for more than the history */
  pickedForCertain: Map<string, number>;
  /** The part of `pickedForCertain` that has the same Id, of which there is at most one */
  pickedBySameId: Map<string, number>;
  /** Target record -> how many records an earlier migration says became it */
  remembered: Map<string, number>;
  /** The part of `remembered` that the user chose */
  chosen: Map<string, number>;
  /** Match key values of records that would be created */
  keys: Map<string, number>;
}

const createClaims = (): TargetClaims => ({
  taken: new Map(),
  decided: new Map(),
  picked: new Map(),
  pickedForCertain: new Map(),
  pickedBySameId: new Map(),
  remembered: new Map(),
  chosen: new Map(),
  keys: new Map(),
});
/** The target record an earlier migration made of the record */
const getRememberedKey = ({ targets, matchedBy, remembered }: MatchCandidates) => {
  const record = matchedBy === PREVIOUS_MIGRATION ? targets[0] : remembered;
  return record && to15(record.Id);
};
const increment = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);

/** Records whose target is not settled yet: they still have a say in who writes to which target record */
export const UNSETTLED_STATES: RecordState[] = [...LOADABLE_STATES, 'needsDecision'];

/** An update of this target record got no answer. Writing to another one would leave it changed, and undo without a way back. */
export const isBoundByUpdate = ({ beforeImages, targetId }: LedgerRecord) => !!beforeImages?.length && !!targetId;

/** A lookup that is only set on insert, as for a master-detail that cannot be reparented. An existing record keeps the one it has. */
export const isFixedParent = ({ role, createable, updateable }: FieldPlan) => role === 'lookup' && createable && !updateable;

function getWritableFields({ fields, constants }: ObjectPlan) {
  return new Map([...fields, ...constants].map(({ target, type, createable, updateable }) => [target, { type, createable, updateable }]));
}

/** One key per change of a write. `before` is left out for a new record. */
export function getChangeKeys(
  context: EngineContext,
  sobject: string,
  { payload, stableValues, before }: { payload: SfRecord; stableValues: SfRecord; before?: SfRecord },
): Map<string, string> {
  const getType = getFieldTypeLookup(context, sobject);
  return new Map(
    Object.entries(payload)
      .filter(([fieldName]) => fieldName !== 'Id')
      .map(([fieldName, value]) => {
        const stableValue = fieldName in stableValues ? stableValues[fieldName] : value;
        return [fieldName, getChangeKey(fieldName, getType(fieldName), before?.[fieldName], stableValue)];
      }),
  );
}

/** Target field -> what the record was created with because its real value has to wait */
export const getPlaceholders = (context: EngineContext, sobject: string, record: SfRecord): SfRecord =>
  Object.fromEntries(
    getDeferredOnInsert(sobject, record, context.targetDescribes[sobject]).map(({ field, placeholder }) => [field, placeholder]),
  );

/**
 * The values of a record the run created, with the fields still empty that are as the run left them. Any other value
 * was put there since, so it is not covered by a review that said the field is filled in for a new record.
 */
export function withoutPlaceholders(context: EngineContext, sobject: string, now: SfRecord, placeholders: SfRecord): SfRecord {
  const getType = getFieldTypeLookup(context, sobject);
  const untouched = Object.entries(placeholders).filter(([fieldName, value]) => valuesEqual(now[fieldName], value, getType(fieldName)));
  return { ...now, ...Object.fromEntries(untouched.map(([fieldName]) => [fieldName, null])) };
}

function pickTarget(targets: SfRecord[], rule: 'mostRecentlyModified' | 'oldest') {
  const sorted = [...targets].sort((targetA, targetB) =>
    rule === 'mostRecentlyModified'
      ? String(targetB.LastModifiedDate).localeCompare(String(targetA.LastModifiedDate))
      : String(targetA.CreatedDate).localeCompare(String(targetB.CreatedDate)),
  );
  return sorted[0];
}

function toInsertItem(
  context: EngineContext,
  objectPlan: ObjectPlan,
  { row, record, payload: values, stableValues, patch, blockedAsNew }: Candidate,
): PreparedRow {
  if (blockedAsNew) {
    return toBlockedItem(row, blockedAsNew);
  }
  const writable = getWritableFields(objectPlan);
  const payload: SfRecord = {};
  Object.entries(values).forEach(([fieldName, value]) => {
    if (value !== null && writable.get(fieldName)?.createable) {
      payload[fieldName] = value;
    }
  });
  adjustPayload(objectPlan.sobject, record, payload);
  const pendingPatch = [...(patch.pendingPatch ?? [])];
  getDeferredOnInsert(objectPlan.sobject, record, context.targetDescribes[objectPlan.sobject]).forEach(({ field, placeholder }) => {
    const source = objectPlan.fields.find(({ target }) => target === field)?.source;
    if (source && field in payload) {
      payload[field] = placeholder;
      pendingPatch.push(source);
    }
  });
  const droppedLookups = payload.OwnerId ? patch.droppedLookups : noteDefaultOwner(objectPlan, patch.droppedLookups ?? []);
  return {
    kind: 'insert',
    row,
    payload,
    patch: { ...patch, droppedLookups, pendingPatch, action: 'insert', targetId: null },
    changeKeys: getChangeKeys(context, objectPlan.sobject, { payload, stableValues }),
  };
}

/** An existing record keeps the users that would get a replacement on a new one */
const asExisting = (candidate: Candidate): Candidate =>
  candidate.forExisting
    ? {
        ...candidate,
        payload: candidate.forExisting.payload,
        patch: { ...candidate.patch, droppedLookups: candidate.forExisting.droppedLookups },
      }
    : candidate;

/** Waits for the user, who can make the record visible, or say what to do instead. What was chosen before is kept. */
const askAboutHidden = (row: LedgerRecord, { matchedBy, message }: HiddenMatch): SettleItem => ({
  kind: 'settle',
  row,
  patch: {
    state: 'needsDecision',
    candidateTargetIds: [],
    matchedBy,
    error: { code: TARGET_NOT_VISIBLE_CODE, message },
  },
});

/**
 * The first half of preparing a group: transforms each record and finds the target record it would be written to.
 * Nothing here depends on the other records of the object, which is what lets `collectTargetClaims` run it over
 * every record before the first one is written.
 */
async function pickTargets(
  context: EngineContext,
  objectPlan: ObjectPlan,
  rows: LedgerRecord[],
  staged: Map<string, SfRecord>,
  predicted?: PredictedBindings,
): Promise<TargetPicks> {
  const { settings } = objectPlan;
  const ambiguousRule = getAmbiguousRule(settings);
  const result: TargetPicks = { output: [], decided: [], picks: [], creates: [], decidedKeys: [] };
  const { output, decided, picks, creates, decidedKeys } = result;
  const records = rows.map((row) => staged.get(row.sourceId)).filter((record): record is SfRecord => !!record);
  const bindings = await bindLookups(context, collectLookupValues(objectPlan, records), predicted);

  const candidates: Candidate[] = [];
  rows.forEach((row) => {
    const record = staged.get(row.sourceId);
    if (!record) {
      output.push({
        kind: 'settle',
        row,
        patch: { state: 'failed', error: { code: 'STAGED_DATA_MISSING', message: 'The staged copy of this record could not be read' } },
      });
      return;
    }
    if (row.decision?.kind === 'skip') {
      output.push({ kind: 'settle', row, patch: { state: 'skipped', error: undefined } });
      return;
    }
    const { payload, stableValues, pendingPatch, droppedLookups, blocked, usesFallback } = transformRecord(
      context,
      objectPlan,
      record,
      bindings,
    );
    const forExisting = usesFallback ? transformRecord(context, objectPlan, record, bindings, { isExisting: true }) : undefined;
    const blockedAlways = forExisting ? forExisting.blocked : blocked;
    if (blockedAlways) {
      output.push(toBlockedItem(row, blockedAlways));
      return;
    }
    candidates.push({
      row,
      record,
      payload,
      stableValues,
      patch: { pendingPatch, droppedLookups, error: undefined, blockedBy: undefined },
      forExisting,
      blockedAsNew: blocked,
    });
  });

  // "Always create" has nothing to match, but a record can still be pointed at an existing one after an unknown outcome
  const isCreateOnly = settings.writeMode === 'create';
  const toMatch = candidates.filter(({ row }) => !isBoundByUpdate(row) && (!row.decision || row.decision.kind === 'create'));
  const matchFields = getMatchFields(settings);
  /** A lookup records are matched on, to a record that has no Id in the target yet but may still get one */
  const findWaitingMatchField = ({ record, patch: { pendingPatch = [] } }: Candidate) =>
    matchFields.find((fieldName) => {
      // A preview knows of the records it looked at that they will be new, which nothing in the target points at
      const isNew = bindings.get(record[fieldName])?.kind === 'assumed' && !!predicted?.has(record[fieldName]);
      return pendingPatch.includes(fieldName) && !isNew;
    });
  const { matches, incomingKeys, hidden }: MatchOutput =
    isCreateOnly || !toMatch.length
      ? { matches: new Map(), incomingKeys: new Map(), hidden: new Map() }
      : await findMatches(
          context,
          objectPlan,
          toMatch.map(({ row, payload, record }) => ({ sourceId: row.sourceId, payload, record })),
        );

  candidates.forEach((candidate) => {
    const { decision, decisionIsOutcome, sourceId, targetId, matchedBy = '' } = candidate.row;
    if (isBoundByUpdate(candidate.row) && targetId) {
      decided.push({ candidate, targetId, matchedBy, linkOnly: false, isLostInsert: false });
      return;
    }
    if (decision?.kind === 'target' || decision?.kind === 'link') {
      const linkOnly = decision.kind === 'link';
      decided.push({
        candidate,
        targetId: decision.targetId,
        matchedBy: 'Chosen by you',
        linkOnly,
        isLostInsert: linkOnly && !!decisionIsOutcome && hasLostInsert(candidate.row),
      });
      return;
    }
    const keys = incomingKeys.get(sourceId) ?? [];
    // The mode may have changed since the choice was made, and one that never creates is not overruled by it
    if (decision?.kind === 'create' && canCreate(settings.writeMode)) {
      decidedKeys.push(...keys);
      output.push(toInsertItem(context, objectPlan, candidate));
      return;
    }
    const match = matches.get(sourceId);
    const hiddenMatch = hidden.get(sourceId);
    if (!match) {
      const waitingField = isCreateOnly ? undefined : findWaitingMatchField(candidate);
      if (waitingField) {
        const label = objectPlan.fields.find(({ source }) => source === waitingField)?.label ?? waitingField;
        output.push({
          kind: 'settle',
          row: candidate.row,
          patch: {
            state: 'blocked',
            blockedBy: candidate.record[waitingField],
            error: { code: BLOCKED_CODE, message: `Cannot be matched until its related record is written (${label})` },
          },
        });
        return;
      }
      if (canCreate(settings.writeMode) && hiddenMatch) {
        output.push(askAboutHidden(candidate.row, hiddenMatch));
      } else if (canCreate(settings.writeMode)) {
        creates.push({ candidate, keys });
      } else {
        output.push({
          kind: 'settle',
          row: candidate.row,
          patch: { state: 'skipped', error: { code: 'NO_MATCH', message: hiddenMatch?.message ?? 'No match in the target org' } },
        });
      }
      return;
    }
    if (match.isStandingLink) {
      // Chosen by the user before, so there is nothing to ask again
      decided.push({ candidate, targetId: match.targets[0].Id, matchedBy: PREVIOUS_MIGRATION, linkOnly: true, isLostInsert: false });
      return;
    }
    let target: SfRecord | undefined = match.targets[0];
    const rememberedKey = getRememberedKey(match);
    const isAmongMatches = match.targets.some(({ Id }) => to15(Id) === rememberedKey);
    if (match.targets.length > 1 && match.remembered && isAmongMatches) {
      // An earlier migration already said which one it is
      picks.push({
        candidate,
        match: { ...match, targets: [match.remembered], matchedBy: PREVIOUS_MIGRATION },
        target: match.remembered,
        ...(match.writtenForOthers?.has(to15(match.remembered.Id)) ? { conflict: 'writtenForOther' as const } : {}),
      });
      return;
    }
    if (match.canRepeat && !isAmongMatches && (match.remembered || hiddenMatch?.matchedBy === PREVIOUS_MIGRATION)) {
      picks.push({ candidate, match, target, hiddenMatch, conflict: 'otherRecord' });
      return;
    }
    if (match.targets.length > 1) {
      if (ambiguousRule === 'createNew') {
        output.push(hiddenMatch ? askAboutHidden(candidate.row, hiddenMatch) : toInsertItem(context, objectPlan, candidate));
        return;
      }
      if (ambiguousRule === 'skip') {
        output.push({
          kind: 'settle',
          row: candidate.row,
          patch: {
            state: 'skipped',
            error: { code: 'AMBIGUOUS_MATCH', message: `${match.targets.length} records in the target org match` },
          },
        });
        return;
      }
      target = ambiguousRule === 'ask' ? undefined : pickTarget(match.targets, ambiguousRule);
    }
    const isWrittenForOther = !!target && !!match.writtenForOthers?.has(to15(target.Id));
    picks.push({ candidate, match, target, hiddenMatch, ...(isWrittenForOther ? { conflict: 'writtenForOther' as const } : {}) });
  });
  return result;
}

/**
 * Decides what happens to each record of a group: insert, update, or settle without writing (blocked, unchanged,
 * linked, skipped, needs a decision). With `predicted`, records still waiting to be written are taken to be what the
 * preview expects them to become.
 */
export async function prepareRows(
  context: EngineContext,
  objectPlan: ObjectPlan,
  rows: LedgerRecord[],
  staged: Map<string, SfRecord>,
  claims: TargetClaims,
  predicted?: PredictedBindings,
): Promise<PreparedRow[]> {
  const { settings, sobject } = objectPlan;
  const ambiguousRule = getAmbiguousRule(settings);
  const writable = getWritableFields(objectPlan);
  const { output, decided, picks, creates } = await pickTargets(context, objectPlan, rows, staged, predicted);

  /** candidate -> the target record it will update or link to */
  const bound: { candidate: Candidate; targetId: string; matchedBy: string; linkOnly: boolean; isLostInsert?: boolean }[] = [];
  const settle = (candidate: Candidate, patch: RowPatch) => output.push({ kind: 'settle', row: candidate.row, patch });
  const askUser = (
    candidate: Candidate,
    code: string,
    message: string,
    targets: string[],
    matchedBy?: string,
    candidateOrigins?: LedgerRecord['candidateOrigins'],
  ) =>
    settle(candidate, {
      state: 'needsDecision',
      candidateTargetIds: targets.slice(0, MAX_CANDIDATES_KEPT),
      candidateOrigins,
      matchedBy,
      error: { code, message },
      decision: undefined,
    });
  const isTakenByOther = (targetKey: string, { row }: Candidate) => {
    const takenBy = claims.taken.get(targetKey);
    return !!takenBy && takenBy !== row.sourceId;
  };
  // Linking writes nothing, so any number of source records may share a target. Only updates need a target each.
  // "Insert" matches nothing, so there an update is always one the user asked for.
  const linksOnly = settings.writeMode !== 'create' && !canUpdate(settings.writeMode);

  decided.forEach(({ candidate, targetId, matchedBy, linkOnly: isLinkDecision, isLostInsert }) => {
    const targetKey = to15(targetId);
    const linkOnly = isLinkDecision || linksOnly;
    if (!linkOnly && (isTakenByOther(targetKey, candidate) || (claims.decided.get(targetKey) ?? 0) > 1)) {
      askUser(candidate, 'TARGET_TAKEN', 'Another record in this migration is already written to that target record', [targetId]);
      return;
    }
    const isOwnInsert = isLostInsert && !isTakenByOther(targetKey, candidate);
    if (!linkOnly || isOwnInsert) {
      claims.taken.set(targetKey, candidate.row.sourceId);
    }
    bound.push({ candidate: isOwnInsert ? candidate : asExisting(candidate), targetId, matchedBy, linkOnly, isLostInsert: isOwnInsert });
  });

  creates.forEach(({ candidate, keys }) => {
    const isDuplicate = keys.some((key) => (claims.keys.get(key) ?? 0) > 1);
    if (!isDuplicate || ambiguousRule === 'createNew') {
      const item = toInsertItem(context, objectPlan, candidate);
      output.push(item.kind === 'insert' ? { ...item, isUnmatched: true } : item);
    } else if (ambiguousRule === 'skip') {
      settle(candidate, {
        state: 'skipped',
        error: { code: 'DUPLICATE_KEY', message: 'Another record in this migration has the same values in the fields used to match' },
      });
    } else {
      askUser(
        candidate,
        'DUPLICATE_KEY',
        'Another record in this migration has the same values in the fields used to match, so both would become one record the next time. Create both, or skip one.',
        [],
      );
    }
  });

  /**
   * Whether the record an earlier migration made of this one can be used. It belongs to this one before any record that
   * only has the right name, but not when the history says the same of another, or somebody chose it. What the user chose
   * before comes first, also before a record with the same Id.
   */
  const isOwnRemembered = (key: string, candidate: Candidate, isChosen = false) => {
    const claimed = (isChosen ? claims.chosen : claims.remembered).get(key) ?? 0;
    const pickedForCertain = (claims.pickedForCertain.get(key) ?? 0) - (isChosen ? (claims.pickedBySameId.get(key) ?? 0) : 0);
    return claimed <= 1 && !claims.decided.get(key) && !pickedForCertain && !isTakenByOther(key, candidate);
  };

  const settleHistoryConflict = (candidate: Candidate, match: MatchCandidates, conflict: HistoryConflict) => {
    const { targets, matchedBy, writtenForOthers } = match;
    // When the question is about that record itself, the history is no answer
    const remembered = targets.some(({ Id }) => to15(Id) === getRememberedKey(match)) ? undefined : match.remembered;
    const found = targets.length > 1 ? `The records found by ${matchedBy} are` : `The record found by ${matchedBy} is`;
    let reason = `The record found by ${matchedBy} was written by an earlier migration for another source record.`;
    if (conflict === 'otherRecord') {
      const hiddenNote = remembered ? '' : ' You cannot see that one any more: it was deleted, or it is not shared with you.';
      reason = `${found} not the one an earlier migration wrote.${hiddenNote}`;
    }
    if (ambiguousRule === 'skip') {
      settle(candidate, { state: 'skipped', error: { code: 'HISTORY_CONFLICT', message: reason } });
      return;
    }
    if (conflict === 'writtenForOther' && ambiguousRule === 'createNew') {
      output.push(toInsertItem(context, objectPlan, candidate));
      return;
    }
    if (ambiguousRule !== 'ask' && remembered && isOwnRemembered(to15(remembered.Id), candidate)) {
      if (!linksOnly) {
        claims.taken.set(to15(remembered.Id), candidate.row.sourceId);
      }
      bound.push({ candidate, targetId: remembered.Id, matchedBy: PREVIOUS_MIGRATION, linkOnly: linksOnly });
      return;
    }
    // The remembered one comes last and is always among them
    const foundIds = targets.slice(0, MAX_CANDIDATES_KEPT - 1).map(({ Id }) => Id as string);
    const origins = foundIds.map((targetId): [string, CandidateOrigin] => [
      targetId,
      { isFromHistory: false, matchedBy, ...(writtenForOthers?.has(to15(targetId)) ? { isWrittenForOther: true } : {}) },
    ]);
    askUser(
      candidate,
      'HISTORY_CONFLICT',
      `${reason} ${conflict === 'writtenForOther' ? 'Choose whether to use it.' : 'Choose which one to use.'}`,
      [...foundIds, ...(remembered ? [remembered.Id] : [])],
      remembered ? `${matchedBy}, ${PREVIOUS_MIGRATION}` : matchedBy,
      {
        ...Object.fromEntries(origins),
        ...(remembered ? { [remembered.Id]: { isFromHistory: true, matchedBy: PREVIOUS_MIGRATION } } : {}),
      },
    );
  };

  picks.forEach(({ candidate, match, target, hiddenMatch, conflict }) => {
    if (!target) {
      askUser(
        candidate,
        'NEEDS_DECISION',
        `${match.targets.length} records in the target org match. Choose which one to use.`,
        match.targets.map(({ Id }) => Id),
        match.matchedBy,
      );
      return;
    }
    const targetKey = to15(target.Id);
    const isTaken = !linksOnly && isTakenByOther(targetKey, candidate);
    const claimCount = (claims.picked.get(targetKey) ?? 0) + (claims.decided.get(targetKey) ?? 0);
    // The one with the name goes to another record of this migration, which leaves only one to choose
    const isLeftWithOwn =
      conflict === 'otherRecord' &&
      !linksOnly &&
      match.targets.length === 1 &&
      (claimCount > 0 || isTaken) &&
      !!match.remembered &&
      isOwnRemembered(to15(match.remembered.Id), candidate);
    // What this run wrote itself by now is not what an earlier migration says
    if (conflict && !isLeftWithOwn && !(conflict === 'writtenForOther' && isTaken)) {
      settleHistoryConflict(candidate, match, conflict);
      return;
    }
    const rememberedKey = getRememberedKey(match);
    const isRemembered = rememberedKey === targetKey;
    const isUncertain = match.canRepeat || match.matchedBy === PREVIOUS_MIGRATION;
    const isRememberedForOther = isUncertain && (claims.remembered.get(targetKey) ?? 0) > (isRemembered ? 1 : 0);
    // No other record can have the same Id, so one that only has the same name does not make this a question
    const isSameId =
      match.matchedBy === SAME_ID &&
      !isTaken &&
      (claims.pickedForCertain.get(targetKey) ?? 0) <= 1 &&
      !claims.decided.get(targetKey) &&
      (claims.remembered.get(targetKey) ?? 0) <= (isRemembered ? 1 : 0) &&
      (!match.remembered || isRemembered);
    const isContested = !linksOnly && !isSameId && (isLeftWithOwn || claimCount > 1 || isTaken || isRememberedForOther);
    if (isContested && !(isRemembered && isOwnRemembered(targetKey, candidate, match.isChosen))) {
      if (match.remembered && !isRemembered && isOwnRemembered(to15(match.remembered.Id), candidate)) {
        claims.taken.set(to15(match.remembered.Id), candidate.row.sourceId);
        bound.push({ candidate, targetId: match.remembered.Id, matchedBy: PREVIOUS_MIGRATION, linkOnly: false });
        return;
      }
      // Several source records found the same target record. Writing them all would leave only the last one's
      // values, so none of them is written until the user says which one it is.
      // One the history knows already has a record, so for that one creating another is not an answer.
      if (ambiguousRule === 'createNew' && !isRemembered) {
        output.push(hiddenMatch ? askAboutHidden(candidate.row, hiddenMatch) : toInsertItem(context, objectPlan, candidate));
      } else if (ambiguousRule === 'skip') {
        settle(candidate, {
          state: 'skipped',
          error: { code: 'SHARED_MATCH', message: 'Another record in this migration matched the same target record' },
        });
      } else {
        askUser(
          candidate,
          'SHARED_MATCH',
          'Several records in this migration match the same target record. Choose the one that updates it.',
          [target.Id],
          match.matchedBy,
        );
      }
      return;
    }
    if (!linksOnly) {
      claims.taken.set(targetKey, candidate.row.sourceId);
    }
    bound.push({ candidate, targetId: target.Id, matchedBy: match.matchedBy, linkOnly: linksOnly });
  });

  const updates = bound.filter(({ linkOnly }) => !linkOnly).map((item) => ({ ...item, candidate: asExisting(item.candidate) }));
  const links = bound.filter(({ linkOnly }) => linkOnly);
  const updateFields = Array.from(new Set(updates.flatMap(({ candidate }) => Object.keys(candidate.payload)))).filter(
    (fieldName) => writable.get(fieldName)?.updateable,
  );
  const fixedParents = updates.length ? objectPlan.fields.filter(isFixedParent) : [];
  // A matched record was just read, one the user chose may be gone by now
  const isChosen = ({ row }: Candidate) => !!row.decision || isBoundByUpdate(row);
  const toCheck = [...updates, ...links.filter(({ candidate }) => isChosen(candidate))];
  const currentValues = toCheck.length
    ? await fetchCurrentValues(
        context,
        sobject,
        toCheck.map(({ targetId }) => targetId),
        [...updateFields, ...fixedParents.map(({ target }) => target)],
      )
    : new Map<string, SfRecord>();
  const mayBeHidden = toCheck.some(({ targetId }) => !currentValues.has(to15(targetId))) && !(await canSeeEveryRecord(context, sobject));
  const settleNotFound = (candidate: Candidate) => {
    if (mayBeHidden) {
      const message = 'You cannot see the matched record in the target org any more: it was deleted, or it is not shared with you.';
      output.push(askAboutHidden(candidate.row, { message }));
      return;
    }
    settle(candidate, {
      state: 'failed',
      error: { code: TARGET_NOT_FOUND_CODE, message: 'The matched record no longer exists in the target org' },
    });
  };

  links.forEach(({ candidate, targetId, matchedBy, isLostInsert }) => {
    if (isChosen(candidate) && !currentValues.has(to15(targetId))) {
      settleNotFound(candidate);
    } else if (isBoundByUpdate(candidate.row)) {
      // The settings only link by now, but an earlier update may have changed the record, which undo has to restore
      settle(candidate, { ...candidate.patch, state: 'updated', action: 'update', targetId, matchedBy, pendingPatch: [] });
    } else if (isLostInsert) {
      // The record this run created, as the user confirmed. Its values are not sent again: automation may have
      // changed them since. The lookups the insert left out still have to be filled in.
      settle(candidate, {
        ...candidate.patch,
        state: 'unchanged',
        action: 'none',
        targetId,
        matchedBy,
        pendingPatch: candidate.row.pendingPatch,
        writtenWith: candidate.row.writtenWith,
      });
    } else {
      settle(candidate, { state: 'linked', action: 'link', targetId, matchedBy, pendingPatch: [], error: undefined, blockedBy: undefined });
    }
  });

  updates.forEach(({ candidate, targetId, matchedBy }) => {
    const current = currentValues.get(to15(targetId));
    if (!current) {
      settleNotFound(candidate);
      return;
    }
    const keptParents = fixedParents
      .filter(({ target }) => candidate.payload[target] && !valuesEqual(candidate.payload[target], current[target], 'reference'))
      .map(({ source }) => parentKeptNote(source));
    const patch: RowPatch = { ...candidate.patch, droppedLookups: [...(candidate.patch.droppedLookups ?? []), ...keptParents] };
    const values: SfRecord = {};
    const before: SfRecord = {
      Id: current.Id,
      LastModifiedDate: current.LastModifiedDate,
      LastModifiedById: current.LastModifiedById,
    };
    Object.entries(adjustPayload(sobject, candidate.record, { ...candidate.payload })).forEach(([fieldName, value]) => {
      const field = writable.get(fieldName);
      if (field?.updateable && !valuesEqual(value, current[fieldName], field.type)) {
        values[fieldName] = value;
        before[fieldName] = current[fieldName] ?? null;
      }
    });
    if (!Object.keys(values).length) {
      // Lookups still waiting for their parent are compared, and written if needed, by the patch pass.
      // A record that still holds a before image was changed by an earlier update of this run, so undo has to restore it.
      const wasUpdated = !!candidate.row.beforeImages?.length;
      settle(candidate, {
        ...patch,
        state: wasUpdated ? 'updated' : 'unchanged',
        action: wasUpdated ? 'update' : 'none',
        targetId: current.Id,
        matchedBy,
      });
      return;
    }
    output.push({
      kind: 'update',
      row: candidate.row,
      // The Id comes last: nothing in the values may point the update at another record
      payload: { ...values, Id: current.Id },
      before,
      current: before,
      patch: { ...patch, action: 'update', targetId: current.Id, matchedBy },
      changeKeys: getChangeKeys(context, sobject, { payload: values, stableValues: candidate.stableValues, before }),
    });
  });
  return applyEarlierSkips(context, objectPlan, output);
}

export async function collectRows(context: Pick<EngineContext, 'ledger'>, filter: LedgerFilter) {
  const rows: LedgerRecord[] = [];
  await context.ledger.iterateRecords(filter, async (page) => {
    rows.push(...page);
  });
  return rows;
}

/** The same record would only fail the same way again, and it has nothing to restore */
export const isTargetGone = ({ state, error }: LedgerRecord) => state === 'failed' && error?.code === TARGET_NOT_FOUND_CODE;

/** A record as the next start sees it: one whose target record is gone is matched again. Anything else is as it is. */
export const asRetried = (row: LedgerRecord): LedgerRecord =>
  isTargetGone(row) ? { ...row, targetId: null, decision: undefined, decisionPlan: undefined, beforeImages: undefined } : row;

/** Hands the records of one object to `onGroup` in the order they were staged, 200 at a time */
export async function forEachStagedGroup(
  context: EngineContext,
  sobject: string,
  states: RecordState[],
  onGroup: (rows: LedgerRecord[], staged: Map<string, SfRecord>) => Promise<void>,
) {
  const { staging } = context;
  for (const chunk of await staging.listChunks('source', sobject)) {
    checkpoint(context);
    const rows = (await collectRows(context, { sobject, chunk, states })).map(asRetried);
    if (!rows.length) {
      continue;
    }
    const records = await staging.readChunk('source', sobject, chunk);
    const staged = new Map(rows.map((row) => [row.sourceId, records[row.row]]));
    for (let i = 0; i < rows.length; i += PREPARE_GROUP_SIZE) {
      checkpoint(context);
      await onGroup(rows.slice(i, i + PREPARE_GROUP_SIZE), staged);
    }
  }
}

export async function addTargetClaims(
  context: EngineContext,
  objectPlan: ObjectPlan,
  rows: LedgerRecord[],
  staged: Map<string, SfRecord>,
  claims: TargetClaims,
  predicted?: PredictedBindings,
): Promise<void> {
  const { decided, picks, creates, decidedKeys } = await pickTargets(context, objectPlan, rows, staged, predicted);
  decided.forEach(({ targetId, linkOnly }) => !linkOnly && increment(claims.decided, to15(targetId)));
  picks.forEach(({ target, match, conflict }) => {
    if (target && !conflict) {
      increment(claims.picked, to15(target.Id));
      if (!match.canRepeat && match.matchedBy !== PREVIOUS_MIGRATION) {
        increment(claims.pickedForCertain, to15(target.Id));
      }
      if (match.matchedBy === SAME_ID) {
        increment(claims.pickedBySameId, to15(target.Id));
      }
    }
    const rememberedKey = getRememberedKey(match);
    if (rememberedKey) {
      increment(claims.remembered, rememberedKey);
      if (match.isChosen) {
        increment(claims.chosen, rememberedKey);
      }
    }
  });
  [...creates.flatMap(({ keys }) => keys), ...decidedKeys].forEach((key) => increment(claims.keys, key));
}

/** Works out who writes to which target record over every unsettled record, before the first one is written */
export async function collectTargetClaims(
  context: EngineContext,
  objectPlan: ObjectPlan,
  states: RecordState[] = UNSETTLED_STATES,
  predicted?: PredictedBindings,
): Promise<TargetClaims> {
  const { ledger } = context;
  const { sobject, settings } = objectPlan;
  const claims = createClaims();
  await ledger.iterateRecords({ sobject, states: ['created', 'updated', 'unchanged'] }, async (rows) => {
    rows.forEach(({ sourceId, targetId }) => targetId && claims.taken.set(to15(targetId), sourceId));
  });
  const total = await ledger.countRecords({ sobject, states });
  if (total < 2) {
    return claims;
  }
  if (settings.writeMode === 'create' || settings.writeMode === 'useExisting') {
    // Nothing is matched, so only the records the user pointed at a target can meet on one
    await ledger.iterateRecords({ sobject, states }, async (rows) => {
      rows.map(asRetried).forEach(({ decision }) => decision?.kind === 'target' && increment(claims.decided, to15(decision.targetId)));
    });
    return claims;
  }
  let done = 0;
  await forEachStagedGroup(context, sobject, states, async (rows, staged) => {
    await addTargetClaims(context, objectPlan, rows, staged, claims, predicted);
    done += rows.length;
    context.progress({ step: 'match', sobject, done, total, message: 'Checking which records already exist' });
  });
  return claims;
}
