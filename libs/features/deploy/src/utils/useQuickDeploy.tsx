import { logger } from '@jetstream/shared/client-logger';
import { deployRecentValidation } from '@jetstream/shared/data';
import { pollMetadataResultsUntilDone, useBrowserNotifications } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { DeployMetadataStatus, DeployResult, ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import { applicationCookieState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { getDeployNotificationTitle, getNotificationMessageBody, saveHistory } from './deploy-metadata.utils';
import { isQuickDeployRejection } from './quick-deploy.utils';
import { stripSalesforceErrorCode } from './useCancelDeploy';

export function getQuickDeployStatusValue(value: DeployMetadataStatus) {
  switch (value) {
    case 'submitting':
      return 'Submitting quick deploy';
    case 'adding':
      return 'Quick deploying validated components';
    default:
      return '';
  }
}

/** Carried into the `quickDeploy` history entry so it reads like the validation it came from */
export interface QuickDeployHistoryContext {
  sourceOrg?: Pick<SalesforceOrgUi, 'uniqueId' | 'label' | 'orgName'>;
  metadata?: Record<string, ListMetadataResult[]>;
}

type Action =
  | { type: 'SUBMIT' }
  | { type: 'DEPLOY_IN_PROG'; payload: { deployId: string; results?: DeployResult } }
  | { type: 'SUCCESS'; payload: { results: DeployResult } }
  | { type: 'ERROR'; payload: { errorMessage: string; wasRejected?: boolean } };

interface State {
  loading: boolean;
  hasError: boolean;
  errorMessage: string | null;
  /** Salesforce refused to start the quick deploy, as opposed to a request that failed or a quick deploy that ran and failed */
  wasRejected: boolean;
  status: DeployMetadataStatus;
  deployId: string | null;
  results: DeployResult | null;
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'SUBMIT':
      return {
        loading: true,
        hasError: false,
        errorMessage: null,
        wasRejected: false,
        status: 'submitting',
        deployId: null,
        results: null,
      };
    case 'DEPLOY_IN_PROG':
      return { ...state, status: 'adding', deployId: action.payload.deployId, results: action.payload.results || null };
    case 'SUCCESS':
      return { ...state, loading: false, status: 'idle', results: action.payload.results };
    case 'ERROR':
      return {
        ...state,
        loading: false,
        hasError: true,
        errorMessage: action.payload.errorMessage,
        wasRejected: !!action.payload.wasRejected,
        status: 'idle',
        results: null,
      };
    default:
      throw new Error('Invalid action');
  }
}

/**
 * Quick deploy a succeeded check-only validation and poll the resulting deployment until it finishes.
 * `quickDeploy` submits at most once per hook instance - Salesforce accepts a duplicate submit and then fails the second job.
 */
export function useQuickDeploy(destinationOrg: SalesforceOrgUi, validationId: string, historyContext?: QuickDeployHistoryContext) {
  const isMounted = useRef(true);
  const hasSubmitted = useRef(false);
  // Read through a ref so callers can pass an inline object without changing the identity of `quickDeploy`
  const historyContextRef = useRef(historyContext);
  historyContextRef.current = historyContext;

  const [{ loading, hasError, errorMessage, wasRejected, status, deployId, results }, dispatch] = useReducer(reducer, {
    loading: false,
    hasError: false,
    errorMessage: null,
    wasRejected: false,
    status: 'idle',
    deployId: null,
    results: null,
  });

  const { serverUrl } = useAtomValue(applicationCookieState);
  const { notifyUser } = useBrowserNotifications(serverUrl);
  const [lastChecked, setLastChecked] = useState<Date | null>(null);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const quickDeploy = useCallback(async () => {
    if (hasSubmitted.current) {
      return;
    }
    hasSubmitted.current = true;
    const start = new Date();
    dispatch({ type: 'SUBMIT' });
    let id: string;
    try {
      ({ id } = await deployRecentValidation(destinationOrg, validationId));
    } catch (ex) {
      logger.warn('[useQuickDeploy][SUBMIT ERROR]', getErrorMessage(ex));
      if (isMounted.current) {
        const message = getErrorMessage(ex);
        // Salesforce explains why it rejected the validation, so the message is shown as-is
        dispatch({
          type: 'ERROR',
          payload: { errorMessage: stripSalesforceErrorCode(message), wasRejected: isQuickDeployRejection(message) },
        });
      }
      return;
    }

    try {
      dispatch({ type: 'DEPLOY_IN_PROG', payload: { deployId: id } });
      const results = await pollMetadataResultsUntilDone(destinationOrg, id, {
        includeDetails: true,
        // Keeps polling after the modal unmounts (the user left the page) so the quick deploy is still recorded in history
        onChecked: (results) => {
          dispatch({ type: 'DEPLOY_IN_PROG', payload: { deployId: id, results } });
          setLastChecked(new Date());
        },
      });
      dispatch({ type: 'SUCCESS', payload: { results } });
      const historyContext = historyContextRef.current;
      saveHistory({
        sourceOrg: historyContext?.sourceOrg,
        destinationOrg,
        type: 'quickDeploy',
        start,
        metadata: historyContext?.metadata,
        deployOptions: {},
        results,
        validatedDeployId: validationId,
      });
      notifyUser(getDeployNotificationTitle(results, 'Quick deploy'), {
        body: getNotificationMessageBody(results),
        tag: 'quick-deploy',
      });
    } catch (ex) {
      logger.warn('[useQuickDeploy][ERROR]', getErrorMessage(ex));
      if (isMounted.current) {
        dispatch({ type: 'ERROR', payload: { errorMessage: getErrorMessage(ex) } });
      }
    }
  }, [destinationOrg, notifyUser, validationId]);

  return { quickDeploy, results, deployId, loading, status, lastChecked, hasError, errorMessage, wasRejected };
}
