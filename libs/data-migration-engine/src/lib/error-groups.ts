import type { Ledger, RecordError } from './types';

const MAX_SAMPLES = 5;

export interface ErrorGroup {
  key: string;
  sobject: string;
  code: string;
  /** The message of the first record. The others differ only in Ids, numbers and quoted values. */
  message: string;
  fields: string[];
  count: number;
  /** Source Ids of a few of the records */
  samples: string[];
  /** The record itself was written; filling in its lookups afterwards was rejected */
  isLookupUpdate: boolean;
  /** Held back by another record of the migration, so it is fixed by fixing that one */
  isBlocked: boolean;
}

/** The code of records held back by another record. One held back by a lookup that was not found has its own cause. */
export const BLOCKED_CODE = 'BLOCKED';

function normalizeMessage(message: string) {
  return message
    .replace(/\b[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?\b/g, (token) => (/\d/.test(token) ? '#' : token))
    .replace(/"[^"]*"|'[^']*'/g, '#')
    .replace(/\d+/g, '#');
}

/** The `key` of the group an error belongs to */
export function getErrorGroupKey(sobject: string, { code, message, fields = [] }: RecordError, isLookupUpdate: boolean): string {
  return JSON.stringify([sobject, code, normalizeMessage(message), fields, isLookupUpdate]);
}

/** Failures with the same cause, most frequent first, so one fix can be made for all of them */
export async function groupErrors(ledger: Ledger): Promise<ErrorGroup[]> {
  const groups = new Map<string, ErrorGroup>();
  const add = (sobject: string, sourceId: string, error: RecordError, isLookupUpdate: boolean) => {
    const { code, message, fields = [] } = error;
    const key = getErrorGroupKey(sobject, error, isLookupUpdate);
    const group = groups.get(key) ?? {
      key,
      sobject,
      code,
      message,
      fields,
      count: 0,
      samples: [],
      isLookupUpdate,
      isBlocked: code === BLOCKED_CODE,
    };
    group.count++;
    if (group.samples.length < MAX_SAMPLES) {
      group.samples.push(sourceId);
    }
    groups.set(key, group);
  };
  await ledger.iterateRecords({ states: ['failed', 'blocked', 'undoFailed'] }, async (rows) => {
    rows.forEach(({ sobject, sourceId, error }) => add(sobject, sourceId, error ?? { code: 'UNKNOWN', message: 'Unknown error' }, false));
  });
  await ledger.iterateRecords({ states: ['created', 'updated', 'unchanged'] }, async (rows) => {
    rows.forEach(({ sobject, sourceId, patchError }) => patchError && add(sobject, sourceId, patchError, true));
  });
  return Array.from(groups.values()).sort((groupA, groupB) => groupB.count - groupA.count);
}
