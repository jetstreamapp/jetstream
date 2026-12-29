import type { EngineContext } from './context';
import { pickTargetFields } from './context';
import { queryWide } from './extract';
import { queryIn } from './resolve';
import { formatSoqlValue, getKeyPrefix, hasValidIdSuffix, looksLikeId, normalizeMatchValue, quoteIds, quoteSoqlValue, to15 } from './soql';
import { isAssumedId } from './transform';
import type { CompiledPlan, IdMapEntry, ObjectPlan, SfRecord } from './types';
import { canSeeEveryRecord } from './visibility';

/** A second condition is only worth adding while it stays short */
const MAX_EXTRA_FILTER_VALUES = 50;
const MAX_EXTRA_FILTER_LENGTH = 1500;

export interface MatchCandidates {
  targets: SfRecord[];
  matchedBy: string;
  /** What an earlier migration made of the record, when another match key found `targets`. It settles a match that is not clear. */
  remembered?: SfRecord;
  /** The match key can have the same value in unrelated records, a name for example */
  canRepeat?: boolean;
  /** Those of `targets` (15 characters) that an earlier migration wrote for other source records, and not for this one */
  writtenForOthers?: Set<string>;
  /** The user chose before to only link this record to it */
  isStandingLink?: boolean;
  /** The user chose it before for this record, or had it inserted */
  isChosen?: boolean;
}

export interface MatchInput {
  sourceId: string;
  /** The values about to be written, keyed by target field name */
  payload: SfRecord;
  /** The staged record, for match fields that are not copied */
  record: SfRecord;
}

export interface HiddenMatch {
  /** The match key that points at it. Left out for a record that was there when it was matched. */
  matchedBy?: string;
  message: string;
}

export interface MatchOutput {
  matches: Map<string, MatchCandidates>;
  /** What each record without a match is identified by, one entry per match key. Equal entries are duplicates. */
  incomingKeys: Map<string, string[]>;
  /** Records that may have a target record the user cannot see, with the reason to think so. Never inserted unasked. */
  hidden: Map<string, HiddenMatch>;
}

/**
 * Whether an Id can be one the source org gave to a record of this object. Rows added to a package by hand have
 * made-up Ids, which may be used for something else in the next package.
 */
export function isSourceRecordId({ keyPrefixes }: Pick<CompiledPlan, 'keyPrefixes'>, sobject: string, sourceId: string): boolean {
  if (!looksLikeId(sourceId) || (sourceId.length === 18 && !hasValidIdSuffix(sourceId))) {
    return false;
  }
  return !Object.values(keyPrefixes).includes(sobject) || keyPrefixes[getKeyPrefix(sourceId)] === sobject;
}

export const PREVIOUS_MIGRATION = 'Previous migration';

export const SAME_ID = 'Same Id';

const HIDDEN_REMEMBERED =
  'This record was migrated before, but you cannot see that record in the target org any more: it was deleted, or it is not shared with you.';
const HIDDEN_SAME_ID = 'You cannot see a record with the same Id in the target org: there is none, or it is not shared with you.';

/** What earlier migrations between the two orgs remembered about these records, whether or not that still exists */
export async function getRemembered(
  { idMap, sourceOrgId, targetInfo, plan }: Pick<EngineContext, 'idMap' | 'sourceOrgId' | 'targetInfo' | 'plan'>,
  sobject: string,
  sourceIds: string[],
): Promise<(IdMapEntry | undefined)[]> {
  if (!idMap || !sourceOrgId || !sourceIds.length) {
    return sourceIds.map(() => undefined);
  }
  const entries = await idMap.getEntries(sourceOrgId, targetInfo.orgId, sourceIds);
  return entries.map((entry, i) => (isSourceRecordId(plan, sobject, sourceIds[i]) ? entry : undefined));
}

