import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { setItemInLocalStorage } from '@jetstream/shared/ui-utils';
import { useHref } from 'react-router';

/**
 * Storage key Query Results reads its initial query from. The same key is used in sessionStorage to restore the
 * query on refresh, and in localStorage to hand a query to a new tab.
 */
export const QUERY_RESULTS_STORAGE_KEY = 'query';

export interface QueryResultsHandoff {
  soql: string;
  isTooling: boolean;
  sobject?: { name: string; label: string };
}

/** The Query Results url, including the router basename (e.x. `/app`) that a plain path would be missing */
export function useQueryResultsHref() {
  return useHref({
    pathname: `${APP_ROUTES.QUERY.ROUTE}/results`,
    ...(APP_ROUTES.QUERY.SEARCH_PARAM ? { search: `?${APP_ROUTES.QUERY.SEARCH_PARAM}` } : {}),
  });
}

/**
 * Opens Query Results in a new tab to run `handoff.soql`. Router state does not survive `window.open` and a new
 * tab does not share sessionStorage, so the query is handed over through localStorage, which Query Results
 * clears once it has picked it up.
 *
 * @param queryResultsHref from {@link useQueryResultsHref}
 */
export function openQueryResultsInNewTab(queryResultsHref: string, handoff: QueryResultsHandoff) {
  setItemInLocalStorage(QUERY_RESULTS_STORAGE_KEY, JSON.stringify(handoff));
  window.open(queryResultsHref, '_blank', 'noopener,noreferrer');
}
