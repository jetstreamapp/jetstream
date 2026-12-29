import type { Maybe } from '@jetstream/types';
import type { Query } from '@jetstreamapp/soql-parser-js';
import { atom } from 'jotai';

/** Records selected in Query Results that a new data migration starts from */
export interface DataMigrationHandoff {
  /** The org the query ran in */
  orgUniqueId: string;
  sobject: string;
  /** 18 character Ids without duplicates, at least one */
  recordIds: string[];
  /** Null when the query could not be parsed, so its subqueries are not known */
  parsedQuery: Maybe<Query>;
  /** The query also returned records from the Recycle Bin */
  includesDeleted: boolean;
}

/**
 * Kept in memory only: a selection can be too large for the browser's history state, and a refresh must not start it
 * again. Data Migration clears it as soon as it has taken it.
 */
export const dataMigrationHandoffState = atom<DataMigrationHandoff | null>(null);
