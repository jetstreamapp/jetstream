import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { hasModifierKey, isHKey, tracker, useGlobalEventHandler } from '@jetstream/shared/ui-utils';
import { DeployResult, SalesforceDeployHistoryItem, SalesforceDeploymentHistoryOrg, SalesforceOrgUi } from '@jetstream/types';
import {
  EmptyState,
  FileDownloadModal,
  Icon,
  KeyboardShortcut,
  Modal,
  OpenRoadIllustration,
  ScopedNotification,
  Spinner,
  Tooltip,
  fireToast,
  getAriaKeyshortcuts,
  getModifierKey,
} from '@jetstream/ui';
import { ConfirmPageChange, fromJetstreamEvents } from '@jetstream/ui-core';
import { fromAppState, googleDriveAccessState, selectedOrgState } from '@jetstream/ui/app-state';
import classNames from 'classnames';
import { useAtomValue } from 'jotai';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import OrgDeploymentsModal from '../org-deployments/OrgDeploymentsModal';
import { getDeployResultsExcelData, getHistory, getHistoryItemFile } from '../utils/deploy-metadata.utils';
import { confirmQuickDeploy, getHistoryQuickDeployState, getQuickDeployedValidationIds } from '../utils/quick-deploy.utils';
import QuickDeployStatusModal from '../utils/QuickDeployStatusModal';
import { useLatestDeploymentDates } from '../utils/useLatestDeploymentDates';
import DeployMetadataHistoryTable from './DeployMetadataHistoryTable';
import DeployMetadataHistoryViewResults from './DeployMetadataHistoryViewResults';

// If the org was deleted or is not available, then stub out what we can
function getPlaceholderOrg(org: SalesforceDeploymentHistoryOrg) {
  const [orgId, userId] = org.uniqueId.split('-');
  return {
    uniqueId: org.uniqueId,
    label: org.label,
    filterText: '',
    accessToken: '',
    instanceUrl: 'https://login.salesforce.com',
    loginUrl: 'https://login.salesforce.com',
    userId,
    email: '',
    organizationId: orgId,
    username: org.label,
    displayName: org.label,
  };
}

interface DeployMetadataHistoryModalProps {
  className?: string;
}

