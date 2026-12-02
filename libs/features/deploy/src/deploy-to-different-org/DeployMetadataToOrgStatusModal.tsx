import { useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { DeployOptions, DeployResult, ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import { SalesforceLogin } from '@jetstream/ui';
import { applicationCookieState, selectSkipFrontdoorAuth } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { Fragment, FunctionComponent, useEffect, useState } from 'react';
import DeployMetadataStatusModal from '../utils/DeployMetadataStatusModal';
import QuickDeployStatusModal from '../utils/QuickDeployStatusModal';
import { getDeploymentStatusUrl } from '../utils/deploy-metadata.utils';
import { getStatusValue, useDeployMetadataBetweenOrgs } from '../utils/useDeployMetadataBetweenOrgs';

export interface DeployMetadataToOrgStatusModalProps {
  sourceOrg: SalesforceOrgUi;
  destinationOrg: SalesforceOrgUi;
  selectedMetadata: Record<string, ListMetadataResult[]>;
  deployOptions: DeployOptions;
  // used to hide while download window is open
  hideModal: boolean;
  /** Offered once a validation has succeeded */
  afterValidationAction?: { label: string; onClick: () => void };
  /** Set to false when a deploy must not start straight from the validation results, e.g. while a backup is owed */
  allowQuickDeploy?: boolean;
  /** Called once a validation has succeeded, may be called again with the same outcome */
  onValidationSucceeded?: () => void;
  onGoBack: () => void;
  onClose: () => void;
  onDownload: (deployResults: DeployResult, deploymentUrl: string) => void;
}

export const DeployMetadataToOrgStatusModal: FunctionComponent<DeployMetadataToOrgStatusModalProps> = ({
  sourceOrg,
  destinationOrg,
  selectedMetadata,
  deployOptions,
  hideModal,
  afterValidationAction,
  allowQuickDeploy = true,
  onValidationSucceeded,
  onGoBack,
  onClose,
  onDownload,
}) => {
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);
  const [deployStatusUrl, setDeployStatusUrl] = useState<string | null>(null);
  const [quickDeployValidationId, setQuickDeployValidationId] = useState<string | null>(null);
  const { deployMetadata, results, deployId, loading, status, lastChecked, hasError, errorMessage } = useDeployMetadataBetweenOrgs(
    sourceOrg,
    destinationOrg,
    selectedMetadata,
    deployOptions,
  );

  useEffect(() => {
    deployMetadata();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useNonInitialEffect(() => {
    if (deployId) {
      setDeployStatusUrl(getDeploymentStatusUrl(deployId));
    }
  }, [deployId]);

  if (quickDeployValidationId) {
    return (
      <QuickDeployStatusModal
        destinationOrg={destinationOrg}
        validationId={quickDeployValidationId}
        historyContext={{ sourceOrg, metadata: selectedMetadata }}
        hideModal={hideModal}
        onClose={onClose}
        onDownload={onDownload}
      />
    );
  }

  return (
    <DeployMetadataStatusModal
      destinationOrg={destinationOrg}
      deployStatusUrl={deployStatusUrl}
      deployId={deployId}
      onQuickDeploy={allowQuickDeploy ? ({ id }) => setQuickDeployValidationId(id) : undefined}
      loading={loading}
      status={status}
      results={results}
      lastChecked={lastChecked}
      errorMessage={errorMessage}
      hasError={hasError}
      statusUrls={
        // eslint-disable-next-line react/jsx-no-useless-fragment
        <Fragment>
          {deployStatusUrl && (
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
          )}
        </Fragment>
      }
      hideModal={hideModal}
      getStatusValue={getStatusValue}
      afterValidationAction={afterValidationAction}
      onValidationSucceeded={onValidationSucceeded}
      onGoBack={onGoBack}
      onClose={onClose}
      onDownload={onDownload}
    />
  );
};

export default DeployMetadataToOrgStatusModal;
