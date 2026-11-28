import { logger } from '@jetstream/shared/client-logger';
import { getErrorMessage } from '@jetstream/shared/utils';
import { SalesforceDeployHistoryItem, SalesforceOrgUi } from '@jetstream/types';
import { useEffect, useState } from 'react';
import { fetchLatestDeploymentCompletedDate } from '../org-deployments/org-deployments.utils';
import { getHistoryQuickDeployState, getQuickDeployedValidationIds } from './quick-deploy.utils';

/**
 * Looks up when the latest deployment completed in each connected org that has a history item still offering Quick Deploy,
 * so validations that a later deployment superseded stop being offered.
 * An org is missing from the result until its query returns, and stays missing if the query fails.
 */
export function useLatestDeploymentDates(historyItems: SalesforceDeployHistoryItem[], orgsById: Record<string, SalesforceOrgUi>) {
  const [latestDeploymentByOrgId, setLatestDeploymentByOrgId] = useState<Record<string, Date | null>>({});

  useEffect(() => {
    let isCurrent = true;
    const quickDeployedValidationIds = getQuickDeployedValidationIds(historyItems);
    const orgIds = new Set(
      historyItems
        .filter((item) => {
          const isOrgConnected = !!orgsById[item.destinationOrg?.uniqueId];
          return getHistoryQuickDeployState(item, { quickDeployedValidationIds, isOrgConnected }).canQuickDeploy;
        })
        .map(({ destinationOrg }) => destinationOrg.uniqueId),
    );

    orgIds.forEach((orgId) => {
      fetchLatestDeploymentCompletedDate(orgsById[orgId])
        .then((completedDate) => {
          if (isCurrent) {
            setLatestDeploymentByOrgId((prevValue) => ({ ...prevValue, [orgId]: completedDate }));
          }
        })
        .catch((ex) => {
          logger.warn('[DEPLOY HISTORY] Unable to get latest deployment date', orgId, getErrorMessage(ex));
        });
    });

    return () => {
      isCurrent = false;
    };
  }, [historyItems, orgsById]);

  return latestDeploymentByOrgId;
}