/** Finds out which other source records the matches belong to. A value that cannot repeat settles that by itself. */
async function addOwners(
  { idMap, sourceOrgId, targetInfo, plan }: EngineContext,
  sobject: string,
  matches: Map<string, MatchCandidates>,
): Promise<void> {
  const uncertain = Array.from(matches).filter(([, { canRepeat, matchedBy }]) => canRepeat || matchedBy === PREVIOUS_MIGRATION);
  if (!idMap || !sourceOrgId || !uncertain.length) {
    return;
  }
  const targetIds = Array.from(new Set(uncertain.flatMap(([, { targets }]) => targets.map(({ Id }) => Id as string))));
  const owners = new Map<string, (IdMapEntry & { sourceId: string })[]>();
  (await idMap.getSources(sourceOrgId, targetInfo.orgId, targetIds))
    .filter(({ sourceId }) => isSourceRecordId(plan, sobject, sourceId))
    .forEach((owner) => {
      const key = to15(owner.targetId);
      owners.set(key, [...(owners.get(key) ?? []), owner]);
    });
  uncertain.forEach(([sourceId, match]) => {
    // One that is only a match, after an update of it was undone for example, does not make the record its own
    const isSelf = (owner: IdMapEntry & { sourceId: string }) =>
      to15(owner.sourceId) === to15(sourceId) && (owner.isWritten !== false || !!owner.isLinked || !!owner.isChosen);
    const targetKeys = match.targets.map(({ Id }) => to15(Id));
    match.writtenForOthers = new Set(
      targetKeys.filter((key) => {
        const known = owners.get(key) ?? [];
        // One that is not known to be written may be, so that counts as well
        return known.some(({ isWritten }) => isWritten !== false) && !known.some(isSelf);
      }),
    );
  });
}

/**
 * What the user chose for a record in an earlier migration stands, so the same question is not asked again. One that was
 * only linked stays linked. For one the user chose or had inserted, that record counts for more than a name or the
 * same Id, but not for more than a value that cannot repeat: writing that value to a second record would be refused.
 */
async function applyStandingChoices(context: EngineContext, sobject: string, { matches, hidden }: MatchOutput): Promise<void> {
  const found = Array.from(matches);
  const entries = await getRemembered(
    context,
    sobject,
    found.map(([sourceId]) => sourceId),
  );
  found.forEach(([sourceId, match], i) => {
    const entry = entries[i];
    if (!entry?.isLinked && !entry?.isChosen) {
      return;
    }
    const { targets, remembered, matchedBy, canRepeat } = match;
    const isEntry = ({ Id }: SfRecord) => to15(Id) === to15(entry.targetId);
    const chosen = [...targets, ...(remembered ? [remembered] : [])].find(isEntry);
    if (entry.isLinked && chosen) {
      matches.set(sourceId, { ...match, targets: [chosen], isStandingLink: true });
      return;
    }
    if (!canRepeat && matchedBy !== SAME_ID && matchedBy !== PREVIOUS_MIGRATION) {
      return;
    }
    if (chosen) {
      matches.set(sourceId, { targets: [chosen], matchedBy: PREVIOUS_MIGRATION, remembered: chosen, isChosen: true });
    } else if (hidden.get(sourceId)?.matchedBy === PREVIOUS_MIGRATION) {
      // It may still exist, so what was found instead is a question
      matches.set(sourceId, { ...match, canRepeat: true });
    }
  });
}

/**
 * Finds the existing target records for a batch of source records, trying each of the object's match keys in order.
 * A record that gets no entry in `matches` has no match. Field keys are compared on the values about to be written,
 * so a key may include lookups: they have been rewritten to target Ids by then. A field that is not copied is
 * compared on its source value.
 */
