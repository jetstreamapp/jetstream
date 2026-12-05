import { logger } from '@jetstream/shared/client-logger';
import { checkOrgHealth, getOrgs } from '@jetstream/shared/data';
import { ORG_INACTIVITY_EXPIRATION_DAYS, pluralizeFromNumber } from '@jetstream/shared/utils';
import { SalesforceOrgUi } from '@jetstream/types';
import { fireToast } from '@jetstream/ui';
import { fromAppState } from '@jetstream/ui/app-state';
import { useSetAtom } from 'jotai';
import PQueue from 'p-queue';
import { useCallback, useState } from 'react';

/** Each health check is a round trip to Salesforce, so fan out enough to stay quick without flooding the user's orgs */
const REFRESH_CONCURRENCY = 2;

/**
 * Runs a connection health check against each org, which both surfaces broken connections and resets
 * Salesforce's inactivity clock (the server treats any org access as activity), then reports the outcome
 * in a toast.
 *
 * `completedCount` is null while idle, so `isRefreshing` and progress text come from one piece of state.
 */
export function useRefreshOrgConnections() {
  const setOrgs = useSetAtom(fromAppState.salesforceOrgsAsyncState);
  const [completedCount, setCompletedCount] = useState<number | null>(null);
  const [totalCount, setTotalCount] = useState(0);

  const refreshOrgs = useCallback(
    async (orgs: SalesforceOrgUi[]) => {
      setTotalCount(orgs.length);
      setCompletedCount(0);
      let successCount = 0;
      let errorCount = 0;

      try {
        const queue = new PQueue({ concurrency: REFRESH_CONCURRENCY });
        await queue.addAll(
          orgs.map((org) => async () => {
            try {
              await checkOrgHealth(org);
              successCount++;
            } catch (ex) {
              errorCount++;
              logger.warn('Error refreshing org connection', org.uniqueId, ex);
            } finally {
              setCompletedCount((prevValue) => (prevValue ?? 0) + 1);
            }
          }),
        );

        // The health check updates connection errors and clears expiration dates server-side, re-fetch to pick both up
        setOrgs(await getOrgs());

        if (errorCount === 0) {
          fireToast({
            type: 'success',
            message: `Refreshed ${successCount} ${pluralizeFromNumber('org', successCount)}. The ${ORG_INACTIVITY_EXPIRATION_DAYS}-day inactivity clock has been reset.`,
          });
        } else if (successCount === 0) {
          fireToast({
            type: 'error',
            message: `Unable to refresh ${errorCount} ${pluralizeFromNumber('org', errorCount)}. Reconnect the orgs with a connection error to continue using them.`,
          });
        } else {
          fireToast({
            type: 'warning',
            message: `Refreshed ${successCount} of ${orgs.length} orgs. The remaining ${errorCount} ${pluralizeFromNumber('org', errorCount)} must be reconnected.`,
          });
        }
      } catch (ex) {
        logger.error('Error refreshing orgs', ex);
        fireToast({ type: 'error', message: 'There was a problem refreshing your orgs. Please try again.' });
      } finally {
        setCompletedCount(null);
      }
    },
    [setOrgs],
  );

  return { refreshOrgs, isRefreshing: completedCount !== null, completedCount: completedCount ?? 0, totalCount };
}
