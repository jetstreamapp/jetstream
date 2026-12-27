import { useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { DeployOptions, DeployResult, SalesforceOrgUi } from '@jetstream/types';
import { SalesforceLogin } from '@jetstream/ui';
import { applicationCookieState, selectSkipFrontdoorAuth } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { Fragment, FunctionComponent, useEffect, useState } from 'react';
import DeployMetadataStatusModal from '../utils/DeployMetadataStatusModal';
import QuickDeployStatusModal from '../utils/QuickDeployStatusModal';
import { getDeploymentStatusUrl } from '../utils/deploy-metadata.utils';
import { getStatusValue, useDeployMetadataPackage } from '../utils/useDeployMetadataPackage';

export interface DeployMetadataPackageStatusModalProps {
  destinationOrg: SalesforceOrgUi;
  deployOptions: DeployOptions;
  file: ArrayBuffer;
  // used to hide while download window is open
  hideModal: boolean;
  /** Called once the components were deleted, may be called again with the same outcome */
  onDeploySucceeded?: (results: DeployResult) => void;
  /** Offered once a validation has succeeded, to delete what was validated without starting over */
  afterValidationAction?: { label: string; disabled?: boolean; onClick: () => void };
  /** Runs after the user has confirmed to delete right from the validation, resolve with false to stop it */
  onBeforeQuickDeploy?: () => Promise<boolean>;
  onGoBack?: () => void;
  onClose: () => void;
  onDownload: (deployResults: DeployResult, deploymentUrl: string) => void;
}

export const DeployMetadataPackageStatusModal: FunctionComponent<DeployMetadataPackageStatusModalProps> = ({
  destinationOrg,
  deployOptions,
  file,
  hideModal,
  onDeploySucceeded,
  afterValidationAction,
  onBeforeQuickDeploy,
  onGoBack,
  onClose,
  onDownload,
}) => {
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);
  const [deployStatusUrl, setDeployStatusUrl] = useState<string | null>(null);
  const [quickDeployValidationId, setQuickDeployValidationId] = useState<string | null>(null);
  const { deployMetadata, results, deployId, loading, status, lastChecked, hasError, errorMessage } = useDeployMetadataPackage(
    destinationOrg,
    deployOptions,
    file,
  );

  useEffect(() => {
    deployMetadata('delete');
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
        isDelete
        hideModal={hideModal}
        onDeploySucceeded={onDeploySucceeded}
        onClose={onClose}
        onDownload={onDownload}
      />
    );
  }

  return (
    <DeployMetadataStatusModal
      destinationOrg={destinationOrg}
      isDelete
      isValidation={Boolean(deployOptions.checkOnly)}
      deployStatusUrl={deployStatusUrl}
      deployId={deployId}
      onQuickDeploy={({ id }) => setQuickDeployValidationId(id)}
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
      onDeploySucceeded={onDeploySucceeded}
      afterValidationAction={afterValidationAction}
      onBeforeQuickDeploy={onBeforeQuickDeploy}
      onGoBack={onGoBack}
      onClose={onClose}
      onDownload={onDownload}
    />
  );
};

export default DeployMetadataPackageStatusModal;