export async function findMatches(context: EngineContext, objectPlan: ObjectPlan, inputs: MatchInput[]): Promise<MatchOutput> {
  const matches = new Map<string, MatchCandidates>();
  const incomingKeys = new Map<string, string[]>();
  const hidden: MatchOutput['hidden'] = new Map();
  const { target, signal } = context;
  const { sobject, settings } = objectPlan;
  const dateFields = pickTargetFields(context, sobject, ['LastModifiedDate', 'CreatedDate']);

  const matchById = async (
    todo: MatchInput[],
    getTargetId: (input: MatchInput, index: number) => string | undefined,
    matchedBy: string,
    message: string,
  ) => {
    const targetIds = todo.map(getTargetId);
    const found = await queryIn(
      target,
      sobject,
      dateFields,
      'Id',
      targetIds.filter((targetId): targetId is string => !!targetId).map((targetId) => quoteSoqlValue(targetId)),
      signal,
    );
    const byId = new Map(found.map((record) => [to15(record.Id), record]));
    const mayBeHidden = targetIds.some((targetId) => targetId && !byId.has(to15(targetId))) && !(await canSeeEveryRecord(context, sobject));
    todo.forEach(({ sourceId }, i) => {
      const targetId = targetIds[i];
      const match = targetId ? byId.get(to15(targetId)) : undefined;
      if (match) {
        matches.set(sourceId, { targets: [match], matchedBy });
      } else if (targetId && mayBeHidden) {
        // What was migrated before most likely exists, whatever the order of the match keys
        const isRemembered = hidden.get(sourceId)?.matchedBy === PREVIOUS_MIGRATION;
        hidden.set(sourceId, (isRemembered && hidden.get(sourceId)) || { matchedBy, message });
      }
    });
  };

  const getRememberedIds = async (todo: MatchInput[], { writtenOnly }: { writtenOnly?: boolean }) =>
    (
      await getRemembered(
        context,
        sobject,
        todo.map(({ sourceId }) => sourceId),
      )
    ).map((entry) => (entry && (entry.isWritten || !writtenOnly) ? entry.targetId : undefined));

  /** For records another match key found, what they became before. Read from the target only when that is another record. */
  const addRemembered = async (matchKey: { writtenOnly?: boolean }) => {
    const found = inputs.flatMap((input) => {
      const match = matches.get(input.sourceId);
      return match && match.matchedBy !== PREVIOUS_MIGRATION ? [{ input, match }] : [];
    });
    const rememberedIds = await getRememberedIds(
      found.map(({ input }) => input),
      matchKey,
    );
    const elsewhere: { sourceId: string; match: MatchCandidates; targetId: string }[] = [];
    found.forEach(({ input: { sourceId }, match }, i) => {
      const targetId = rememberedIds[i];
      if (targetId) {
        match.remembered = match.targets.find(({ Id }) => to15(Id) === to15(targetId));
        if (!match.remembered) {
          elsewhere.push({ sourceId, match, targetId });
        }
      }
    });
    const records = await queryIn(
      target,
      sobject,
      dateFields,
      'Id',
      elsewhere.map(({ targetId }) => quoteSoqlValue(targetId)),
      signal,
    );
    const byId = new Map(records.map((record) => [to15(record.Id), record]));
    const mayBeHidden = elsewhere.some(({ targetId }) => !byId.has(to15(targetId))) && !(await canSeeEveryRecord(context, sobject));
    elsewhere.forEach(({ sourceId, match, targetId }) => {
      match.remembered = byId.get(to15(targetId));
      if (!match.remembered && mayBeHidden) {
        hidden.set(sourceId, { matchedBy: PREVIOUS_MIGRATION, message: HIDDEN_REMEMBERED });
      }
    });
  };

  for (const [keyIndex, matchKey] of settings.matchKeys.entries()) {
    const todo = inputs.filter(({ sourceId }) => !matches.has(sourceId));
    if (!todo.length) {
      break;
    }
    if (matchKey.kind === 'sameId') {
      // Rows added to a package by hand have made-up Ids, and one of those makes Salesforce refuse the whole query
      const keyPrefix = context.targetDescribes[sobject]?.keyPrefix;
      const canExist = (id: string) => looksLikeId(id) && (!keyPrefix || getKeyPrefix(id) === keyPrefix);
      await matchById(todo, ({ sourceId }) => (canExist(sourceId) ? sourceId : undefined), SAME_ID, HIDDEN_SAME_ID);
      continue;
    }
    if (matchKey.kind === 'previousRun') {
      // A refreshed sandbox no longer has the records a previous run created, so every remembered Id is checked
      const remembered = await getRememberedIds(todo, matchKey);
      await matchById(todo, (_, i) => remembered[i], PREVIOUS_MIGRATION, HIDDEN_REMEMBERED);
      continue;
    }

    const parts = matchKey.fields.map((source) => {
      const targetField = settings.fieldMap[source] ?? source;
      return {
        source,
        target: targetField,
        type: context.targetDescribes[sobject]?.fields.find(({ name }) => name === targetField)?.type ?? 'string',
        isCopied:
          objectPlan.fields.some((field) => field.target === targetField) ||
          objectPlan.constants.some((constant) => constant.target === targetField),
      };
    });
    const canRepeat = !parts.some(({ target: targetField }) =>
      context.targetDescribes[sobject]?.fields.some(({ name, unique, externalId }) => name === targetField && (unique || externalId)),
    );
    const getKey = (getValue: (part: (typeof parts)[number]) => unknown) => {
      const values = parts.map((part) => {
        const value = getValue(part);
        return part.type === 'reference' && value && !isAssumedId(value) ? to15(String(value)) : normalizeMatchValue(value);
      });
      return values.some((value) => value === null) ? null : values.join('\u0001');
    };
    const getInputValue = ({ payload, record }: MatchInput, { source, target: targetField, isCopied }: (typeof parts)[number]) =>
      isCopied ? payload[targetField] : record[source];

    const keyed = todo
      .map((input) => ({ input, key: getKey((part) => getInputValue(input, part)) }))
      .filter((item): item is { input: MatchInput; key: string } => item.key !== null);
    keyed.forEach(({ input: { sourceId }, key }) =>
      incomingKeys.set(sourceId, [...(incomingKeys.get(sourceId) ?? []), `${keyIndex}\u0002${key}`]),
    );
    // A lookup to a record that does not exist yet cannot be the lookup of a record that does
    const findable = keyed.filter(({ input }) => !parts.some((part) => isAssumedId(getInputValue(input, part))));
    if (!findable.length) {
      continue;
    }

    // Filtering on the field with the most different values keeps the number of records read down
    const filters = parts
      .map((part) => ({
        ...part,
        values: Array.from(
          new Set(
            findable.map(({ input }) => formatSoqlValue(part.type, getInputValue(input, part))).filter((value): value is string => !!value),
          ),
        ),
      }))
      .sort((filterA, filterB) => filterB.values.length - filterA.values.length);
    if (filters.some(({ values }) => !values.length)) {
      // Nothing in this batch can be compared on one of the fields (text where the target has a number)
      continue;
    }
    const [mainFilter, ...otherFilters] = filters;
    const extraWhere = otherFilters
      .filter(({ values }) => values.length <= MAX_EXTRA_FILTER_VALUES && values.join(', ').length <= MAX_EXTRA_FILTER_LENGTH)
      .slice(0, 2)
      .map(({ target: targetField, values }) => ` AND ${targetField} IN (${values.join(', ')})`)
      .join('');
    const targetsByKey = new Map<string, SfRecord[]>();
    const found = await queryIn(
      target,
      sobject,
      [...parts.map((part) => part.target), ...dateFields],
      mainFilter.target,
      mainFilter.values,
      signal,
      extraWhere,
    );
    found.forEach((record) => {
      const key = getKey((part) => record[part.target]);
      if (key) {
        targetsByKey.set(key, [...(targetsByKey.get(key) ?? []), record]);
      }
    });
    findable.forEach(({ input, key }) => {
      const targets = targetsByKey.get(key);
      if (targets?.length) {
        matches.set(input.sourceId, { targets, matchedBy: matchKey.fields.join(' + '), canRepeat: canRepeat || targets.length > 1 });
      }
    });
  }
  const historyKey = settings.matchKeys.find((matchKey) => matchKey.kind === 'previousRun');
  if (historyKey) {
    await addRemembered(historyKey);
  }
  await applyStandingChoices(context, sobject, { matches, incomingKeys, hidden });
  await addOwners(context, sobject, matches);
  return { matches, incomingKeys, hidden };
}

/** The current values of target records, for the fields about to be written. Used to skip unchanged records and for undo. */
export async function fetchCurrentValues(
  context: EngineContext,
  sobject: string,
  targetIds: string[],
  fields: string[],
): Promise<Map<string, SfRecord>> {
  const output = new Map<string, SfRecord>();
  const ids = Array.from(new Set(targetIds));
  for (let i = 0; i < ids.length; i += 200) {
    await queryWide(
      context.target,
      sobject,
      ['Id', ...pickTargetFields(context, sobject, ['CreatedDate', 'LastModifiedDate', 'LastModifiedById', ...fields])],
      `WHERE Id IN (${quoteIds(ids.slice(i, i + 200))})`,
      async (records) => {
        records.forEach((record) => output.set(to15(record.Id), record));
      },
      { signal: context.signal },
    );
  }
  return output;
}
