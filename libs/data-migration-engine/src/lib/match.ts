import type { EngineContext } from './context';
import { queryWide } from './extract';
import { queryIn } from './resolve';
import { formatSoqlValue, normalizeMatchValue, quoteIds, quoteSoqlValue, to15 } from './soql';
import type { ObjectPlan, SfRecord } from './types';

export interface MatchCandidates {
  targets: SfRecord[];
  matchedBy: string;
}

export interface MatchInput {
  sourceId: string;
  /** The values about to be written, keyed by target field name */
  payload: SfRecord;
}

/**
 * Finds the existing target records for a batch of source records, trying each of the object's match keys in order.
 * A record that gets no entry in the result has no match. Field keys are compared on the values about to be written,
 * so a key may include lookups: they have been rewritten to target Ids by then.
 */
export async function findMatches(
  context: EngineContext,
  objectPlan: ObjectPlan,
  inputs: MatchInput[],
): Promise<Map<string, MatchCandidates>> {
  const output = new Map<string, MatchCandidates>();
  const { target, signal } = context;
  const { sobject, settings } = objectPlan;
  const remaining = () => inputs.filter(({ sourceId }) => !output.has(sourceId));

  for (const matchKey of settings.matchKeys) {
    const todo = remaining();
    if (!todo.length) {
      break;
    }
    if (matchKey.kind === 'sameId') {
      const found = await queryIn(
        target,
        sobject,
        ['LastModifiedDate', 'CreatedDate'],
        'Id',
        todo.map(({ sourceId }) => quoteSoqlValue(sourceId)),
        signal,
      );
      const byId = new Map(found.map((record) => [to15(record.Id), record]));
      todo.forEach(({ sourceId }) => {
        const match = byId.get(to15(sourceId));
        if (match) {
          output.set(sourceId, { targets: [match], matchedBy: 'Same Id' });
        }
      });
    } else if (matchKey.kind === 'previousRun') {
      if (!context.idMap || !context.sourceInfo) {
        continue;
      }
      const remembered = await context.idMap.get(
        context.sourceInfo.orgId,
        context.targetInfo.orgId,
        todo.map(({ sourceId }) => sourceId),
      );
      const targetIds = remembered.filter((targetId): targetId is string => !!targetId);
      if (!targetIds.length) {
        continue;
      }
      // A refreshed sandbox no longer has the records a previous run created, so every remembered Id is checked
      const found = await queryIn(
        target,
        sobject,
        ['LastModifiedDate', 'CreatedDate'],
        'Id',
        targetIds.map((targetId) => quoteSoqlValue(targetId)),
        signal,
      );
      const byId = new Map(found.map((record) => [to15(record.Id), record]));
      todo.forEach(({ sourceId }, i) => {
        const match = remembered[i] ? byId.get(to15(remembered[i] as string)) : undefined;
        if (match) {
          output.set(sourceId, { targets: [match], matchedBy: 'Previous migration' });
        }
      });
    } else {
      const targetFields = matchKey.fields.map((fieldName) => settings.fieldMap[fieldName] ?? fieldName);
      const fieldTypes = targetFields.map(
        (fieldName) => context.targetDescribes[sobject]?.fields.find(({ name }) => name === fieldName)?.type ?? 'string',
      );
      const getKey = (record: SfRecord) => {
        const parts = targetFields.map((fieldName, i) =>
          fieldTypes[i] === 'reference' && record[fieldName] ? to15(String(record[fieldName])) : normalizeMatchValue(record[fieldName]),
        );
        return parts.some((part) => part === null) ? null : parts.join('\u0001');
      };
      const keyed = todo.map((input) => ({ input, key: getKey(input.payload) })).filter(({ key }) => key !== null);
      const values = keyed
        .map(({ input }) => formatSoqlValue(fieldTypes[0], input.payload[targetFields[0]]))
        .filter((value): value is string => !!value);
      if (!values.length) {
        continue;
      }
      const targetsByKey = new Map<string, SfRecord[]>();
      (await queryIn(target, sobject, [...targetFields, 'LastModifiedDate', 'CreatedDate'], targetFields[0], values, signal)).forEach(
        (record) => {
          const key = getKey(record);
          if (key) {
            targetsByKey.set(key, [...(targetsByKey.get(key) ?? []), record]);
          }
        },
      );
      keyed.forEach(({ input, key }) => {
        const targets = targetsByKey.get(key as string);
        if (targets?.length) {
          output.set(input.sourceId, { targets, matchedBy: matchKey.fields.join(' + ') });
        }
      });
    }
  }
  return output;
}

/** The current values of target records, for the fields about to be written. Used to skip unchanged records and for undo. */
export async function fetchBeforeImages(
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
      ['Id', 'LastModifiedDate', ...fields],
      `WHERE Id IN (${quoteIds(ids.slice(i, i + 200))})`,
      async (records) => {
        records.forEach((record) => output.set(to15(record.Id), record));
      },
      { signal: context.signal },
    );
  }
  return output;
}
