import type { Ledger, LedgerFilter, LedgerRecord, RecordState } from '@jetstream/data-migration-engine';
import { BLOCKED_CODE, getErrorGroupKey } from '@jetstream/data-migration-engine';

/** Records that were not written or not undone. Records waiting for a decision have their own list. */
export const ERROR_STATES: RecordState[] = ['failed', 'blocked', 'undoFailed'];

export interface ErrorRow {
  record: LedgerRecord;
  /** The record itself was written, but a lookup to a record written later was rejected */
  isLookupUpdate: boolean;
}

/** Which records the list under the errors shows */
export type ErrorSelection =
  | { kind: 'all' }
  | { kind: 'blocked' }
  | { kind: 'group'; key: string; sobject: string; isLookupUpdate: boolean };

type ErrorLedger = Pick<Ledger, 'iterateRecords'> & {
  getRecordPage: (filter: LedgerFilter, offset: number, limit: number) => Promise<LedgerRecord[]>;
};

function isInGroup({ sobject, error, patchError }: LedgerRecord, key: string, isLookupUpdate: boolean) {
  const cause = isLookupUpdate ? patchError : (error ?? { code: 'UNKNOWN', message: 'Unknown error' });
  return !!cause && getErrorGroupKey(sobject, cause, isLookupUpdate) === key;
}

/** Written records with a rejected lookup are found by the lookup that is still waiting, as their state does not say it */
async function collectLookupErrors(ledger: ErrorLedger, sobjects: string[], limit: number, key?: string): Promise<ErrorRow[]> {
  const rows: ErrorRow[] = [];
  for (const sobject of sobjects) {
    await ledger.iterateRecords({ sobject, hasPendingPatch: true }, async (page) => {
      page
        .filter((record) => record.patchError && (!key || isInGroup(record, key, true)))
        .slice(0, limit - rows.length)
        .forEach((record) => rows.push({ record, isLookupUpdate: true }));
    });
  }
  return rows;
}

export async function loadErrorRows(
  ledger: ErrorLedger,
  selection: ErrorSelection,
  { sobjects, hasLookupErrors, limit }: { sobjects: string[]; hasLookupErrors: boolean; limit: number },
): Promise<ErrorRow[]> {
  if (selection.kind === 'group') {
    const { key, sobject, isLookupUpdate } = selection;
    if (isLookupUpdate) {
      return collectLookupErrors(ledger, [sobject], limit, key);
    }
    const rows: ErrorRow[] = [];
    await ledger.iterateRecords({ sobject, states: ERROR_STATES }, async (page) => {
      page
        .filter((record) => isInGroup(record, key, false))
        .slice(0, limit - rows.length)
        .forEach((record) => rows.push({ record, isLookupUpdate: false }));
    });
    return rows;
  }
  if (selection.kind === 'blocked') {
    const rows: ErrorRow[] = [];
    await ledger.iterateRecords({ states: ['blocked'] }, async (page) => {
      page
        .filter(({ error }) => error?.code === BLOCKED_CODE)
        .slice(0, limit - rows.length)
        .forEach((record) => rows.push({ record, isLookupUpdate: false }));
    });
    return rows;
  }
  const rows = (await ledger.getRecordPage({ states: ERROR_STATES }, 0, limit)).map((record): ErrorRow => ({
    record,
    isLookupUpdate: false,
  }));
  if (hasLookupErrors && rows.length < limit) {
    rows.push(...(await collectLookupErrors(ledger, sobjects, limit - rows.length)));
  }
  return rows;
}
