import type { EngineContext } from './context';
import { pickTargetFields } from './context';
import { queryWide } from './extract';
import { queryIn } from './resolve';
import { formatSoqlValue, getKeyPrefix, looksLikeId, normalizeMatchValue, quoteIds, quoteSoqlValue, to15 } from './soql';
import { isAssumedId } from './transform';
import type { ObjectPlan, SfRecord } from './types';

/** A second condition is only worth adding while it stays short */
const MAX_EXTRA_FILTER_VALUES = 50;
const MAX_EXTRA_FILTER_LENGTH = 1500;

export interface MatchCandidates {
  targets: SfRecord[];
  matchedBy: string;
}

export interface MatchInput {
  sourceId: string;
  /** The values about to be written, keyed by target field name */
  payload: SfRecord;
  /** The staged record, for match fields that are not copied */
  record: SfRecord;
}

export interface MatchOutput {
  matches: Map<string, MatchCandidates>;
  /** What each record without a match is identified by, one entry per match key. Equal entries are duplicates. */
  incomingKeys: Map<string, string[]>;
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
  const { target, signal } = context;
  const { sobject, settings } = objectPlan;
  const dateFields = pickTargetFields(context, sobject, ['LastModifiedDate', 'CreatedDate']);

  const matchById = async (
    todo: MatchInput[],
    getTargetId: (input: MatchInput, index: number) => string | undefined,
    matchedBy: string,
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
    todo.forEach(({ sourceId }, i) => {
      const targetId = targetIds[i];
      const match = targetId ? byId.get(to15(targetId)) : undefined;
      if (match) {
        matches.set(sourceId, { targets: [match], matchedBy });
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
      await matchById(todo, ({ sourceId }) => (canExist(sourceId) ? sourceId : undefined), 'Same Id');
      continue;
    }
    if (matchKey.kind === 'previousRun') {
      if (context.idMap && context.sourceOrgId) {
        // A refreshed sandbox no longer has the records a previous run created, so every remembered Id is checked
        const remembered = await context.idMap.get(
          context.sourceOrgId,
          context.targetInfo.orgId,
          todo.map(({ sourceId }) => sourceId),
        );
        await matchById(todo, (_, i) => remembered[i], 'Previous migration');
      }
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
        matches.set(input.sourceId, { targets, matchedBy: matchKey.fields.join(' + ') });
      }
    });
  }
  return { matches, incomingKeys };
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
      ['Id', ...pickTargetFields(context, sobject, ['LastModifiedDate', 'LastModifiedById', ...fields])],
      `WHERE Id IN (${quoteIds(ids.slice(i, i + 200))})`,
      async (records) => {
        records.forEach((record) => output.set(to15(record.Id), record));
      },
      { signal: context.signal },
    );
  }
  return output;
}