export const DeployMetadataHistoryModal = ({ className }: DeployMetadataHistoryModalProps) => {
  const { serverUrl, google_apiKey, google_appId, google_clientId } = useAtomValue(fromAppState.applicationCookieState);
  const { hasGoogleDriveAccess, googleShowUpgradeToPro } = useAtomValue(googleDriveAccessState);
  const [isOpen, setIsOpen] = useState(false);
  const [downloadPackageModalState, setDownloadPackageModalState] = useState<{
    open: boolean;
    org: SalesforceOrgUi | null;
    data: ArrayBuffer | null;
  }>({
    open: false,
    org: null,
    data: null,
  });
  const [viewItemModalState, setViewItemModalState] = useState<{
    open: boolean;
    org: SalesforceOrgUi | null;
    item: SalesforceDeployHistoryItem | null;
  }>({
    open: false,
    org: null,
    item: null,
  });
  const [downloadItemModalState, setDownloadItemModalState] = useState<{
    open: boolean;
    org: SalesforceOrgUi | null;
    data: Record<string, any[]> | null;
  }>({
    open: false,
    org: null,
    data: null,
  });
  const [quickDeployModalState, setQuickDeployModalState] = useState<{
    org: SalesforceOrgUi;
    item: SalesforceDeployHistoryItem;
  } | null>(null);
  // Guards against a second quick deploy of the same validation, which Salesforce accepts and then fails
  const quickDeployInProgress = useRef(false);
  const [historyItems, setHistoryItems] = useState<SalesforceDeployHistoryItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setError] = useState<string | null>(null);
  const orgsById = useAtomValue(fromAppState.salesforceOrgsById);
  const selectedOrg = useAtomValue(selectedOrgState);
  const [isOrgDeploymentsOpen, setIsOrgDeploymentsOpen] = useState(false);
  const quickDeployedValidationIds = useMemo(() => getQuickDeployedValidationIds(historyItems), [historyItems]);
  const latestDeploymentByOrgId = useLatestDeploymentDates(historyItems, orgsById);
  const getQuickDeployState = useCallback(
    (item: SalesforceDeployHistoryItem) =>
      getHistoryQuickDeployState(item, {
        quickDeployedValidationIds,
        isOrgConnected: !!orgsById[item.destinationOrg?.uniqueId],
        latestDeploymentCompletedDate: latestDeploymentByOrgId[item.destinationOrg?.uniqueId],
      }),
    [latestDeploymentByOrgId, orgsById, quickDeployedValidationIds],
  );

  const onKeydown = useCallback(
    (event: KeyboardEvent) => {
      if (!isOpen && hasModifierKey(event as any) && isHKey(event as any)) {
        event.stopPropagation();
        event.preventDefault();
        handleToggleOpen(true);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isOpen],
  );

  useGlobalEventHandler('keydown', onKeydown);

  const loadHistory = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const items = await getHistory();
      logger.log('[DEPLOY HISTORY]', { items });
      setHistoryItems(items);
    } catch (ex) {
      logger.warn('Failed to get deploy history', ex);
      setError('There was an error retrieving your history.');
      tracker.error('Failed to get deploy history', ex);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      loadHistory();
    }
  }, [isOpen, loadHistory]);

  function handleToggleOpen(open: boolean) {
    setIsOpen(open);
  }

  async function handleDownload(item: SalesforceDeployHistoryItem) {
    try {
      logger.log('[DEPLOY HISTORY] Selected Item for download', { item });
      const file = await getHistoryItemFile(item);
      setDownloadPackageModalState({
        open: true,
        org: orgsById[item.destinationOrg.uniqueId] || getPlaceholderOrg(item.destinationOrg),
        data: file,
      });
    } catch (ex) {
      logger.warn('Failed to download deploy history item', ex);
      tracker.error('Failed to download deploy history item', ex);
      fireToast({
        message: 'There was an error downloading your file.',
        type: 'error',
      });
    }
  }

  function handleDownloadModalClose() {
    setDownloadPackageModalState({ open: false, org: null, data: null });
  }

  async function handleViewModalOpen(item: SalesforceDeployHistoryItem) {
    try {
      logger.log('[DEPLOY HISTORY] Selected Item to view', { item });
      setViewItemModalState({
        open: true,
        org: orgsById[item.destinationOrg.uniqueId] || getPlaceholderOrg(item.destinationOrg),
        item,
      });
    } catch (ex) {
      logger.warn('Failed to view history', ex);
      tracker.error('Failed to view history', ex);
      fireToast({
        message: 'Oops. There was a problem opening your history',
        type: 'error',
      });
    }
  }

  function handleViewModalClose() {
    setViewItemModalState({ open: false, org: null, item: null });
    handleToggleOpen(false);
  }

  function handleViewModalGoBack() {
    setViewItemModalState({ open: false, org: null, item: null });
  }

  /** Initiated from view modal */
  function handleDownloadResults() {
    if (viewItemModalState.org && viewItemModalState.item?.results) {
      setDownloadItemModalState({
        open: true,
        org: viewItemModalState.org,
        data: getDeployResultsExcelData(
          viewItemModalState.item.results,
          `${viewItemModalState.org.instanceUrl}${viewItemModalState.item.url}`,
        ),
      });
      setViewItemModalState({ open: false, org: null, item: null });
    }
  }

  function handleDownloadResultsModalClose() {
    setDownloadItemModalState({ open: false, org: null, data: null });
  }

  function startQuickDeploy(org: SalesforceOrgUi, item: SalesforceDeployHistoryItem) {
    quickDeployInProgress.current = true;
    setViewItemModalState({ open: false, org: null, item: null });
    setQuickDeployModalState({ org, item });
  }

  async function handleQuickDeployFromTable(item: SalesforceDeployHistoryItem) {
    const org = orgsById[item.destinationOrg.uniqueId];
    if (!org || !item.results || quickDeployInProgress.current) {
      return;
    }
    quickDeployInProgress.current = true;
    if (await confirmQuickDeploy(org.label)) {
      startQuickDeploy(org, item);
    } else {
      quickDeployInProgress.current = false;
    }
  }

  /** The status modal has already confirmed with the user */
  function handleQuickDeployFromView() {
    const { item } = viewItemModalState;
    const org = item && orgsById[item.destinationOrg.uniqueId];
    if (!org || !item || quickDeployInProgress.current) {
      return;
    }
    startQuickDeploy(org, item);
  }

  function handleQuickDeployDownloadResults(deployResults: DeployResult, deploymentUrl: string) {
    if (quickDeployModalState) {
      setDownloadItemModalState({
        open: true,
        org: quickDeployModalState.org,
        data: getDeployResultsExcelData(deployResults, deploymentUrl),
      });
    }
  }

  function handleQuickDeployModalClose() {
    setQuickDeployModalState(null);
    quickDeployInProgress.current = false;
    // Picks up the new quick deploy entry, which also marks its validation as quick deployed
    loadHistory();
  }

  const viewItemQuickDeployState = viewItemModalState.item && getQuickDeployState(viewItemModalState.item);

  return (
    <Fragment>
      <Tooltip
        content={
          <div className="slds-p-bottom_small">
            <KeyboardShortcut inverse keys={[getModifierKey(), 'h']} />
          </div>
        }
      >
        <button
          className={classNames('slds-button slds-button_neutral', className)}
          aria-haspopup="true"
          aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'h'])}
          title="View deployment history"
          onClick={() => handleToggleOpen(true)}
        >
          <Icon type="utility" icon="date_time" className="slds-button__icon slds-button__icon_left" omitContainer />
          <span>History</span>
        </button>
      </Tooltip>
      {downloadPackageModalState.open && downloadPackageModalState.org && downloadPackageModalState.data && (
        <FileDownloadModal
          org={downloadPackageModalState.org}
          googleIntegrationEnabled={hasGoogleDriveAccess}
          googleShowUpgradeToPro={googleShowUpgradeToPro}
          google_apiKey={google_apiKey}
          google_appId={google_appId}
          google_clientId={google_clientId}
          modalHeader="Download Package"
          data={downloadPackageModalState.data}
          fileNameParts={['package']}
          allowedTypes={['zip']}
          onModalClose={() => handleDownloadModalClose()}
          emitUploadToGoogleEvent={fromJetstreamEvents.emit}
        />
      )}
      {downloadItemModalState.open && downloadItemModalState.org && downloadItemModalState.data && (
        <FileDownloadModal
          org={downloadItemModalState.org}
          googleIntegrationEnabled={hasGoogleDriveAccess}
          googleShowUpgradeToPro={googleShowUpgradeToPro}
          modalHeader="Download Deploy Results"
          google_apiKey={google_apiKey}
          google_appId={google_appId}
          google_clientId={google_clientId}
          fileNameParts={['deploy-results']}
          allowedTypes={['xlsx']}
          data={downloadItemModalState.data}
          onModalClose={() => handleDownloadResultsModalClose()}
          emitUploadToGoogleEvent={fromJetstreamEvents.emit}
        />
      )}
      {viewItemModalState.open && viewItemModalState.org && viewItemModalState.item && (
        <DeployMetadataHistoryViewResults
          item={viewItemModalState.item}
          destinationOrg={viewItemModalState.org}
          serverUrl={serverUrl}
          onGoBack={handleViewModalGoBack}
          onClose={handleViewModalClose}
          onDownload={handleDownloadResults}
          onQuickDeploy={viewItemQuickDeployState?.canQuickDeploy ? handleQuickDeployFromView : undefined}
        />
      )}
      {quickDeployModalState?.item.results && (
        <QuickDeployStatusModal
          destinationOrg={quickDeployModalState.org}
          validationId={quickDeployModalState.item.results.id}
          historyContext={{ sourceOrg: quickDeployModalState.item.sourceOrg, metadata: quickDeployModalState.item.metadata }}
          hideModal={downloadItemModalState.open}
          onClose={handleQuickDeployModalClose}
          onDownload={handleQuickDeployDownloadResults}
        />
      )}
      {isOrgDeploymentsOpen && selectedOrg && (
        <OrgDeploymentsModal
          initialOrg={selectedOrg}
          onClose={() => {
            setIsOrgDeploymentsOpen(false);
            loadHistory();
          }}
        />
      )}
      {isOpen && (
        <Modal
          classStyles={css`
            min-height: 70vh;
            max-height: 70vh;
          `}
          hide={
            downloadPackageModalState.open ||
            viewItemModalState.open ||
            downloadItemModalState.open ||
            !!quickDeployModalState ||
            isOrgDeploymentsOpen
          }
          header="Deploy History"
          tagline={
            selectedOrg && (
              <span>
                Deployments made with Jetstream on this device.{' '}
                <button
                  type="button"
                  className="slds-button slds-button_reset slds-text-link"
                  onClick={() => setIsOrgDeploymentsOpen(true)}
                >
                  View every deployment in an org
                </button>
              </span>
            )
          }
          closeDisabled={false}
          closeOnBackdropClick={false}
          closeOnEsc={false}
          footer={
            <button className="slds-button slds-button_brand" onClick={() => handleToggleOpen(false)} disabled={false}>
              Close
            </button>
          }
          size="lg"
          onClose={() => handleToggleOpen(false)}
        >
          <div className="slds-is-relative slds-scrollable_x">
            <ConfirmPageChange actionInProgress={false} />
            {isLoading && <Spinner />}
            {historyItems?.length === 0 && !isLoading && !errorMessage && (
              <EmptyState headline="You don't have any deployment history" illustration={<OpenRoadIllustration />}></EmptyState>
            )}
            {errorMessage && (
              <div className="slds-m-around-medium">
                <ScopedNotification theme="error" className="slds-m-top_medium">
                  {errorMessage}
                </ScopedNotification>
              </div>
            )}
            {!!historyItems?.length && (
              <div
                css={css`
                  height: calc(70vh - 2rem);
                `}
              >
                <DeployMetadataHistoryTable
                  items={historyItems}
                  orgsById={orgsById}
                  onDownload={handleDownload}
                  onView={handleViewModalOpen}
                  onQuickDeploy={handleQuickDeployFromTable}
                  getQuickDeployState={getQuickDeployState}
                />
              </div>
            )}
          </div>
        </Modal>
      )}
    </Fragment>
  );
};

export default DeployMetadataHistoryModal;
