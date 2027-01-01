import { firstError } from './batches';
import { type EngineContext, getDescribe } from './context';
import type { WrittenRecord } from './edit-check';
import { fetchCurrentValues } from './match';
import { queryIn } from './resolve';
import { getKeyPrefix, quoteSoqlValue, to15 } from './soql';
import type { CollectionResult, RecordError, SfRecord } from './types';

const INACTIVE_OWNER_CODE = 'INACTIVE_OWNER_OR_USER';
const LOST_LOOKUP_CODES = new Set(['INVALID_CROSS_REFERENCE_KEY', 'ENTITY_IS_DELETED', 'INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY']);

interface RestoreItem {
  row: WrittenRecord;
  payload: SfRecord;
}

const hasValues = (payload: SfRecord) => Object.keys(payload).length > 1;

/** The lookups that point at a record that is not there any more, by source record */
async function findLostLookups(context: EngineContext, sobject: string, items: RestoreItem[]): Promise<Map<string, string[]>> {
  const lookups = (context.targetDescribes[sobject]?.fields ?? []).filter(({ type }) => type === 'reference');
  const idsByObject = new Map<string, Set<string>>();
  const objects = new Map<string, string>();
  for (const { name, referenceTo } of lookups) {
    const prefixes = new Set(items.flatMap(({ payload }) => (payload[name] ? [getKeyPrefix(payload[name])] : [])));
    for (const referenced of prefixes.size ? (referenceTo ?? []) : []) {
      const keyPrefix = (await getDescribe(context, 'target', referenced))?.keyPrefix;
      if (keyPrefix && prefixes.has(keyPrefix)) {
        objects.set(keyPrefix, referenced);
      }
    }
  }
  const getObject = (value: unknown) => (value ? objects.get(getKeyPrefix(String(value))) : undefined);
  items.forEach(({ payload }) =>
    lookups.forEach(({ name }) => {
      const referenced = getObject(payload[name]);
      if (referenced) {
        idsByObject.set(referenced, (idsByObject.get(referenced) ?? new Set()).add(payload[name]));
      }
    }),
  );
  const existing = new Set<string>();
  for (const [referenced, ids] of idsByObject) {
    (await fetchCurrentValues(context, referenced, Array.from(ids), [])).forEach((_, id) => existing.add(id));
  }
  return new Map(
    items.map(({ row, payload }) => [
      row.sourceId,
      lookups.flatMap(({ name }) => (getObject(payload[name]) && !existing.has(to15(payload[name])) ? [name] : [])),
    ]),
  );
}

/**
 * Salesforce refuses a whole record when one lookup cannot get its previous value back: the owner is inactive by now, or
 * the record it pointed at is gone. Everything else is put back, so only that lookup is left to report. Resolves to the
 * errors by source record. Records that were refused for any other reason are not in it.
 */
export async function restoreWithoutLookups(
  context: EngineContext,
  sobject: string,
  items: RestoreItem[],
  results: (CollectionResult | undefined)[],
  send: (records: SfRecord[]) => Promise<(CollectionResult | undefined)[]>,
): Promise<Map<string, RecordError>> {
  const output = new Map<string, RecordError>();
  const reasons = new Map<string, { fieldName: string; reason: string; error: RecordError }[]>();
  const getLabel = (fieldName: string) =>
    context.targetDescribes[sobject]?.fields.find(({ name }) => name === fieldName)?.label ?? fieldName;
  const report = ({ row }: RestoreItem) => {
    const found = reasons.get(row.sourceId) ?? [];
    output.set(row.sourceId, {
      code: found[0].error.code,
      message: `Not restored: ${found.map(({ fieldName, reason }) => `${getLabel(fieldName)} (${reason})`).join(', ')}. The other fields have their previous values.`,
    });
  };

  let refused = items.flatMap((item, i) => {
    const result = results[i];
    return result && !result.success ? [{ item, error: firstError(result) }] : [];
  });
  // Each pass leaves out at least one field, and Salesforce names one problem at a time
  while (refused.length) {
    const byOwner = refused.filter(({ item, error }) => error.code === INACTIVE_OWNER_CODE && item.payload.OwnerId);
    const byLookup = refused.filter(({ error }) => LOST_LOOKUP_CODES.has(error.code));
    const owners = byOwner.length
      ? await queryIn(
          context.target,
          'User',
          ['Name'],
          'Id',
          byOwner.map(({ item }) => quoteSoqlValue(item.payload.OwnerId)),
          context.signal,
        )
      : [];
    const names = new Map(owners.map(({ Id, Name }) => [to15(Id), Name]));
    const lostLookups = byLookup.length
      ? await findLostLookups(
          context,
          sobject,
          byLookup.map(({ item }) => item),
        )
      : new Map<string, string[]>();
    const next: RestoreItem[] = [];
    for (const { item, error } of [...byOwner, ...byLookup]) {
      const { row, payload } = item;
      const isOwner = error.code === INACTIVE_OWNER_CODE;
      const fieldNames = isOwner ? ['OwnerId'] : (lostLookups.get(row.sourceId) ?? []);
      if (!fieldNames.length) {
        continue;
      }
      const reason = isOwner
        ? `${names.get(to15(payload.OwnerId)) ?? payload.OwnerId} is inactive in the target org`
        : 'the record it pointed at was deleted, or is not shared with you';
      reasons.set(row.sourceId, [...(reasons.get(row.sourceId) ?? []), ...fieldNames.map((fieldName) => ({ fieldName, reason, error }))]);
      const remaining = Object.fromEntries(Object.entries(payload).filter(([fieldName]) => !fieldNames.includes(fieldName)));
      const reduced = { row, payload: remaining };
      if (hasValues(remaining)) {
        next.push(reduced);
      } else {
        report(reduced);
      }
    }
    const sent = next.length ? await send(next.map(({ payload }) => payload)) : [];
    refused = next.flatMap((item, i) => {
      const result = sent[i];
      if (result?.success) {
        report(item);
        return [];
      }
      return result ? [{ item, error: firstError(result) }] : [];
    });
  }
  return output;
}
