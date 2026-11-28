import { css } from '@emotion/react';
import { DATE_FORMATS } from '@jetstream/shared/constants';
import { DeployMetadataStatus, DeployResult, Maybe, SalesforceOrgUi } from '@jetstream/types';
import {
  AssistiveStatus,
  ConfirmationModalPromise,
  DisabledReasonButton,
  Grid,
  GridCol,
  Icon,
  Modal,
  ScopedNotification,
  TabsRef,
} from '@jetstream/ui';
import { ConfirmPageChange, DeployMetadataProgressSummary, OrgLabelBadge } from '@jetstream/ui-core';
import { useOperationAccess } from '@jetstream/ui/app-state';
import { formatDate } from 'date-fns/format';
import { Fragment, FunctionComponent, useEffect, useRef, useState } from 'react';
import DeployMetadataResultsTables from './DeployMetadataResultsTables';
import { confirmQuickDeploy, getQuickDeployExpiration, isQuickDeployableValidation } from './quick-deploy.utils';
import { canCancelDeployment, useCancelDeploy } from './useCancelDeploy';

const QUICK_DEPLOY_EXPIRATION_FORMAT = 'MMM d, h:mm a';

export interface DivWithTopMarginProps {
  children?: React.ReactNode;
}

const DivWithTopMargin: FunctionComponent<DivWithTopMarginProps> = ({ children }) => (
  <div
    css={css`
      margin-top: 0.6rem;
    `}
  >
    {children}
  </div>
);

export interface DeployMetadataStatusModalProps {
  destinationOrg: SalesforceOrgUi;
  deployLabel?: string;
  inProgressLabel?: string;
  finishedSuccessfullyLabel?: string;
  finishedPartialSuccessfullyLabel?: string;
  fallbackErrorMessageLabel?: string;
  fallbackUnknownErrorMessageLabel?: string;
  deployStatusUrl: Maybe<string>;
  loading: boolean;
  status: DeployMetadataStatus;
  results?: Maybe<DeployResult>;
  lastChecked: Maybe<Date>;
  errorMessage: Maybe<string>;
  hasError: boolean;
  // if provided, this will show links to access the metadata
  statusUrls?: React.ReactNode;
  // used to hide while download window is open
  hideModal?: boolean;
  // return a string to translate statuses into values
  getStatusValue: (value: DeployMetadataStatus) => string;
  /** The running deployment's id. When provided, the modal offers to cancel the deployment while it is in progress. */
  deployId?: Maybe<string>;
  /**
   * For a window that only watches a deployment it did not start: the in-progress state is still shown,
   * but the user can close, go back or leave the page while the deployment runs.
   */
  allowCloseWhileLoading?: boolean;
  /** When provided, a succeeded validation offers Quick Deploy; called after the user confirms */
  onQuickDeploy?: (validationResults: DeployResult) => void;
  /** Offered once a validation has succeeded, so the user can deploy what was just validated without starting over */
  afterValidationAction?: { label: string; onClick: () => void };
  /** Called once a validation has succeeded, may be called again with the same outcome */
  onValidationSucceeded?: () => void;
  onGoBack?: () => void;
  onClose: () => void;
  onDownload?: (deployResults: DeployResult, deploymentUrl: string) => void;
}

