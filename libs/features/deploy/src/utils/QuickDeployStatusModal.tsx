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
  /** What was validated is a deletion */
  isDelete?: boolean;
  // used to hide while download window is open
  hideModal?: boolean;
  /** Called once the components were deployed, may be called again with the same outcome */
  onDeploySucceeded?: (results: DeployResult) => void;
  onGoBack?: () => void;
  onClose: () => void;
  onDownload?: (deployResults: DeployResult, deploymentUrl: string) => void;
}

const QUICK_DEPLOY_LABELS = {
  deployLabel: 'Quick Deploy',
  inProgressLabel: 'Your validated components are being deployed, this may take a few minutes.',
  finishedSuccessfullyLabel: 'Your quick deploy has finished successfully',
  finishedPartialSuccessfullyLabel: 'Your quick deploy was partially successful',
  fallbackErrorMessageLabel: 'There was a problem quick deploying your validated components.',
  fallbackUnknownErrorMessageLabel: 'There was a problem quick deploying your validated components.',
};

/** Submits the quick deploy as soon as it mounts, so render it only after the user has confirmed */
export const QuickDeployStatusModal: FunctionComponent<QuickDeployStatusModalProps> = ({
  destinationOrg,
  validationId,
  historyContext,
  isDelete = false,
  hideModal,
  onDeploySucceeded,
  onGoBack,
  onClose,
  onDownload,
}) => {
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);
  const { quickDeploy, results, deployId, loading, status, lastChecked, hasError, errorMessage, wasRejected } = useQuickDeploy(
    destinationOrg,
    validationId,
    historyContext,
  );
  const deployStatusUrl = deployId ? getDeploymentStatusUrl(deployId) : null;
  // The request failed before Salesforce answered it (network, session, outage), so retrying may work
  const failedToSubmit = hasError && !deployId && !wasRejected;

  useEffect(() => {
    quickDeploy();
  }, [quickDeploy]);

  return (
    <DeployMetadataStatusModal
      destinationOrg={destinationOrg}
      isDelete={isDelete}
      isValidation={false}
      {...(isDelete ? {} : QUICK_DEPLOY_LABELS)}
      deployStatusUrl={deployStatusUrl}
      deployId={deployId}
      loading={loading}
      status={status}
      results={results}
      lastChecked={lastChecked}
      errorMessage={wasRejected ? `Salesforce did not accept the quick deploy: ${errorMessage}` : errorMessage}
      hasError={hasError}
      statusUrls={
        wasRejected || failedToSubmit ? (
          <ScopedNotification theme="info" className="slds-m-top_small">
            {wasRejected
              ? getQuickDeployRejectionHelp(errorMessage || '')
              : 'The quick deploy was not started. Close this window and try again.'}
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
      onDeploySucceeded={onDeploySucceeded}
      onGoBack={onGoBack}
      onClose={onClose}
      onDownload={wasRejected || failedToSubmit ? undefined : onDownload}
    />
  );
};

export default QuickDeployStatusModal;
