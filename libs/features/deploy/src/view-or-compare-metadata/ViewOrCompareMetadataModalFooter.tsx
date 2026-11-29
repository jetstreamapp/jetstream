import { css } from '@emotion/react';
import { DisabledReasonButton, Icon, modalFooterButtonRowStyles, modalFooterSplitStyles } from '@jetstream/ui';
import { useOperationAccess } from '@jetstream/ui/app-state';
import { FunctionComponent } from 'react';
import { OrgType } from './viewOrCompareMetadataTypes';

export interface ViewOrCompareMetadataModalFooterProps {
  hasSourceMetadata: boolean;
  hasTargetMetadata: boolean;
  hasTargetMetadataContent: boolean;
  sourceLoading: boolean;
  sourceLastChecked: Date | null;
  targetLoading: boolean;
  targetLastChecked: Date | null;
  isSingleOrgMode: boolean;
  reloadMetadata?: () => void;
  onDownloadPackage: (which: OrgType) => void;
  onExportSummary: () => void;
  onDeployToTarget: () => void;
  onClose: () => void;
}

export const ViewOrCompareMetadataModalFooter: FunctionComponent<ViewOrCompareMetadataModalFooterProps> = ({
  hasSourceMetadata,
  hasTargetMetadata,
  hasTargetMetadataContent,
  sourceLoading,
  sourceLastChecked,
  targetLoading,
  targetLastChecked,
  isSingleOrgMode,
  reloadMetadata,
  onDownloadPackage,
  onExportSummary,
  onDeployToTarget,
  onClose,
}) => {
  const deployAccess = useOperationAccess('metadata.deploy');
  const hasBoth = hasSourceMetadata && hasTargetMetadata;

  let deployDisabledReason: string | undefined;
  if (!deployAccess.allowed) {
    deployDisabledReason = deployAccess.deniedReason;
  } else if (!hasTargetMetadata) {
    deployDisabledReason = 'Select a target org to deploy changes';
  }

  return (
    <div css={modalFooterSplitStyles}>
      {/* Allowed to shrink so the loading status truncates before the buttons are pushed to their own row */}
      <div
        className="slds-text-align_left"
        css={css`
          flex: 1 1 12rem;
          min-width: 0;
        `}
      >
        {reloadMetadata && !sourceLoading && !targetLoading && (
          <button className="slds-button slds-button_neutral" onClick={() => reloadMetadata()}>
            Reload Metadata
          </button>
        )}
        {sourceLoading && (
          <div className="slds-truncate" title={`last checked at ${sourceLastChecked?.toLocaleTimeString() || '<waiting>'}`}>
            Loading metadata from Salesforce {sourceLastChecked && <span>- last checked at {sourceLastChecked.toLocaleTimeString()}</span>}
          </div>
        )}
        {targetLoading && (
          <div className="slds-truncate" title={`last checked at ${targetLastChecked?.toLocaleTimeString() || '<waiting>'}`}>
            Loading metadata from Salesforce {targetLastChecked && <span>- last checked at {targetLastChecked.toLocaleTimeString()}</span>}
          </div>
        )}
      </div>
      <div css={modalFooterButtonRowStyles}>
        <DisabledReasonButton
          className="slds-button slds-button_brand"
          disabled={!hasTargetMetadata || !deployAccess.allowed}
          disabledReason={deployDisabledReason}
          tooltip="Deploy changes to the target org, confirm which metadata components to deploy on the next screen"
          onClick={() => onDeployToTarget()}
        >
          <Icon type="utility" icon="share" className="slds-button__icon slds-button__icon_left" omitContainer />
          Deploy Changes
        </DisabledReasonButton>
        <button
          className="slds-button slds-button_neutral"
          onClick={() => onDownloadPackage('SOURCE')}
          disabled={!hasSourceMetadata || sourceLoading}
        >
          <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
          <span className="slds-assistive-text">Download </span>
          Source Package
        </button>

        {!isSingleOrgMode && (
          <>
            <button
              className="slds-button slds-button_neutral"
              onClick={() => onDownloadPackage('TARGET')}
              disabled={!hasTargetMetadata || targetLoading || !hasTargetMetadataContent}
            >
              <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
              <span className="slds-assistive-text">Download </span>
              Target Package
            </button>

            <button className="slds-button slds-button_neutral" onClick={() => onExportSummary()} disabled={!hasBoth}>
              <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
              <span className="slds-assistive-text">Download </span>
              Export Comparison
            </button>
          </>
        )}

        <button className="slds-button slds-button_neutral" onClick={() => onClose()}>
          Close
        </button>
      </div>
    </div>
  );
};

export default ViewOrCompareMetadataModalFooter;