export const DeployMetadataStatusModal: FunctionComponent<DeployMetadataStatusModalProps> = ({
  destinationOrg,
  deployLabel = 'Deploy',
  inProgressLabel = 'Your items are being deployed, this may take a few minutes.',
  finishedSuccessfullyLabel = 'Your deployment has finished successfully',
  finishedPartialSuccessfullyLabel = 'Your deployment was partially successful',
  fallbackErrorMessageLabel = 'There was a problem deploying your metadata.',
  fallbackUnknownErrorMessageLabel = 'There was a problem deploying your metadata.',
  deployStatusUrl,
  loading,
  status,
  results,
  lastChecked,
  errorMessage,
  hasError,
  statusUrls,
  hideModal,
  getStatusValue,
  deployId,
  allowCloseWhileLoading = false,
  onQuickDeploy,
  afterValidationAction,
  onValidationSucceeded,
  onGoBack,
  onClose,
  onDownload,
}) => {
  const deployAccess = useOperationAccess('metadata.deploy');
  const { cancelDeployment, cancelRequested, cancelErrorMessage } = useCancelDeploy(destinationOrg, deployId);
  // Locked from the first click: Salesforce accepts a second quick deploy of the same validation and then fails that job
  const [quickDeployLocked, setQuickDeployLocked] = useState(false);

  // A deploy this window started must be seen through to the end so its outcome is recorded
  const isLocked = loading && !allowCloseWhileLoading;
  const isCanceling = loading && (cancelRequested || results?.status === 'Canceling');
  const showCancel = !!deployId && (isCanceling || canCancelDeployment(loading, deployId, results));
  const showQuickDeploy = !!onQuickDeploy && !loading && isQuickDeployableValidation(results);
  // Salesforce will not quick deploy a validation that ran no tests, so say why the button is missing
  const showNoTestsNote =
    !!onQuickDeploy && !loading && !!results?.done && results.checkOnly && results.status === 'Succeeded' && !results.runTestsEnabled;
  const quickDeployExpiresAt = showQuickDeploy && results ? getQuickDeployExpiration(results) : null;

  const validationSucceeded = !loading && !!results?.done && !!results.checkOnly && results.status === 'Succeeded';
  useEffect(() => {
    if (validationSucceeded) {
      onValidationSucceeded?.();
    }
  }, [onValidationSucceeded, validationSucceeded]);
  // The status column updates in place as the deployment is polled and the tabs switch on their own —
  // mirror the visible outcome into a live region
  let statusAnnouncement = '';
  if (status !== 'idle') {
    statusAnnouncement = `${inProgressLabel} Status: ${getStatusValue(status)}`;
  } else if (results) {
    if (results.status === 'Succeeded') {
      statusAnnouncement = finishedSuccessfullyLabel;
    } else if (results.status === 'SucceededPartial') {
      statusAnnouncement = finishedPartialSuccessfullyLabel;
    } else if (results.status === 'Canceled') {
      statusAnnouncement = 'This deployment was canceled';
    } else {
      statusAnnouncement = errorMessage || fallbackErrorMessageLabel;
    }
  } else if (hasError) {
    statusAnnouncement = errorMessage || fallbackUnknownErrorMessageLabel;
  }
  const [hasErrors, setHasErrors] = useState(false);
  const tabsRef = useRef<TabsRef>(null);
  // when errors are encountered for the first time, focus the errors tab
  useEffect(() => {
    const componentFailures = results?.details?.componentFailures;
    if (componentFailures && componentFailures.length > 0 && !hasErrors && tabsRef.current) {
      setHasErrors(true);
      tabsRef.current?.changeTab('component-errors');
    }
  }, [hasErrors, results]);

  function handleGoBack() {
    onGoBack && onGoBack();
  }

  async function handleCancelDeployment() {
    const confirmed = await ConfirmationModalPromise({
      header: 'Cancel deployment?',
      content: 'Salesforce will stop the deployment and roll back any changes it has made. This can take a minute to finish.',
      confirm: 'Cancel Deployment',
      cancel: 'Keep Deploying',
    });
    if (confirmed) {
      cancelDeployment();
    }
  }

  async function handleQuickDeploy() {
    if (!onQuickDeploy || !isQuickDeployableValidation(results) || quickDeployLocked) {
      return;
    }
    setQuickDeployLocked(true);
    const confirmed = await confirmQuickDeploy(destinationOrg.label);
    if (confirmed) {
      // The lock stays on - the caller replaces this modal with the quick deploy
      onQuickDeploy(results);
    } else {
      setQuickDeployLocked(false);
    }
  }

  return (
    <Modal
      classStyles={css`
        min-height: 50vh;
        max-height: 50vh;
      `}
      hide={hideModal}
      header="Deploy Metadata"
      closeDisabled={isLocked}
      closeOnBackdropClick={false}
      closeOnEsc={false}
      tagline={
        <div className="slds-align_absolute-center">
          Deploy to <OrgLabelBadge org={destinationOrg} />
        </div>
      }
      footer={
        <Grid align="spread">
          <div>
            {onDownload && (
              <button
                className="slds-button slds-button_neutral"
                disabled={!results?.done}
                onClick={() => {
                  results && onDownload(results, `${destinationOrg.instanceUrl}${deployStatusUrl}`);
                }}
              >
                <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
                Download Results
              </button>
            )}
          </div>
          <Grid>
            {showCancel && (
              <DisabledReasonButton
                className="slds-button slds-button_text-destructive"
                // the tooltip wraps the button in a span, so SLDS's spacing between sibling buttons does not apply
                tooltipClassName="slds-m-right_x-small"
                disabled={isCanceling || !deployAccess.allowed}
                disabledReason={isCanceling ? undefined : deployAccess.deniedReason}
                onClick={() => handleCancelDeployment()}
              >
                {isCanceling ? 'Canceling...' : 'Cancel Deployment'}
              </DisabledReasonButton>
            )}
            {showQuickDeploy && (
              <DisabledReasonButton
                className="slds-button slds-button_neutral"
                tooltipClassName="slds-m-right_x-small"
                disabled={quickDeployLocked || !deployAccess.allowed}
                disabledReason={deployAccess.deniedReason}
                tooltip="Deploy the validated components without running tests again"
                onClick={() => handleQuickDeploy()}
              >
                <Icon type="utility" icon="upload" className="slds-button__icon slds-button__icon_left" omitContainer />
                Quick Deploy
              </DisabledReasonButton>
            )}
            {onGoBack && (
              <button className="slds-button slds-button_neutral" onClick={() => handleGoBack()} disabled={isLocked}>
                <Icon type="utility" icon="back" className="slds-button__icon slds-button__icon_left" omitContainer />
                Go Back
              </button>
            )}
            {afterValidationAction && validationSucceeded ? (
              <Fragment>
                <button className="slds-button slds-button_neutral" onClick={() => onClose()}>
                  Close
                </button>
                <button className="slds-button slds-button_brand" onClick={afterValidationAction.onClick}>
                  {afterValidationAction.label}
                </button>
              </Fragment>
            ) : (
              <button className="slds-button slds-button_brand" onClick={() => onClose()} disabled={isLocked}>
                Close
              </button>
            )}
          </Grid>
        </Grid>
      }
      size="lg"
      onClose={onClose}
    >
      <div
        className="slds-is-relative slds-m-vertical_small"
        css={css`
          min-height: 225px;
        `}
      >
        <ConfirmPageChange actionInProgress={isLocked} />
        <Grid>
          <GridCol
            growNone
            className="slds-m-right_xx-small"
            css={css`
              min-width: 265px;
            `}
          >
            <AssistiveStatus message={statusAnnouncement} />
            {status !== 'idle' && (
              <DivWithTopMargin>
                <div>{inProgressLabel}</div>
                <p>
                  <strong>Status:</strong> {isCanceling ? 'Canceling deployment' : getStatusValue(status)}
                </p>
                {lastChecked && (
                  <p className="slds-text-body_small slds-text-color_weak slds-m-bottom_xx-small">
                    {formatDate(lastChecked, DATE_FORMATS.HH_MM_SS_a)}
                  </p>
                )}
              </DivWithTopMargin>
            )}
            {status === 'idle' && results && (
              <Fragment>
                {results.status === 'Succeeded' && (
                  <DivWithTopMargin>
                    <div className="slds-text-color_success">
                      {finishedSuccessfullyLabel}
                      <Icon
                        type="utility"
                        icon="success"
                        className="slds-icon slds-icon-text-success slds-icon_x-small slds-m-left_xx-small"
                        containerClassname="slds-icon_container slds-icon-utility-success"
                        description="deployed successfully"
                      />
                    </div>
                    <p>
                      <strong>Status:</strong> {results.status}
                    </p>
                  </DivWithTopMargin>
                )}
                {results.status === 'SucceededPartial' && (
                  <DivWithTopMargin>
                    <div>
                      {finishedPartialSuccessfullyLabel}
                      <Icon
                        type="utility"
                        icon="warning"
                        className="slds-icon slds-icon-text-warning slds-icon_x-small slds-m-left_xx-small"
                        containerClassname="slds-icon_container slds-icon-utility-success"
                        description="deployed with partial success"
                      />
                    </div>
                    <p>
                      <strong>Status:</strong> {results.status}
                    </p>
                  </DivWithTopMargin>
                )}
                {results.status === 'Canceled' && (
                  <DivWithTopMargin>
                    <div>
                      This deployment was canceled
                      <Icon
                        type="utility"
                        icon="ban"
                        className="slds-icon slds-icon-text-default slds-icon_x-small slds-m-left_xx-small"
                        containerClassname="slds-icon_container"
                        description="deployment canceled"
                      />
                    </div>
                    {results.canceledByName && <p className="slds-text-color_weak">Canceled by {results.canceledByName}</p>}
                    <p>
                      <strong>Status:</strong> {results.status}
                    </p>
                  </DivWithTopMargin>
                )}
                {results.status !== 'Succeeded' && results.status !== 'SucceededPartial' && results.status !== 'Canceled' && (
                  <DivWithTopMargin>
                    <div className="slds-text-color_error">
                      {errorMessage || fallbackErrorMessageLabel}
                      <Icon
                        type="utility"
                        icon="error"
                        className="slds-icon slds-icon-text-error slds-icon_x-small slds-m-left_xx-small"
                        containerClassname="slds-icon_container slds-icon-utility-error"
                        description="There was an error with the deployment"
                      />
                    </div>
                    <p>
                      <strong>Status:</strong> {results.status}
                    </p>
                  </DivWithTopMargin>
                )}
              </Fragment>
            )}
            {status === 'idle' && !results && hasError && (
              <DivWithTopMargin>
                <div className="slds-text-color_error">
                  {errorMessage || fallbackUnknownErrorMessageLabel}
                  <Icon
                    type="utility"
                    icon="error"
                    className="slds-icon slds-icon-text-error slds-icon_x-small slds-m-left_xx-small"
                    containerClassname="slds-icon_container slds-icon-utility-error"
                    description="There was an error with the deployment"
                  />
                </div>
              </DivWithTopMargin>
            )}
            {cancelErrorMessage && (
              <ScopedNotification theme="warning" className="slds-m-top_small">
                {cancelErrorMessage}
              </ScopedNotification>
            )}
            {statusUrls}
            {results && (
              <Grid className="slds-m-top_large">
                <DeployMetadataProgressSummary
                  className="slds-m-right_large"
                  title={`${results.checkOnly ? 'Validate' : deployLabel} Results`}
                  status={results.status}
                  totalProcessed={results.numberComponentsDeployed}
                  totalErrors={results.numberComponentErrors || results.details?.componentFailures?.length || 0}
                  totalItems={results.numberComponentsTotal}
                />
                {results.runTestsEnabled && (
                  <DeployMetadataProgressSummary
                    title="Unit Test Results"
                    status={results.status}
                    totalProcessed={results.numberTestsCompleted}
                    totalErrors={results.numberTestErrors + (results.details?.runTestResult?.codeCoverageWarnings?.length || 0)}
                    totalItems={results.numberTestsTotal + (results.details?.runTestResult?.codeCoverageWarnings?.length || 0)}
                  />
                )}
              </Grid>
            )}
            {quickDeployExpiresAt && (
              <div className="slds-m-top_medium" data-testid="quick-deploy-expiration">
                <p>Quick deploy until {formatDate(quickDeployExpiresAt, QUICK_DEPLOY_EXPIRATION_FORMAT)}</p>
                <p className="slds-text-body_small slds-text-color_weak">Unless another deployment completes in this org first</p>
              </div>
            )}
            {showNoTestsNote && (
              <p className="slds-m-top_medium slds-text-body_small slds-text-color_weak" data-testid="quick-deploy-no-tests">
                Quick deploy is not available because no tests ran during this validation.
              </p>
            )}
          </GridCol>
          <GridCol grow className="slds-scrollable">
            {results && <DeployMetadataResultsTables results={results} />}
          </GridCol>
        </Grid>
      </div>
    </Modal>
  );
};

export default DeployMetadataStatusModal;
