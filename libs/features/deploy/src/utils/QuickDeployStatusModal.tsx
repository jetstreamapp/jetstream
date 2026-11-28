import { DeployResult, SalesforceOrgUi } from '@jetstream/types';
import { SalesforceLogin, ScopedNotification } from '@jetstream/ui';
import { applicationCookieState, selectSkipFrontdoorAuth } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { FunctionComponent, useEffect } from 'react';
import { getDeploymentStatusUrl } from './deploy-metadata.utils';
import DeployMetadataStatusModal from './DeployMetadataStatusModal';
import { getQuickDeployRejectionHelp } from './quick-deploy.utils';
import { getQuickDeployStatusValue, QuickDeployHistoryContext, useQuickDeploy } from './useQuickDeploy';

export interface QuickDeployStatusModalProps {
  destinationOrg: SalesforceOrgUi;
  validationId: string;
  historyContext?: QuickDeployHistoryContext;
  // used to hide while download window is open
  hideModal?: boolean;
  onClose: () => void;
  onDownload?: (deployResults: DeployResult, deploymentUrl: string) => void;
}

/** Submits the quick deploy as soon as it mounts, so render it only after the user has confirmed */
export const QuickDeployStatusModal: FunctionComponent<QuickDeployStatusModalProps> = ({
  destinationOrg,
  validationId,
  historyContext,
  hideModal,
  onClose,
  onDownload,
}) => {
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);
  const { quickDeploy, results, deployId, loading, status, lastChecked, hasError, errorMessage } = useQuickDeploy(
    destinationOrg,
    validationId,
    historyContext,
  );
  const deployStatusUrl = deployId ? getDeploymentStatusUrl(deployId) : null;
  // Salesforce refused to start the quick deploy, as opposed to a quick deploy that ran and failed
  const wasRejected = hasError && !deployId;

  useEffect(() => {
    quickDeploy();
  }, [quickDeploy]);

  return (
    <DeployMetadataStatusModal
      destinationOrg={destinationOrg}
      deployLabel="Quick Deploy"
      inProgressLabel="Your validated components are being deployed, this may take a few minutes."
      finishedSuccessfullyLabel="Your quick deploy has finished successfully"
      finishedPartialSuccessfullyLabel="Your quick deploy was partially successful"
      fallbackErrorMessageLabel="There was a problem quick deploying your validated components."
      fallbackUnknownErrorMessageLabel="There was a problem quick deploying your validated components."
      deployStatusUrl={deployStatusUrl}
      deployId={deployId}
      loading={loading}
      status={status}
      results={results}
      lastChecked={lastChecked}
      errorMessage={wasRejected ? `Salesforce did not accept the quick deploy: ${errorMessage}` : errorMessage}
      hasError={hasError}
      statusUrls={
        wasRejected ? (
          <ScopedNotification theme="info" className="slds-m-top_small">
            {getQuickDeployRejectionHelp(errorMessage || '')}
          </ScopedNotification>
        ) : (
          deployStatusUrl && (
            <div>
              <SalesforceLogin
                org={destinationOrg}
                serverUrl={serverUrl}
                skipFrontDoorAuth={skipFrontDoorAuth}
                iconPosition="right"
                returnUrl={deployStatusUrl}
              >
                View the deployment details.
              </SalesforceLogin>
            </div>
          )
        )
      }
      hideModal={hideModal}
      getStatusValue={getQuickDeployStatusValue}
      onClose={onClose}
      onDownload={wasRejected ? undefined : onDownload}
    />
  );
};

export default QuickDeployStatusModal;
