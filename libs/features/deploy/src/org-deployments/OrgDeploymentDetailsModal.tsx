import { logger } from '@jetstream/shared/client-logger';
import { checkMetadataResults } from '@jetstream/shared/data';
import { delay, getErrorMessage } from '@jetstream/shared/utils';
import { DeployResult, Maybe, SalesforceDeployHistoryItem, SalesforceOrgUi } from '@jetstream/types';
import { Icon, SalesforceLogin } from '@jetstream/ui';
import { applicationCookieState, selectSkipFrontdoorAuth } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { FunctionComponent, useEffect, useMemo, useState } from 'react';
import { getDeploymentStatusUrl } from '../utils/deploy-metadata.utils';
import DeployMetadataStatusModal from '../utils/DeployMetadataStatusModal';
import {
  buildPackageXmlFromDeployResult,
  DeployRequestRecord,
  hasPurgedDeployDetails,
  OrgDeploymentQuickDeployState,
  QUICK_DEPLOY_UNAVAILABLE_LABELS,
} from './org-deployments.utils';

const DETAILS_POLL_INTERVAL_MS = 5000;

export interface OrgDeploymentDetailsModalProps {
  org: SalesforceOrgUi;
  record: DeployRequestRecord;
  quickDeployState: OrgDeploymentQuickDeployState;
  /** The matching deployment in this browser's Jetstream history, if it was started from Jetstream */
  historyItem?: Maybe<SalesforceDeployHistoryItem>;
  hideModal?: boolean;
  onGoBack: () => void;
  onClose: () => void;
  onDownloadResults: (deployResults: DeployResult, deploymentUrl: string) => void;
  onViewPackageXml: (packageXml: string) => void;
  onDownloadPackage: (historyItem: SalesforceDeployHistoryItem) => void;
  /** The status modal confirms with the user before calling this */
  onQuickDeploy: () => void;
}

/**
 * Shows the full results of any deployment in the org.
 * A deployment that is still running is polled until it finishes, and can be canceled from here.
 */
export const OrgDeploymentDetailsModal: FunctionComponent<OrgDeploymentDetailsModalProps> = ({
  org,
  record,
  quickDeployState,
  historyItem,
  hideModal,
  onGoBack,
  onClose,
  onDownloadResults,
  onViewPackageXml,
  onDownloadPackage,
  onQuickDeploy,
}) => {
  const { serverUrl, defaultApiVersion } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);
  const [results, setResults] = useState<DeployResult | null>(null);
  const [isPolling, setIsPolling] = useState(false);
  const [lastChecked, setLastChecked] = useState<Date | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const deployStatusUrl = getDeploymentStatusUrl(record.Id);
  const packageXml = useMemo(() => buildPackageXmlFromDeployResult(results, defaultApiVersion), [results, defaultApiVersion]);

  // This modal only displays results, so unlike a deploy flow (which must record the outcome) it stops polling when closed
  useEffect(() => {
    let isCurrent = true;
    (async () => {
      try {
        let deployResults = await checkMetadataResults(org, record.Id, true);
        while (isCurrent) {
          setResults(deployResults);
          setLastChecked(new Date());
          if (deployResults.done) {
            break;
          }
          setIsPolling(true);
          await delay(DETAILS_POLL_INTERVAL_MS);
          if (isCurrent) {
            deployResults = await checkMetadataResults(org, record.Id, true);
          }
        }
      } catch (ex) {
        logger.warn('[ORG DEPLOYMENTS] Unable to get deployment details', getErrorMessage(ex));
        if (isCurrent) {
          setErrorMessage(getErrorMessage(ex));
        }
      } finally {
        if (isCurrent) {
          setIsPolling(false);
        }
      }
    })();
    return () => {
      isCurrent = false;
    };
  }, [org, record.Id]);

  const isLoading = !results && !errorMessage;
  const quickDeployUnavailableLabel =
    quickDeployState.unavailableReason && quickDeployState.unavailableReason !== 'notValidation'
      ? QUICK_DEPLOY_UNAVAILABLE_LABELS[quickDeployState.unavailableReason]
      : null;

  return (
    <DeployMetadataStatusModal
      destinationOrg={org}
      inProgressLabel={isLoading ? 'Loading deployment details...' : 'This deployment is in progress.'}
      finishedSuccessfullyLabel={record.CheckOnly ? 'This validation was successful' : 'This deployment was successful'}
      finishedPartialSuccessfullyLabel="This deployment was partially successful"
      fallbackErrorMessageLabel={results?.errorMessage || 'This deployment was not successful.'}
      fallbackUnknownErrorMessageLabel="There was a problem loading this deployment."
      deployStatusUrl={deployStatusUrl}
      deployId={isPolling ? record.Id : null}
      loading={isLoading || isPolling}
      allowCloseWhileLoading
      status={isLoading || isPolling ? 'preparing' : 'idle'}
      results={results}
      lastChecked={lastChecked}
      errorMessage={errorMessage}
      hasError={!!errorMessage}
      hideModal={hideModal}
      getStatusValue={() => results?.status || 'Loading'}
      statusUrls={
        <div className="slds-m-top_x-small">
          <SalesforceLogin
            org={org}
            serverUrl={serverUrl}
            skipFrontDoorAuth={skipFrontDoorAuth}
            iconPosition="right"
            returnUrl={deployStatusUrl}
          >
            View the deployment in Salesforce.
          </SalesforceLogin>
          {quickDeployUnavailableLabel && !isPolling && (
            <p className="slds-m-top_x-small slds-text-body_small slds-text-color_weak">{quickDeployUnavailableLabel}</p>
          )}
          {(packageXml || historyItem?.fileKey) && (
            <div className="slds-m-top_small">
              {packageXml && (
                <div className="slds-m-bottom_x-small">
                  <button className="slds-button slds-button_neutral" onClick={() => onViewPackageXml(packageXml)}>
                    <Icon type="utility" icon="file" className="slds-button__icon slds-button__icon_left" omitContainer />
                    View package.xml
                  </button>
                </div>
              )}
              {historyItem?.fileKey && (
                <div className="slds-m-bottom_x-small">
                  <button className="slds-button slds-button_neutral" onClick={() => onDownloadPackage(historyItem)}>
                    <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
                    Download Package
                  </button>
                </div>
              )}
            </div>
          )}
          {hasPurgedDeployDetails(results) && (
            <p className="slds-m-top_x-small slds-text-body_small slds-text-color_weak">
              Salesforce no longer keeps the component and test details for this deployment.
            </p>
          )}
          {results?.done && !historyItem && (
            <p className="slds-m-top_x-small slds-text-body_small slds-text-color_weak">
              This deployment did not come from Jetstream on this device, so the original package is not available.
            </p>
          )}
        </div>
      }
      onGoBack={onGoBack}
      onClose={onClose}
      onDownload={onDownloadResults}
      onQuickDeploy={quickDeployState.canQuickDeploy ? onQuickDeploy : undefined}
    />
  );
};

export default OrgDeploymentDetailsModal;
