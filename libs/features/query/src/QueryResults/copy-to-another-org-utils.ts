import { convertId15To18 } from '@jetstream/shared/ui-utils';
import { getRecordIdFromAttributes, getSObjectNameFromAttributes } from '@jetstream/shared/utils';
import type { Maybe, SalesforceRecord } from '@jetstream/types';

const ID_15_OR_18 = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;
/** Salesforce gives rows without a record of their own an Id of zeros */
const EMPTY_KEY_PREFIX = '000';

export interface CopySelection {
  sobject: string | null;
  /** 18 character Ids without duplicates */
  recordIds: string[];
  /** Why these rows cannot be copied, or null */
  problem: string | null;
}

/** The 18 character Id of the record a row stands for. Null for a row that is not one record, such as a group. */
export function getRowRecordId(row: SalesforceRecord): string | null {
  if (row?.attributes?.type === 'AggregateResult') {
    return null;
  }
  const recordId: unknown = row?.Id || getRecordIdFromAttributes(row);
  if (typeof recordId !== 'string' || !ID_15_OR_18.test(recordId) || recordId.startsWith(EMPTY_KEY_PREFIX)) {
    return null;
  }
  const fullId = convertId15To18(recordId.slice(0, 15));
  return recordId.length === 15 || recordId === fullId ? fullId : null;
}

/** The records of the selected rows. All rows can be copied or none: a row is never left out without saying so. */
export function getCopySelection(rows: SalesforceRecord[], queriedObject: Maybe<string>): CopySelection {
  const recordIds = new Set<string>();
  const sobjects = new Set<string>();
  let rowsWithoutId = 0;
  rows.forEach((row) => {
    const recordId = getRowRecordId(row);
    const sobject = getSObjectNameFromAttributes(row) || queriedObject;
    if (recordId && sobject) {
      recordIds.add(recordId);
      sobjects.add(sobject);
    } else {
      rowsWithoutId++;
    }
  });

  let problem: string | null = null;
  if (!rows.length) {
    problem = 'Select the records to copy';
  } else if (rowsWithoutId === rows.length) {
    problem = 'The selected rows have no record Id. Rows of a query with grouping or totals cannot be copied.';
  } else if (rowsWithoutId) {
    problem = `${rowsWithoutId.toLocaleString()} of the ${rows.length.toLocaleString()} selected rows ${
      rowsWithoutId === 1 ? 'has' : 'have'
    } no record Id and cannot be copied`;
  } else if (sobjects.size > 1) {
    problem = `Select records of one object. These are ${Array.from(sobjects).join(', ')} records.`;
  }
  return { sobject: sobjects.values().next().value ?? null, recordIds: Array.from(recordIds), problem };
}
