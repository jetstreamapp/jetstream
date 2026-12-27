import { css } from '@emotion/react';
import { getOrgType, useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { DeployOptions, ListMetadataResult, Maybe, SalesforceOrgUi } from '@jetstream/types';
import { Grid, GridCol, Icon, Modal, ScopedNotification, Spinner } from '@jetstream/ui';
import { GroupScopedOrgsCombobox, OrgLabelBadge } from '@jetstream/ui-core';
import { salesforceOrgsOmitSelectedState } from '@jetstream/ui/app-state';
import { useAtomValue } from 'jotai';
import { Fragment, FunctionComponent, useEffect, useMemo, useRef, useState } from 'react';
import DeployMetadataOptions from '../utils/DeployMetadataOptions';
import { DeploymentSummaryList, getDeploymentSummaryItems } from '../utils/DeploymentSummaryList';

const DISABLED_OPTIONS = new Set<keyof DeployOptions>(['allowMissingFiles', 'autoUpdatePackage', 'purgeOnDelete', 'singlePackage']);

export interface DeployMetadataToOrgConfigModalProps {
  sourceOrg: SalesforceOrgUi;
  initialOptions?: Maybe<DeployOptions>;
  initialSelectedDestinationOrg?: SalesforceOrgUi;
  selectedMetadata: Record<string, ListMetadataResult[]>;
  destinationOrgConnectionError?: boolean;
  /** The deployment is about to start with the current selections, so they cannot be changed */
  isCheckingDestinationOrg?: boolean;
  lockDestinationOrg?: boolean;
  onSelection?: (deployOptions: DeployOptions) => void;
  onClose: () => void;
  onDeploy: (destinationOrg: SalesforceOrgUi, deployOptions: DeployOptions) => void;
}

export const DeployMetadataToOrgConfigModal: FunctionComponent<DeployMetadataToOrgConfigModalProps> = ({
  sourceOrg,
  initialOptions,
  initialSelectedDestinationOrg,
  selectedMetadata,
  destinationOrgConnectionError = false,
  isCheckingDestinationOrg = false,
  lockDestinationOrg = false,
  onSelection,
  onClose,
  onDeploy,
}) => {
  const modalBodyRef = useRef<HTMLDivElement>(null);
  const summaryItems = useMemo(() => getDeploymentSummaryItems(selectedMetadata), [selectedMetadata]);
  const orgs = useAtomValue(salesforceOrgsOmitSelectedState);
  const [destinationOrg, setDestinationOrg] = useState<SalesforceOrgUi | undefined>(initialSelectedDestinationOrg);
  const [isConfigValid, setIsConfigValid] = useState(true);
  const [deployOptions, setDeployOptions] = useState<DeployOptions>(
    initialOptions || {
      allowMissingFiles: false,
      autoUpdatePackage: false,
      checkOnly: false,
      ignoreWarnings: false,
      purgeOnDelete: false,
      rollbackOnError: true,
      singlePackage: true,
      testLevel: undefined,
      runTests: [],
    },
  );

  useNonInitialEffect(() => {
    onSelection?.(deployOptions);
  }, [deployOptions, onSelection]);

  useEffect(() => {
    if (!destinationOrg) {
      setIsConfigValid(false);
    } else if (deployOptions.testLevel === 'RunSpecifiedTests' && deployOptions.runTests?.length === 0) {
      setIsConfigValid(false);
    } else {
      setIsConfigValid(true);
    }
  }, [destinationOrg, deployOptions]);

  return (
    <Modal
      header="Deploy Metadata"
      tagline={
        <div className="slds-align_absolute-center">
          Moving changes from <OrgLabelBadge org={sourceOrg} />
          <Icon type="utility" icon="forward" className="slds-icon slds-icon-text-default slds-icon_x-small" />
          {destinationOrg && <OrgLabelBadge org={destinationOrg} />}
          {!destinationOrg && <em className="slds-m-left_xx-small">Select a destination org</em>}
        </div>
      }
      footer={
        <Fragment>
          <button className="slds-button slds-button_neutral" onClick={() => onClose()}>
            Cancel
          </button>
          <button
            className="slds-button slds-button_brand"
            onClick={() => destinationOrg && onDeploy(destinationOrg, deployOptions)}
            disabled={!isConfigValid || isCheckingDestinationOrg}
          >
            {deployOptions.checkOnly ? 'Validate' : 'Deploy'}
          </button>
        </Fragment>
      }
      size="lg"
      onClose={onClose}
    >
      <div className="slds-is-relative" ref={modalBodyRef}>
        {isCheckingDestinationOrg && <Spinner />}
        {(!!destinationOrg?.connectionError || destinationOrgConnectionError) && (
          <ScopedNotification theme="error">The destination org connection has expired. Please reconnect to continue.</ScopedNotification>
        )}
        <Grid>
          <GridCol className="slds-border_right slds-p-right_x-small">
            <fieldset
              className="slds-is-relative"
              css={css`
                min-width: 0;
              `}
              disabled={isCheckingDestinationOrg}
            >
              {/* ORG LIST */}
              <GroupScopedOrgsCombobox
                isRequired
                label="Deploy components to"
                hideLabel={false}
                placeholder="Select an org"
                disabled={lockDestinationOrg}
                orgs={orgs}
                selectedOrg={destinationOrg}
                onSelected={setDestinationOrg}
              />
              <div>
                {/* OPTIONS */}
                <DeployMetadataOptions
                  deployOptions={deployOptions}
                  hiddenOptions={DISABLED_OPTIONS}
                  orgType={getOrgType(destinationOrg)}
                  onChange={setDeployOptions}
                />
              </div>
            </fieldset>
          </GridCol>
          <GridCol className="slds-p-left_x-small" size={6} sizeLarge={4}>
            <DeploymentSummaryList
              heading="Selected Items"
              items={summaryItems}
              maxHeight={`${(modalBodyRef.current?.clientHeight || 300) - 50}px`}
            />
          </GridCol>
        </Grid>
      </div>
    </Modal>
  );
};

export default DeployMetadataToOrgConfigModal;
