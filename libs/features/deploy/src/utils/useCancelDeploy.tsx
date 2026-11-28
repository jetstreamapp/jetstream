import { logger } from '@jetstream/shared/client-logger';
import { cancelDeploy } from '@jetstream/shared/data';
import { getErrorMessage } from '@jetstream/shared/utils';
import { DeployResult, Maybe, SalesforceOrgUi } from '@jetstream/types';
import { useCallback, useEffect, useRef, useState } from 'react';

/** Salesforce can no longer stop a deployment once it reaches one of these states */
const NON_CANCELABLE_STATUSES = new Set<DeployResult['status']>(['Finalizing', 'FinalizingFailed', 'Canceling', 'Canceled']);

export function canCancelDeployment(loading: boolean, deployId: Maybe<string>, results: Maybe<DeployResult>) {
  return loading && !!deployId && !results?.done && !NON_CANCELABLE_STATUSES.has(results?.status as DeployResult['status']);
}

/**
 * Requests cancellation of an in-flight deployment.
 *
 * The caller keeps polling: an in-progress job moves through `Canceling` to `Canceled`, and if the deployment
 * finishes before Salesforce processes the request, polling reports the real final result. A rejected cancel
 * is reported through `cancelErrorMessage` rather than treated as a deployment failure.
 */
export function useCancelDeploy(destinationOrg: SalesforceOrgUi, deployId: Maybe<string>) {
  const isMounted = useRef(true);
  const [cancelRequested, setCancelRequested] = useState(false);
  const [cancelErrorMessage, setCancelErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const cancelDeployment = useCallback(async () => {
    if (!deployId) {
      return;
    }
    try {
      setCancelRequested(true);
      setCancelErrorMessage(null);
      await cancelDeploy(destinationOrg, deployId);
    } catch (ex) {
      logger.warn('[useCancelDeploy][ERROR]', getErrorMessage(ex));
      if (isMounted.current) {
        setCancelRequested(false);
        setCancelErrorMessage(
          `The deployment could not be canceled: ${stripSalesforceErrorCode(getErrorMessage(ex))}. The final result will be shown when it finishes.`,
        );
      }
    }
  }, [deployId, destinationOrg]);

  return { cancelDeployment, cancelRequested, cancelErrorMessage };
}

/** Salesforce prefixes SOAP fault messages with their error code, e.g. `INVALID_ID_FIELD: Deployment already completed` */
export function stripSalesforceErrorCode(message: string) {
  return message.replace(/^[A-Z_]+:\s*/, '');
}
