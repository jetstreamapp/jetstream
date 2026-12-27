import { logger } from '@jetstream/shared/client-logger';
import { deployMetadataZip, retrieveMetadataFromListMetadata } from '@jetstream/shared/data';
import { pollAndDeployMetadataResultsWhenReady, pollMetadataResultsUntilDone, useBrowserNotifications } from '@jetstream/shared/ui-utils';
import { base64ToArrayBuffer, getErrorMessage } from '@jetstream/shared/utils';
import { DeployMetadataStatus, DeployOptions, DeployResult, ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import { applicationCookieState } from '@jetstream/ui/app-state';
import { useAtom } from 'jotai';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { getDeployNotificationTitle, getNotificationMessageBody, saveHistory } from './deploy-metadata.utils';

export function getStatusValue(value: DeployMetadataStatus) {
  switch (value) {
    case 'submitting':
      return 'Requesting metadata from source org';
    case 'preparing':
      return 'Waiting for metadata to be ready';
    case 'adding':
      return 'Deploying metadata to destination org';
    default:
      return '';
  }
}

type Action =
  | { type: 'REQUEST' }
  | { type: 'SUBMIT_PACKAGE' }
  | { type: 'RETRIEVE_SUCCESS' }
  | { type: 'DEPLOY_IN_PROG'; payload: { deployId: string; results?: DeployResult } }
  | { type: 'SUCCESS'; payload?: { results: DeployResult } }
  | { type: 'ERROR'; payload?: { errorMessage: string } };

interface State {
  hasLoaded: boolean;
  loading: boolean;
  hasError: boolean;
  errorMessage?: string | null;
  status: DeployMetadataStatus;
  deployId: string | null;
  results: DeployResult | null;
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'REQUEST':
      return {
        ...state,
        hasLoaded: true,
        loading: true,
        hasError: false,
        errorMessage: null,
        status: 'submitting',
        deployId: null,
        results: null,
      };
    case 'SUBMIT_PACKAGE':
      return { ...state, status: 'adding' };
    case 'RETRIEVE_SUCCESS':
      return { ...state, status: 'preparing' };
    case 'DEPLOY_IN_PROG':
      return { ...state, status: 'adding', deployId: action.payload.deployId, results: action.payload.results || null };
    case 'SUCCESS':
      return { ...state, loading: false, status: 'idle', results: action.payload?.results || null };
    case 'ERROR':
      return { ...state, loading: false, hasError: true, errorMessage: action.payload?.errorMessage, status: 'idle', results: null };
    default:
      throw new Error('Invalid action');
  }
}

/** The server accepts zip files of up to 30 MB, base64 is a third larger than the file itself */
const MAX_REUSABLE_PACKAGE_LENGTH = 30 * 1024 * 1024 * (4 / 3);

/**
 * Retrieve metadata from one org and deploy it to another.
 *
 * With `packageToDeploy`, the base64 zip of an earlier retrieve, that exact package is deployed instead.
 */
export function useDeployMetadataBetweenOrgs(
  sourceOrg: SalesforceOrgUi,
  destinationOrg: SalesforceOrgUi,
  selectedMetadata: Record<string, ListMetadataResult[]>,
  deployOptions: DeployOptions,
  packageToDeploy?: string | null,
) {
  const isMounted = useRef(true);
  const deployedPackageRef = useRef<string | null>(null);

  const [{ hasLoaded, loading, hasError, errorMessage, status, deployId, results }, dispatch] = useReducer(reducer, {
    hasLoaded: false,
    loading: false,
    hasError: false,
    status: 'idle',
    deployId: null,
    results: null,
  });

  const [{ serverUrl }] = useAtom(applicationCookieState);
  const { notifyUser } = useBrowserNotifications(serverUrl);
  const [lastChecked, setLastChecked] = useState<Date | null>(null);

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const deployMetadata = useCallback(async () => {
    try {
      const start = new Date();
      dispatch({ type: 'REQUEST' });
      deployedPackageRef.current = null;

      const retrieveAndDeploy = async () => {
        const { id } = await retrieveMetadataFromListMetadata(sourceOrg, selectedMetadata);
        if (!isMounted.current) {
          return null;
        }
        dispatch({ type: 'RETRIEVE_SUCCESS' });
        const { results, zipFile } = await pollAndDeployMetadataResultsWhenReady(sourceOrg, destinationOrg, id, {
          deployOptions,
          onChecked: () => setLastChecked(new Date()),
          // Leaving the page before the deployment was submitted stops it from being submitted
          isCanceled: () => !isMounted.current,
        });
        return { deployResults: results, zipFile };
      };

      const deployExistingPackage = async (zipFile: string) => {
        dispatch({ type: 'SUBMIT_PACKAGE' });
        return { deployResults: await deployMetadataZip(destinationOrg, base64ToArrayBuffer(zipFile), deployOptions), zipFile };
      };

      const submitted = packageToDeploy ? await deployExistingPackage(packageToDeploy) : await retrieveAndDeploy();
      if (submitted) {
        const { deployResults, zipFile } = submitted;
        deployedPackageRef.current = zipFile ?? null;

        // Salesforce is already running the deployment, so it is tracked to the end even if the user has left the page
        dispatch({ type: 'DEPLOY_IN_PROG', payload: { deployId: deployResults.id } });
        const results = await pollMetadataResultsUntilDone(destinationOrg, deployResults.id, {
          includeDetails: true,
          onChecked: (results) => {
            dispatch({ type: 'DEPLOY_IN_PROG', payload: { deployId: deployResults.id, results } });
            setLastChecked(new Date());
          },
        });
        dispatch({ type: 'SUCCESS', payload: { results } });
        saveHistory({
          sourceOrg,
          destinationOrg,
          type: 'orgToOrg',
          start,
          metadata: selectedMetadata,
          deployOptions,
          results,
          file: zipFile,
        });
        notifyUser(getDeployNotificationTitle(results), {
          body: getNotificationMessageBody(results),
          tag: 'deploy-org-to-org',
        });
      }
    } catch (ex) {
      logger.warn('[useDeployMetadataBetweenOrgs][ERROR]', getErrorMessage(ex));
      if (isMounted.current) {
        dispatch({ type: 'ERROR', payload: { errorMessage: getErrorMessage(ex) } });
      }
    }
  }, [deployOptions, destinationOrg, packageToDeploy, selectedMetadata, sourceOrg]);

  /** What was sent to Salesforce, null when it is too large to be deployed again as is */
  const getDeployedPackage = useCallback(() => {
    const deployedPackage = deployedPackageRef.current;
    return deployedPackage && deployedPackage.length <= MAX_REUSABLE_PACKAGE_LENGTH ? deployedPackage : null;
  }, []);

  return { deployMetadata, getDeployedPackage, results, deployId, hasLoaded, loading, status, lastChecked, hasError, errorMessage };
}
