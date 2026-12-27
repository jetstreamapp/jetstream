import { useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { DeployOptions, DeployResult, ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import { SalesforceLogin } from '@jetstream/ui';
import { applicationCookieState, selectSkipFrontdoorAuth } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { Fragment, FunctionComponent, useCallback, useEffect, useState } from 'react';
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
  afterValidationAction?: { label: string; disabled?: boolean; onClick: () => void };
  /** Set to false when a deploy must not start straight from the validation results, e.g. while a backup is owed */
  allowQuickDeploy?: boolean;
  /**
   * The base64 zip of an earlier retrieve of the same components, which is deployed instead of retrieving them again.
   * Used to deploy exactly what was validated, the source org may have changed since.
   */
  packageToDeploy?: string | null;
  /**
   * Called once a validation has succeeded with the package that was validated, may be called again with the same
   * outcome. The package is null when it is too large to be deployed from the browser.
   */
  onValidationSucceeded?: (validatedPackage: string | null, results: DeployResult) => void;
  /** Called once the components were deployed (not only validated), may be called again with the same outcome */
  onDeploySucceeded?: (results: DeployResult) => void;
  /** Runs after the user has confirmed a quick deploy, resolve with false to stop it */
  onBeforeQuickDeploy?: () => Promise<boolean>;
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
  packageToDeploy,
  onValidationSucceeded,
  onDeploySucceeded,
  onBeforeQuickDeploy,
  onGoBack,
  onClose,
  onDownload,
}) => {
  const { serverUrl } = useAtomValue(applicationCookieState);
  const skipFrontDoorAuth = useAtomValue(selectSkipFrontdoorAuth);
  const [deployStatusUrl, setDeployStatusUrl] = useState<string | null>(null);
  const [quickDeployValidationId, setQuickDeployValidationId] = useState<string | null>(null);
  const { deployMetadata, getDeployedPackage, results, deployId, loading, status, lastChecked, hasError, errorMessage } =
    useDeployMetadataBetweenOrgs(sourceOrg, destinationOrg, selectedMetadata, deployOptions, packageToDeploy);

  const handleValidationSucceeded = useCallback(() => {
    if (results) {
      onValidationSucceeded?.(getDeployedPackage(), results);
    }
  }, [getDeployedPackage, onValidationSucceeded, results]);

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
        onDeploySucceeded={onDeploySucceeded}
        onClose={onClose}
        onDownload={onDownload}
      />
    );
  }

  return (
    <DeployMetadataStatusModal
      destinationOrg={destinationOrg}
      isValidation={Boolean(deployOptions.checkOnly)}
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
      onValidationSucceeded={handleValidationSucceeded}
      onDeploySucceeded={onDeploySucceeded}
      onBeforeQuickDeploy={onBeforeQuickDeploy}
      onGoBack={onGoBack}
      onClose={onClose}
      onDownload={onDownload}
    />
  );
};

export default DeployMetadataToOrgStatusModal;
