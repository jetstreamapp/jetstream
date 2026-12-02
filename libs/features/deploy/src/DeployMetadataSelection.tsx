import { css } from '@emotion/react';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { isBrowserExtension, isCanvasApp, usePrimaryActionShortcut } from '@jetstream/shared/ui-utils';
import { SplitWrapper as Split } from '@jetstream/splitjs';
import {
  AutoFullHeightContainer,
  ButtonGroupContainer,
  getAriaKeyshortcuts,
  getModifierKey,
  Icon,
  KeyboardShortcut,
  Page,
  PageHeader,
  PageHeaderActions,
  PageHeaderRow,
  PageHeaderTitle,
  Tooltip,
} from '@jetstream/ui';
import { fromDeployMetadataState, RequireMetadataApiBanner } from '@jetstream/ui-core';
import { selectedOrgState, useCanAccessTool } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { FunctionComponent } from 'react';
import { Link, useNavigate } from 'react-router';
import './DeployMetadataSelection.css';
import DeployMetadataHistoryModal from './deploy-metadata-history/DeployMetadataHistoryModal';
import DeployMetadataPackage from './deploy-metadata-package/DeployMetadataPackage';
import DownloadMetadataPackage from './download-metadata-package/DownloadMetadataPackage';
import OrgDeploymentsButton from './org-deployments/OrgDeploymentsButton';
import DateSelection from './selection-components/DateSelection';
import ManagedPackageSelection from './selection-components/ManagedPackageSelection';
import MetadataSelection from './selection-components/MetadataSelection';
import UserSelection from './selection-components/UserSelection';

const HEIGHT_BUFFER = 170;

export interface DeployMetadataSelectionProps {}

export const DeployMetadataSelection: FunctionComponent<DeployMetadataSelectionProps> = () => {
  const navigate = useNavigate();
  const selectedOrg = useAtomValue(selectedOrgState);
  const metadataItems = useAtomValue(fromDeployMetadataState.metadataItemsState);
  const hasSelectionsMade = useAtomValue(fromDeployMetadataState.hasSelectionsMadeSelector);
  const hasSelectionsMadeMessage = useAtomValue(fromDeployMetadataState.hasSelectionsMadeMessageSelector);
  const isSingleOrgMode = isBrowserExtension() || isCanvasApp();
  const canAccessOrgAlignment = useCanAccessTool('org-alignment');

  usePrimaryActionShortcut(
    () => {
      navigate('deploy');
    },
    { disabled: !hasSelectionsMade },
  );

  return (
    <Page testId="deploy-metadata-selection-page">
      <RequireMetadataApiBanner />
      <PageHeader>
        <PageHeaderRow>
          <PageHeaderTitle
            icon={{ type: 'standard', icon: 'asset_relationship' }}
            label="Deploy and Compare Metadata"
            docsPath="/deploy-metadata"
          />
          <PageHeaderActions colType="actions" buttonType="separate">
            {!isSingleOrgMode && canAccessOrgAlignment && (
              <Link
                className="slds-button slds-button_neutral collapsible-button collapsible-button-xxxl"
                to={APP_ROUTES.ORG_ALIGNMENT.ROUTE}
              >
                <Icon type="utility" icon="sync" className="slds-button__icon slds-button__icon_left" omitContainer />
                <span>Org Alignment</span>
              </Link>
            )}
            <DeployMetadataHistoryModal className="collapsible-button collapsible-button-xxxl" />
            <OrgDeploymentsButton className="collapsible-button collapsible-button-xxxl" selectedOrg={selectedOrg} />
            <ButtonGroupContainer>
              <DownloadMetadataPackage className="collapsible-button collapsible-button-xl" selectedOrg={selectedOrg} />
              <DeployMetadataPackage className="collapsible-button collapsible-button-sm" selectedOrg={selectedOrg} />
            </ButtonGroupContainer>
            {hasSelectionsMade && (
              <Tooltip
                openDelay={500}
                content={
                  <div className="slds-p-bottom_small">
                    <KeyboardShortcut inverse keys={[getModifierKey(), 'enter']} />
                  </div>
                }
              >
                <Link
                  className="slds-button slds-button_brand"
                  aria-keyshortcuts={getAriaKeyshortcuts([getModifierKey(), 'enter'])}
                  to="deploy"
                >
                  Continue
                  <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" />
                </Link>
              </Tooltip>
            )}
            {!hasSelectionsMade && (
              <button className="slds-button slds-button_brand" disabled>
                Continue
                <Icon type="utility" icon="forward" className="slds-button__icon slds-button__icon_right" />
              </button>
            )}
          </PageHeaderActions>
        </PageHeaderRow>
        <PageHeaderRow>
          <div
            className="slds-col_bump-left"
            css={css`
              min-height: 19px;
            `}
          >
            {hasSelectionsMadeMessage && <span>{hasSelectionsMadeMessage}</span>}
          </div>
        </PageHeaderRow>
      </PageHeader>
      <AutoFullHeightContainer
        bottomBuffer={10}
        className="slds-p-horizontal_x-small slds-scrollable_none"
        bufferIfNotRendered={HEIGHT_BUFFER}
      >
        <Split
          sizes={[33, 33, 33]}
          minSize={[300, 300, 300]}
          gutterSize={metadataItems?.length ? 10 : 0}
          className="slds-gutters"
          css={css`
            display: flex;
            flex-direction: row;
          `}
        >
          <div className="slds-p-horizontal_x-small">
            <MetadataSelection selectedOrg={selectedOrg} />
          </div>
          <div className="slds-p-horizontal_x-small">
            <UserSelection selectedOrg={selectedOrg} />
          </div>
          <div className="slds-p-horizontal_x-small">
            <DateSelection />
            <hr className="slds-m-vertical_small" />
            <ManagedPackageSelection />
          </div>
        </Split>
      </AutoFullHeightContainer>
    </Page>
  );
};

export default DeployMetadataSelection;
