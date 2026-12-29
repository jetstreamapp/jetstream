import type { Ledger, RecordError, RecordState } from './types';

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
  /** How many of them a retry cannot change, because what holds them back waits for the user or was left out */
  waitingCount?: number;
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

/** A record in one of these is not written by a retry, so neither is what it holds back */
const NOT_RETRIED_STATES: RecordState[] = ['unknown', 'needsDecision', 'skipped'];

/** Blocked records that stay blocked in a retry: following what holds them back ends at something a retry leaves alone */
async function findWaiting(ledger: Ledger): Promise<Set<string>> {
  const blockers = new Map<string, string>();
  await ledger.iterateRecords({ states: ['blocked'] }, async (rows) => {
    rows.forEach(({ sourceId, blockedBy }) => blockedBy && blockers.set(sourceId, blockedBy));
  });
  const findRoot = (sourceId: string) => {
    const seen = new Set<string>();
    let current = sourceId;
    while (blockers.has(current) && !seen.has(current)) {
      seen.add(current);
      current = blockers.get(current) as string;
    }
    return current;
  };
  const roots = new Map(Array.from(blockers.keys()).map((sourceId) => [sourceId, findRoot(sourceId)]));
  const rootIds = Array.from(new Set(roots.values()));
  const [records, references] = [await ledger.getRecords(rootIds), await ledger.getReferences(rootIds)];
  const notRetried = new Set(
    rootIds.filter((_, i) => {
      const record = records[i];
      return record ? NOT_RETRIED_STATES.includes(record.state) : !!references[i] && references[i]?.state !== 'resolved';
    }),
  );
  return new Set(Array.from(roots).flatMap(([sourceId, root]) => (notRetried.has(root) ? [sourceId] : [])));
}

/** Failures with the same cause, most frequent first, so one fix can be made for all of them */
export async function groupErrors(ledger: Ledger): Promise<ErrorGroup[]> {
  const groups = new Map<string, ErrorGroup>();
  const waiting = await findWaiting(ledger);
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
    if (waiting.has(sourceId)) {
      group.waitingCount = (group.waitingCount ?? 0) + 1;
    }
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
