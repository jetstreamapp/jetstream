import { css } from '@emotion/react';
import { MIME_TYPES } from '@jetstream/shared/constants';
import { getFilename, getOrgType, saveFile, tracker, useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { getErrorMessage } from '@jetstream/shared/utils';
import { DeployOptions, ListMetadataResult, SalesforceOrgUi } from '@jetstream/types';
import { Grid, GridCol, Icon, Modal, ScopedNotification, Spinner } from '@jetstream/ui';
import { OrgLabelBadge } from '@jetstream/ui-core';
import classNames from 'classnames';
import JSZip from 'jszip';
import { FunctionComponent, useEffect, useRef, useState } from 'react';
import { getComponentKey, getKeysOfRetrievedComponents, getNormalizedListItemName } from '../org-alignment/orgAlignmentUtils';
import DeployMetadataOptions from '../utils/DeployMetadataOptions';
import { retrieveMetadataChunked } from '../view-or-compare-metadata/retrieveMetadataChunked';

const hiddenOptions = new Set<keyof DeployOptions>(['allowMissingFiles', 'autoUpdatePackage', 'performRetrieve', 'singlePackage']);

export interface DeleteMetadataConfigModalProps {
  selectedOrg: SalesforceOrgUi;
  defaultApiVersion: string;
  selectedMetadata: Record<string, ListMetadataResult[]>;
  initialOptions?: DeployOptions;
  /** Why a deletion was stopped before anything was deleted */
  stoppedReason?: string | null;
  /** The org is being looked at one last time, nothing can be changed until that is done */
  isCheckingOrg?: boolean;
  onSelection?: (deployOptions: DeployOptions) => void;
  onClose: () => void;
  onDeploy: (file: ArrayBuffer, deployOptions: DeployOptions) => void;
  onDownloadPackage: (file: ArrayBuffer) => void;
}

export const DeleteMetadataConfigModal: FunctionComponent<DeleteMetadataConfigModalProps> = ({
  selectedOrg,
  defaultApiVersion,
  selectedMetadata,
  initialOptions,
  stoppedReason,
  isCheckingOrg = false,
  onSelection,
  onClose,
  onDeploy,
  onDownloadPackage,
}) => {
  const modalBodyRef = useRef<HTMLDivElement>(null);
  const [file, setFile] = useState<ArrayBuffer>();
  const [isConfigValid, setIsConfigValid] = useState(true);
  const isMounted = useRef(true);
  const [backupLoading, setBackupLoading] = useState(false);
  const [backupResult, setBackupResult] = useState<{ theme: 'success' | 'warning' | 'error'; message: string } | null>(null);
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

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  useNonInitialEffect(() => {
    onSelection?.(deployOptions);
  }, [deployOptions, onSelection]);

  useEffect(() => {
    if (!file) {
      setIsConfigValid(false);
    } else if (deployOptions.testLevel === 'RunSpecifiedTests' && deployOptions.runTests?.length === 0) {
      setIsConfigValid(false);
    } else {
      setIsConfigValid(true);
    }
  }, [file, deployOptions]);

  useEffect(() => {
    if (selectedMetadata) {
      createFile();
    }
  }, [selectedMetadata]);

  async function createFile() {
    try {
      const destructivePackageXml = [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<Package xmlns="http://soap.sforce.com/2006/04/metadata">`,
        ...Object.keys(selectedMetadata).map((type) =>
          [
            '\t<types>',
            ...selectedMetadata[type].map((metadata) => `\t\t<members>${metadata.fullName}</members>`),
            `\t\t<name>${type}</name>`,
            '\t</types>',
          ].join('\n'),
        ),
        `</Package>`,
      ].join('\n');
      const zip = new JSZip();
      zip.file('destructiveChanges.xml', destructivePackageXml);
      zip.file(
        'package.xml',
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<Package xmlns="http://soap.sforce.com/2006/04/metadata">',
          `\t<version>${defaultApiVersion.replace('v', '')}</version>`,
          '</Package>',
        ].join('\n'),
      );
      const file = await zip.generateAsync({ type: 'arraybuffer', compressionOptions: { level: 5 } });
      setFile(file);
    } catch (ex) {
      tracker.critical('Error creating destructive package.xml', ex);
    }
  }

  /** What the user needs to undo the deletion, the package itself only says what to delete */
  async function handleDownloadBackup() {
    setBackupLoading(true);
    setBackupResult(null);
    try {
      const components = Object.values(selectedMetadata)
        .flat()
        .map((item) => {
          const fullName = getNormalizedListItemName(item);
          return { key: getComponentKey(item.type, fullName), type: item.type, fullName };
        });
      const { zip, fileProperties } = await retrieveMetadataChunked(selectedOrg, selectedMetadata, {
        isCanceled: () => !isMounted.current,
        requireCompleteZip: true,
      });
      const retrievedKeys = getKeysOfRetrievedComponents(components, fileProperties);
      if (retrievedKeys.size === 0) {
        throw new Error('Salesforce did not return any of the components.');
      }
      const buffer = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE', compressionOptions: { level: 5 } });
      if (!isMounted.current) {
        return;
      }
      saveFile(buffer, `${getFilename(selectedOrg, ['delete-backup'])}.zip`, MIME_TYPES.ZIP);
      const missingComponents = components.filter(({ key }) => !retrievedKeys.has(key));
      setBackupResult(
        missingComponents.length > 0
          ? {
              theme: 'warning',
              message: `Salesforce did not return these components, they are not in the backup: ${missingComponents
                .map(({ type, fullName }) => `${type}: ${fullName}`)
                .join(', ')}`,
            }
          : { theme: 'success', message: 'Backup downloaded.' },
      );
    } catch (ex) {
      if (isMounted.current) {
        setBackupResult({ theme: 'error', message: `Backup failed: ${getErrorMessage(ex)}` });
      }
    } finally {
      if (isMounted.current) {
        setBackupLoading(false);
      }
    }
  }

  function handleDeploy() {
    file && onDeploy(file, deployOptions);
  }

  function getSubmitLabel() {
    if (isCheckingOrg) {
      return 'Checking for changes...';
    }
    return deployOptions.checkOnly ? 'Validate Deletion' : `Delete from ${selectedOrg.label}`;
  }

  return (
    <Modal
      header="Delete Metadata"
      tagline={
        <div className="slds-align_absolute-center">
          {deployOptions.checkOnly ? (
            <span>Validating a deletion from</span>
          ) : (
            <span className="slds-text-color_destructive">Your metadata will be deleted from</span>
          )}{' '}
          <OrgLabelBadge org={selectedOrg} />
        </div>
      }
      footer={
        <Grid align="spread">
          <div>
            <button
              className="slds-button slds-button_neutral"
              onClick={() => file && onDownloadPackage(file)}
              disabled={!file || isCheckingOrg}
            >
              <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
              Download Deletion Package
            </button>
          </div>
          <div>
            <button className="slds-button slds-button_neutral" onClick={() => onClose()}>
              Cancel
            </button>
            <button
              className={classNames('slds-button', deployOptions.checkOnly ? 'slds-button_brand' : 'slds-button_destructive')}
              onClick={() => handleDeploy()}
              disabled={!isConfigValid || isCheckingOrg}
            >
              {getSubmitLabel()}
            </button>
          </div>
        </Grid>
      }
      size="lg"
      onClose={onClose}
    >
      <div className="slds-is-relative" ref={modalBodyRef}>
        {stoppedReason && (
          <ScopedNotification theme="error" className="slds-m-bottom_small">
            {stoppedReason}
          </ScopedNotification>
        )}
        {isCheckingOrg && <Spinner />}
        <Grid>
          <GridCol className="slds-border_right slds-p-right_x-small">
            <div>
              {deployOptions.checkOnly ? (
                <p>
                  <strong>Validate Only is on.</strong> Salesforce checks whether these items can be deleted from{' '}
                  <strong>{selectedOrg.label}</strong>, nothing is deleted.
                </p>
              ) : (
                <p className="slds-text-color_destructive">
                  <Icon type="utility" icon="warning" className="slds-icon slds-icon_small slds-icon-text-warning slds-m-right_xxx-small" />
                  <strong>This will delete the selected metadata from {selectedOrg.label}.</strong>
                </p>
              )}
              <p>
                If this is a production org and you are deleting items that require unit tests, such as Apex Classes or Triggers, then you
                must run all tests in the org to meet code coverage requirements.
              </p>
              <div className="slds-m-vertical_x-small">
                <button
                  type="button"
                  className="slds-button slds-button_neutral"
                  disabled={backupLoading || isCheckingOrg}
                  onClick={handleDownloadBackup}
                >
                  <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
                  {backupLoading ? 'Retrieving Backup...' : 'Download Backup'}
                </button>
                <p className="slds-text-body_small slds-text-color_weak slds-m-top_xx-small">
                  Deploy the backup to restore the metadata. Data stored in deleted fields and objects is not part of it.
                </p>
                {backupResult && (
                  <ScopedNotification theme={backupResult.theme} className="slds-m-top_x-small">
                    {backupResult.message}
                  </ScopedNotification>
                )}
              </div>
              <div>
                {/* OPTIONS */}
                <DeployMetadataOptions
                  deployOptions={deployOptions}
                  hiddenOptions={hiddenOptions}
                  orgType={getOrgType(selectedOrg)}
                  onChange={setDeployOptions}
                />
              </div>
            </div>
          </GridCol>
          <GridCol className="slds-p-left_x-small" size={6} sizeLarge={4}>
            {selectedMetadata && (
              <div>
                <h3 className="slds-text-heading_small slds-p-left_small">Items to Delete</h3>
                <ul
                  className="slds-has-dividers_bottom-space"
                  css={css`
                    max-height: ${(modalBodyRef.current?.clientHeight || 300) - 50}px;
                    overflow-y: scroll;
                    overflow-x: auto;
                  `}
                >
                  {Object.values(selectedMetadata)
                    .flatMap((items) => items)
                    .map((item) => (
                      <li key={`${item.type}-${item.fullName}-${item.id}`} className="slds-item">
                        {item.fullName} ({item.type})
                      </li>
                    ))}
                </ul>
              </div>
            )}
          </GridCol>
        </Grid>
      </div>
    </Modal>
  );
};

export default DeleteMetadataConfigModal;
