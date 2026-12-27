import { DeployOptions, DeployResult, ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import { ConfirmationModalPromise, FileDownloadModal } from '@jetstream/ui';
import { fromJetstreamEvents } from '@jetstream/ui-core';
import { applicationCookieState, googleDriveAccessState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { Fragment, FunctionComponent, useEffect, useRef, useState } from 'react';
import { getDeployResultsExcelData } from '../utils/deploy-metadata.utils';
import DeleteMetadataConfigModal from './DeleteMetadataConfigModal';
import DeleteMetadataStatusModal from './DeleteMetadataStatusModal';

export interface DeleteMetadataModalProps {
  selectedOrg: SalesforceOrgUi;
  selectedMetadata: Record<string, ListMetadataResult[]>;
  initialDeployOptions?: DeployOptions;
  /**
   * Runs right before anything is deleted, not for a validation. Resolve with a reason to stop the deletion, e.g. because
   * the components have changed since they were chosen.
   */
  getReasonNotToDelete?: () => Promise<string | null>;
  /** Called once the components were deleted, may be called again with the same outcome */
  onDeleted?: (results: DeployResult) => void;
  onClose: () => void;
}

export const DeleteMetadataModal: FunctionComponent<DeleteMetadataModalProps> = ({
  selectedOrg,
  selectedMetadata,
  initialDeployOptions,
  getReasonNotToDelete,
  onDeleted,
  onClose,
}) => {
  const { google_apiKey, google_appId, google_clientId, defaultApiVersion } = useAtomValue(applicationCookieState);
  const { hasGoogleDriveAccess, googleShowUpgradeToPro } = useAtomValue(googleDriveAccessState);
  const [configModalOpen, setConfigModalOpen] = useState<boolean>(true);
  const [deployStatusModalOpen, setDeployStatusModalOpen] = useState<boolean>(false);
  const [downloadResultsModalOpen, setDownloadResultsModalOpen] = useState<boolean>(false);
  const [downloadPackageModalOpen, setDownloadPackageModalOpen] = useState<boolean>(false);
  const [file, setFile] = useState<ArrayBuffer>();
  const [deployOptions, setDeployOptions] = useState<DeployOptions | undefined>(initialDeployOptions);
  const [deployResultsData, setDeployResultsData] = useState<Record<string, any[]>>();

  const [deployRunId, setDeployRunId] = useState(0);
  const [isCheckingOrg, setIsCheckingOrg] = useState(false);
  const [stoppedReason, setStoppedReason] = useState<string | null>(null);
  // Going back or closing while the org is being checked must not be followed by a deletion
  const checkIdRef = useRef(0);

  useEffect(() => {
    return () => {
      checkIdRef.current += 1;
    };
  }, []);

  /** Resolves with false when the deletion has to be stopped, the user is then back where they can review it */
  async function confirmDeletionIsCurrent(): Promise<boolean> {
    setStoppedReason(null);
    if (!getReasonNotToDelete) {
      return true;
    }
    const checkId = ++checkIdRef.current;
    setIsCheckingOrg(true);
    const reason = await getReasonNotToDelete();
    if (checkIdRef.current !== checkId) {
      return false;
    }
    setIsCheckingOrg(false);
    if (reason) {
      setStoppedReason(reason);
      setDeployStatusModalOpen(false);
      setConfigModalOpen(true);
      return false;
    }
    return true;
  }

  async function handleDeploy(file: ArrayBuffer, deployOptions: DeployOptions) {
    setFile(file);
    if (!deployOptions.checkOnly && !(await confirmDeletionIsCurrent())) {
      return;
    }
    setDeployOptions(deployOptions);
    setStoppedReason(null);
    setDeployRunId((previous) => previous + 1);
    setConfigModalOpen(false);
    setDeployStatusModalOpen(true);
  }

  async function handleDeleteAfterValidation() {
    if (!file || !deployOptions) {
      return;
    }
    const confirmed = await ConfirmationModalPromise({
      header: 'Delete the validated components?',
      content: (
        <p>
          The components from this validation will be deleted from <strong>{selectedOrg.label}</strong>.
        </p>
      ),
      confirm: 'Delete',
    });
    if (confirmed) {
      await handleDeploy(file, { ...deployOptions, checkOnly: false });
    }
  }

  function handleGoBackFromDeploy() {
    checkIdRef.current += 1;
    setIsCheckingOrg(false);
    setDeployStatusModalOpen(false);
    setConfigModalOpen(true);
  }

  function handleDeployResultsDownload(deployResults: DeployResult, deploymentUrl: string) {
    setDeployResultsData(getDeployResultsExcelData(deployResults, deploymentUrl));
    setDownloadResultsModalOpen(true);
  }

  function handleDownloadPackage(file: ArrayBuffer) {
    setFile(file);
    setConfigModalOpen(false);
    setDownloadPackageModalOpen(true);
  }

  return (
    <Fragment>
      {/* MODALS */}
      {configModalOpen && (
        <DeleteMetadataConfigModal
          selectedOrg={selectedOrg}
          defaultApiVersion={defaultApiVersion}
          selectedMetadata={selectedMetadata}
          initialOptions={deployOptions}
          stoppedReason={stoppedReason}
          isCheckingOrg={isCheckingOrg}
          onClose={() => onClose()}
          onDeploy={handleDeploy}
          onDownloadPackage={handleDownloadPackage}
        />
      )}
      {deployStatusModalOpen && deployOptions && file && (
        <DeleteMetadataStatusModal
          key={deployRunId}
          destinationOrg={selectedOrg}
          deployOptions={deployOptions}
          file={file}
          hideModal={downloadResultsModalOpen}
          onDeploySucceeded={onDeleted}
          afterValidationAction={{
            label: isCheckingOrg ? 'Checking for changes...' : `Delete from ${selectedOrg.label}`,
            disabled: isCheckingOrg,
            onClick: handleDeleteAfterValidation,
          }}
          onBeforeQuickDeploy={confirmDeletionIsCurrent}
          onGoBack={handleGoBackFromDeploy}
          onClose={onClose}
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
      {downloadPackageModalOpen && file && (
        <FileDownloadModal
          modalHeader="Download Deletion Package"
          org={selectedOrg}
          googleIntegrationEnabled={hasGoogleDriveAccess}
          googleShowUpgradeToPro={googleShowUpgradeToPro}
          google_apiKey={google_apiKey}
          google_appId={google_appId}
          google_clientId={google_clientId}
          fileNameParts={['destructive-package']}
          allowedTypes={['zip']}
          data={file}
          onModalClose={() => {
            setDownloadPackageModalOpen(false);
            setConfigModalOpen(true);
          }}
          emitUploadToGoogleEvent={fromJetstreamEvents.emit}
        />
      )}
    </Fragment>
  );
};

export default DeleteMetadataModal;
