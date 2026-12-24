import { queryAll, queryWithCache } from '@jetstream/shared/data';
import type { SalesforceOrgUi } from '@jetstream/types';

/**
 * Returns every record of a query, from the request cache when the result fits in one page.
 *
 * Larger results are always queried again, because a cached page links to a next page that Salesforce may have expired.
 */
export async function queryAllRecordsWithCache<T>(org: SalesforceOrgUi, soql: string): Promise<T[]> {
  const { data } = await queryWithCache<T>(org, soql);
  if (data.queryResults.done) {
    return data.queryResults.records;
  }
  const { queryResults } = await queryAll<T>(org, soql);
  return queryResults.records;
}
