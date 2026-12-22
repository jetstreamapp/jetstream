import { css } from '@emotion/react';
import { logger } from '@jetstream/shared/client-logger';
import { cancelDeploy } from '@jetstream/shared/data';
import { isBrowserExtension, isCanvasApp } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { DeployResult, SalesforceDeployHistoryItem, SalesforceOrgUi } from '@jetstream/types';
import {
  ComboboxWithItems,
  ConfirmationModalPromise,
  EmptyState,
  FileDownloadModal,
  fireToast,
  Grid,
  GridCol,
  Icon,
  Modal,
  OpenRoadIllustration,
  ScopedNotification,
  Spinner,
} from '@jetstream/ui';
import { fromJetstreamEvents, GroupScopedOrgsCombobox } from '@jetstream/ui-core';
import { fromAppState, googleDriveAccessState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { Fragment, FunctionComponent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDeployResultsExcelData, getHistory, getHistoryItemFile } from '../utils/deploy-metadata.utils';
import { confirmQuickDeploy, getQuickDeployedValidationIds } from '../utils/quick-deploy.utils';
import QuickDeployStatusModal from '../utils/QuickDeployStatusModal';
import { stripSalesforceErrorCode } from '../utils/useCancelDeploy';
import {
  DeployRequestRecord,
  fetchLatestDeploymentCompletedDate,
  fetchOrgDeployments,
  getOrgDeploymentQuickDeployState,
  getOrgDeploymentsErrorMessage,
  isRunningDeployment,
  ORG_DEPLOYMENTS_FILTERS,
  OrgDeploymentsFilter,
} from './org-deployments.utils';
import OrgDeploymentDetailsModal from './OrgDeploymentDetailsModal';
import OrgDeploymentsTable, { OrgDeploymentRow, toOrgDeploymentRow } from './OrgDeploymentsTable';
import PackageXmlModal from './PackageXmlModal';

const RUNNING_DEPLOYMENT_REFRESH_MS = 10_000;

const EMPTY_STATE_COPY: Record<OrgDeploymentsFilter, { headline: string; subHeading: string }> = {
  quickDeployEligible: {
    headline: 'There are no validations ready to quick deploy',
    subHeading:
      'A validation can be quick deployed for 10 days if it succeeded, ran at least one test, and no other deployment has completed in this org since.',
  },
  validations: { headline: 'There are no validations in this org', subHeading: '' },
  all: { headline: 'There are no deployments in this org', subHeading: '' },
};

interface FileDownloadState {
  data: ArrayBuffer | Record<string, any[]>;
  type: 'zip' | 'xlsx';
}

export interface OrgDeploymentsModalProps {
  initialOrg: SalesforceOrgUi;
  onClose: () => void;
}

/** Every deployment and validation in one org, whichever tool started it, with quick deploy and cancel */
export const OrgDeploymentsModal: FunctionComponent<OrgDeploymentsModalProps> = ({ initialOrg, onClose }) => {
  const { google_apiKey, google_appId, google_clientId } = useAtomValue(fromAppState.applicationCookieState);
  const { hasGoogleDriveAccess, googleShowUpgradeToPro } = useAtomValue(googleDriveAccessState);
  const orgs = useAtomValue(fromAppState.salesforceOrgsState);
  const [isSingleOrgMode] = useState(() => isBrowserExtension() || isCanvasApp());
  const [org, setOrg] = useState<SalesforceOrgUi>(initialOrg);
  // A validation that can be quick deployed is usually the newest deployment, so the full list shows it first anyway
  const [filter, setFilter] = useState<OrgDeploymentsFilter>('all');
  const [records, setRecords] = useState<DeployRequestRecord[]>([]);
  const [latestDeploymentCompletedDate, setLatestDeploymentCompletedDate] = useState<Date | null>(null);
  const [historyItems, setHistoryItems] = useState<SalesforceDeployHistoryItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [viewRow, setViewRow] = useState<OrgDeploymentRow | null>(null);
  const [quickDeployRow, setQuickDeployRow] = useState<OrgDeploymentRow | null>(null);
  const [packageXml, setPackageXml] = useState<string | null>(null);
  const [fileDownload, setFileDownload] = useState<FileDownloadState | null>(null);
  const [cancelRequestedIds, setCancelRequestedIds] = useState<Set<string>>(() => new Set());
  // Guards against a second quick deploy of the same validation, which Salesforce accepts and then fails
  const quickDeployInProgress = useRef(false);
  const loadRequestId = useRef(0);
  // Bumped after every background refresh so the next one is scheduled even when a refresh fails and nothing else changes
  const [backgroundRefreshCount, setBackgroundRefreshCount] = useState(0);

  /** A background refresh keeps the current rows on screen instead of showing the spinner */
  const loadDeployments = useCallback(
    async ({ isBackgroundRefresh = false }: { isBackgroundRefresh?: boolean } = {}) => {
      const requestId = ++loadRequestId.current;
      if (!isBackgroundRefresh) {
        setIsLoading(true);
        setErrorMessage(null);
      }
      try {
        const [deployRequests, latestDeploymentDate, history] = await Promise.all([
          fetchOrgDeployments(org, filter),
          fetchLatestDeploymentCompletedDate(org),
          getHistory(),
        ]);
        if (requestId !== loadRequestId.current) {
          return;
        }
        setRecords(deployRequests);
        setLatestDeploymentCompletedDate(latestDeploymentDate);
        setHistoryItems(history.filter(({ destinationOrg }) => destinationOrg?.uniqueId === org.uniqueId));
      } catch (ex) {
        logger.warn('[ORG DEPLOYMENTS] Unable to load deployments', getErrorMessage(ex));
        if (requestId === loadRequestId.current && !isBackgroundRefresh) {
          setRecords([]);
          setErrorMessage(getOrgDeploymentsErrorMessage(getErrorMessage(ex)));
        }
      } finally {
        if (requestId === loadRequestId.current) {
          setIsLoading(false);
        }
      }
    },
    [org, filter],
  );

  // The org or filter can change while a cancel request is pending, so the reload that follows must use the current ones
  const loadDeploymentsRef = useRef(loadDeployments);
  useEffect(() => {
    loadDeploymentsRef.current = loadDeployments;
    loadDeployments();
  }, [loadDeployments]);

  // Keep running deployments current, paused while another modal covers the list
  const hasRunningDeployments = records.some(isRunningDeployment);
  const isChildModalOpen = !!viewRow || !!quickDeployRow || !!packageXml || !!fileDownload;
  useEffect(() => {
    if (!hasRunningDeployments || isChildModalOpen || isLoading) {
      return;
    }
    const timeoutId = setTimeout(async () => {
      await loadDeployments({ isBackgroundRefresh: true });
      setBackgroundRefreshCount((prevValue) => prevValue + 1);
    }, RUNNING_DEPLOYMENT_REFRESH_MS);
    return () => clearTimeout(timeoutId);
  }, [backgroundRefreshCount, hasRunningDeployments, isChildModalOpen, isLoading, loadDeployments]);

  const rows = useMemo(() => {
    const quickDeployedValidationIds = getQuickDeployedValidationIds(historyItems);
    const historyByDeployId = new Map(
      historyItems.filter(({ results }) => results?.id).map((item) => [item.results?.id as string, item] as const),
    );
    return records
      .map((record) =>
        toOrgDeploymentRow(
          record,
          getOrgDeploymentQuickDeployState(record, { latestDeploymentCompletedDate, quickDeployedValidationIds }),
          historyByDeployId.get(record.Id),
          cancelRequestedIds.has(record.Id),
        ),
      )
      .filter(({ quickDeployState }) => filter !== 'quickDeployEligible' || quickDeployState.canQuickDeploy);
  }, [cancelRequestedIds, filter, historyItems, latestDeploymentCompletedDate, records]);

  function startQuickDeploy(row: OrgDeploymentRow) {
    quickDeployInProgress.current = true;
    setViewRow(null);
    setQuickDeployRow(row);
  }

  const handleQuickDeployFromTable = useCallback(
    async (row: OrgDeploymentRow) => {
      if (quickDeployInProgress.current) {
        return;
      }
      quickDeployInProgress.current = true;
      if (await confirmQuickDeploy(org.label)) {
        startQuickDeploy(row);
      } else {
        quickDeployInProgress.current = false;
      }
    },
    [org.label],
  );

  /** The details modal has already confirmed with the user */
  function handleQuickDeployFromDetails() {
    if (viewRow && !quickDeployInProgress.current) {
      startQuickDeploy(viewRow);
    }
  }

  function handleQuickDeployModalClose() {
    setQuickDeployRow(null);
    quickDeployInProgress.current = false;
    loadDeployments();
  }

  const handleCancel = useCallback(
    async (row: OrgDeploymentRow) => {
      const confirmed = await ConfirmationModalPromise({
        header: `Cancel ${row.record.CheckOnly ? 'validation' : 'deployment'}?`,
        content: (
          <p>
            <strong>{row.createdByName}</strong> started this {row.record.CheckOnly ? 'validation' : 'deployment'} on{' '}
            {row.createdDate.toLocaleString()}. Salesforce will stop it and roll back any changes it has made.
          </p>
        ),
        confirm: 'Cancel Deployment',
        cancel: 'Keep Deploying',
      });
      if (!confirmed) {
        return;
      }
      try {
        await cancelDeploy(org, row.id);
        // Salesforce can report the deployment as running for a while after accepting the cancel
        setCancelRequestedIds((prevValue) => new Set(prevValue).add(row.id));
        fireToast({ message: 'Salesforce is canceling the deployment. This can take a minute to finish.', type: 'success' });
      } catch (ex) {
        fireToast({ message: `The deployment could not be canceled: ${stripSalesforceErrorCode(getErrorMessage(ex))}`, type: 'error' });
      }
      loadDeploymentsRef.current();
    },
    [org],
  );

  const handleView = useCallback((row: OrgDeploymentRow) => setViewRow(row), []);

  function handleDetailsClose() {
    setViewRow(null);
    onClose();
  }

  function handleDetailsGoBack() {
    setViewRow(null);
    // a deployment that was running when it was opened may have finished since
    loadDeployments();
  }

  function handleDownloadResults(deployResults: DeployResult, deploymentUrl: string) {
    setFileDownload({ type: 'xlsx', data: getDeployResultsExcelData(deployResults, deploymentUrl) });
  }

  async function handleDownloadPackage(historyItem: SalesforceDeployHistoryItem) {
    try {
      setFileDownload({ type: 'zip', data: await getHistoryItemFile(historyItem) });
    } catch (ex) {
      logger.warn('[ORG DEPLOYMENTS] Unable to load package from history', getErrorMessage(ex));
      fireToast({ message: 'The package for this deployment is no longer available on this device.', type: 'error' });
    }
  }

  const emptyStateCopy = EMPTY_STATE_COPY[filter];

  return (
    <Fragment>
      {fileDownload && (
        <FileDownloadModal
          org={org}
          googleIntegrationEnabled={hasGoogleDriveAccess}
          googleShowUpgradeToPro={googleShowUpgradeToPro}
          google_apiKey={google_apiKey}
          google_appId={google_appId}
          google_clientId={google_clientId}
          modalHeader={fileDownload.type === 'zip' ? 'Download Package' : 'Download Deploy Results'}
          data={fileDownload.data}
          fileNameParts={[fileDownload.type === 'zip' ? 'package' : 'deploy-results']}
          allowedTypes={[fileDownload.type]}
          onModalClose={() => setFileDownload(null)}
          emitUploadToGoogleEvent={fromJetstreamEvents.emit}
        />
      )}
      {packageXml && <PackageXmlModal packageXml={packageXml} onClose={() => setPackageXml(null)} />}
      {viewRow && (
        <OrgDeploymentDetailsModal
          org={org}
          record={viewRow.record}
          quickDeployState={viewRow.quickDeployState}
          historyItem={viewRow.historyItem}
          hideModal={!!packageXml || !!fileDownload}
          onGoBack={handleDetailsGoBack}
          onClose={handleDetailsClose}
          onDownloadResults={handleDownloadResults}
          onViewPackageXml={setPackageXml}
          onDownloadPackage={handleDownloadPackage}
          onQuickDeploy={handleQuickDeployFromDetails}
        />
      )}
      {quickDeployRow && (
        <QuickDeployStatusModal
          destinationOrg={org}
          validationId={quickDeployRow.id}
          historyContext={{ sourceOrg: quickDeployRow.historyItem?.sourceOrg, metadata: quickDeployRow.historyItem?.metadata }}
          hideModal={!!fileDownload}
          onClose={handleQuickDeployModalClose}
          onDownload={handleDownloadResults}
        />
      )}
      <Modal
        testId="org-deployments-modal"
        classStyles={css`
          min-height: 70vh;
          max-height: 70vh;
        `}
        hide={isChildModalOpen}
        header="Org Deployments"
        tagline="Deployments and validations in this org from any tool, including change sets and the Salesforce CLI"
        closeOnBackdropClick={false}
        closeOnEsc={false}
        footer={
          <button className="slds-button slds-button_brand" onClick={onClose}>
            Close
          </button>
        }
        size="lg"
        onClose={onClose}
      >
        {/* Top aligned: the org picker shows a hint below its input when org groups exist, which would push it out of line */}
        <Grid verticalAlign="start" gutters wrap className="slds-m-bottom_small">
          <GridCol size={12} sizeMedium={5}>
            <GroupScopedOrgsCombobox
              label="Org"
              hideLabel={false}
              disabled={isSingleOrgMode || isLoading}
              orgs={orgs}
              selectedOrg={org}
              onSelected={setOrg}
            />
          </GridCol>
          <GridCol size={12} sizeMedium={4}>
            <ComboboxWithItems
              comboboxProps={{ label: 'Show', disabled: isLoading }}
              items={ORG_DEPLOYMENTS_FILTERS}
              selectedItemId={filter}
              onSelected={(item) => setFilter(item.value as OrgDeploymentsFilter)}
            />
          </GridCol>
          <GridCol growNone>
            {/* Empty label keeps the button level with the inputs beside it */}
            <span className="slds-form-element__label slds-show" aria-hidden="true">
              &nbsp;
            </span>
            <button className="slds-button slds-button_neutral" disabled={isLoading} onClick={() => loadDeployments()}>
              <Icon type="utility" icon="refresh" className="slds-button__icon slds-button__icon_left" omitContainer />
              Refresh
            </button>
          </GridCol>
        </Grid>
        <div className="slds-is-relative">
          {isLoading && <Spinner />}
          {errorMessage && (
            <ScopedNotification theme="error" className="slds-m-top_small">
              {errorMessage}
            </ScopedNotification>
          )}
          {!isLoading && !errorMessage && rows.length === 0 && (
            <EmptyState headline={emptyStateCopy.headline} subHeading={emptyStateCopy.subHeading} illustration={<OpenRoadIllustration />} />
          )}
          {rows.length > 0 && (
            <div
              css={css`
                height: calc(70vh - 9rem);
              `}
            >
              <OrgDeploymentsTable rows={rows} onView={handleView} onQuickDeploy={handleQuickDeployFromTable} onCancel={handleCancel} />
            </div>
          )}
        </div>
      </Modal>
    </Fragment>
  );
};

export default OrgDeploymentsModal;
