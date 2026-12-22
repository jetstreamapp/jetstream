import { checkOrgHealth } from '@jetstream/shared/data';
import { DeployMetadataTableRow, DeployOptions, DeployResult, ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import { FileDownloadModal, Icon } from '@jetstream/ui';
import { fromJetstreamEvents } from '@jetstream/ui-core';
import { applicationCookieState, googleDriveAccessState, useOperationAccess } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { Fragment, useRef, useState } from 'react';
import { convertRowsToMapOfListMetadataResults, getDeployResultsExcelData } from '../utils/deploy-metadata.utils';
import DeployMetadataToOrgConfigModal from './DeployMetadataToOrgConfigModal';
import DeployMetadataToOrgStatusModal from './DeployMetadataToOrgStatusModal';

export interface DeployMetadataToOrgProps {
  selectedOrg: SalesforceOrgUi;
  loading: boolean;
  selectedRows: Set<DeployMetadataTableRow>;
}

export const DeployMetadataToOrg = ({ selectedOrg, loading, selectedRows }: DeployMetadataToOrgProps) => {
  const { google_apiKey, google_appId, google_clientId } = useAtomValue(applicationCookieState);
  const { hasGoogleDriveAccess, googleShowUpgradeToPro } = useAtomValue(googleDriveAccessState);
  const deployAccess = useOperationAccess('metadata.deploy');
  const [configModalOpen, setConfigModalOpen] = useState(false);
  const [deployStatusModalOpen, setDeployStatusModalOpen] = useState(false);
  const [downloadResultsModalOpen, setDownloadResultsModalOpen] = useState(false);
  const [deployResultsData, setDeployResultsData] = useState<Record<string, any[]>>();

  const [destinationOrg, setDestinationOrg] = useState<SalesforceOrgUi>();
  const [isCheckingDestinationOrg, setIsCheckingDestinationOrg] = useState(false);
  // Closing the config modal invalidates the attempt so that a pending health check cannot start a deployment
  const deployAttemptId = useRef(0);
  const [destinationOrgConnectionError, setDestinationOrgConnectionError] = useState(false);
  const [deployMetadataOptions, setDeployMetadataOptions] = useState<DeployOptions | null>(null);

  const [selectedMetadata, setSelectedMetadata] = useState<Record<string, ListMetadataResult[]>>();

  function handleClick() {
    setConfigModalOpen(true);
    setSelectedMetadata(convertRowsToMapOfListMetadataResults(Array.from(selectedRows)));
  }

  function handleCloseConfigModal() {
    deployAttemptId.current++;
    setIsCheckingDestinationOrg(false);
    setConfigModalOpen(false);
    setDeployMetadataOptions(null);
  }

  async function handleDeployMetadata(destinationOrg: SalesforceOrgUi, deployOptions: DeployOptions) {
    const attemptId = ++deployAttemptId.current;
    setIsCheckingDestinationOrg(true);
    setDestinationOrgConnectionError(false);
    // Ensure destination org is valid before going through the process
    let isDestinationOrgValid = true;
    try {
      await checkOrgHealth(destinationOrg);
    } catch {
      isDestinationOrgValid = false;
    }
    if (attemptId !== deployAttemptId.current) {
      return;
    }
    setIsCheckingDestinationOrg(false);
    if (!isDestinationOrgValid) {
      setDestinationOrgConnectionError(true);
      return;
    }
    setDestinationOrg(destinationOrg);
    setDeployMetadataOptions(deployOptions);
    setConfigModalOpen(false);
    setDeployStatusModalOpen(true);
  }

  function handleGoBackFromDeploy() {
    setDeployStatusModalOpen(false);
    setConfigModalOpen(true);
  }

  function handleDeployResultsDownload(deployResults: DeployResult, deploymentUrl: string) {
    setDeployResultsData(getDeployResultsExcelData(deployResults, deploymentUrl));
    setDownloadResultsModalOpen(true);
  }

  return (
    <Fragment>
      <button
        className="slds-button slds-button_brand"
        disabled={loading || selectedRows.size === 0 || !deployAccess.allowed}
        onClick={handleClick}
        title={deployAccess.deniedReason ?? 'Deploy the selected metadata to any other org.'}
      >
        <Icon type="utility" icon="share" className="slds-button__icon slds-button__icon_left" omitContainer />
        Deploy to Different Org
      </button>
      {/* MODALS */}
      {configModalOpen && selectedMetadata && (
        <DeployMetadataToOrgConfigModal
          sourceOrg={selectedOrg}
          initialOptions={deployMetadataOptions}
          initialSelectedDestinationOrg={destinationOrg}
          selectedMetadata={selectedMetadata}
          destinationOrgConnectionError={destinationOrgConnectionError}
          isCheckingDestinationOrg={isCheckingDestinationOrg}
          onClose={handleCloseConfigModal}
          onDeploy={handleDeployMetadata}
        />
      )}
      {deployStatusModalOpen && destinationOrg && selectedMetadata && (
        <DeployMetadataToOrgStatusModal
          hideModal={downloadResultsModalOpen}
          sourceOrg={selectedOrg}
          destinationOrg={destinationOrg}
          selectedMetadata={selectedMetadata}
          deployOptions={deployMetadataOptions || {}}
          onGoBack={handleGoBackFromDeploy}
          onClose={() => setDeployStatusModalOpen(false)}
          onDownload={handleDeployResultsDownload}
        />
      )}
      {downloadResultsModalOpen && deployResultsData && (
        <FileDownloadModal
          modalHeader="Download Deploy Results"
          org={selectedOrg}
          googleIntegrationEnabled={hasGoogleDriveAccess}
          googleShowUpgradeToPro={googleShowUpgradeToPro}
          google_apiKey={google_apiKey}
          google_appId={google_appId}
          google_clientId={google_clientId}
          fileNameParts={['deploy-results']}
          allowedTypes={['xlsx']}
          data={deployResultsData}
          onModalClose={() => setDownloadResultsModalOpen(false)}
          emitUploadToGoogleEvent={fromJetstreamEvents.emit}
        />
      )}
    </Fragment>
  );
};

export default DeployMetadataToOrg;
