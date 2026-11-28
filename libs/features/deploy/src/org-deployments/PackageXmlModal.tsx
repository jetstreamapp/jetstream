import { css } from '@emotion/react';
import { MIME_TYPES } from '@jetstream/shared/constants';
import { saveFile } from '@jetstream/shared/ui-utils';
import { CopyToClipboard, Icon, Modal } from '@jetstream/ui';
import { MonacoEditor } from '@jetstream/ui-core';
import { FunctionComponent } from 'react';

const EDITOR_OPTIONS = { readOnly: true, minimap: { enabled: false } };

export interface PackageXmlModalProps {
  packageXml: string;
  onClose: () => void;
}

export const PackageXmlModal: FunctionComponent<PackageXmlModalProps> = ({ packageXml, onClose }) => {
  return (
    <Modal
      header="package.xml"
      tagline="Rebuilt from the components Salesforce reports for this deployment"
      size="lg"
      closeOnBackdropClick={false}
      footer={
        <div className="slds-grid slds-grid_align-end">
          <CopyToClipboard type="button" buttonText="Copy" className="slds-button_neutral slds-m-right_x-small" content={packageXml} />
          <button className="slds-button slds-button_neutral" onClick={() => saveFile(packageXml, 'package.xml', MIME_TYPES.XML)}>
            <Icon type="utility" icon="download" className="slds-button__icon slds-button__icon_left" omitContainer />
            Download
          </button>
          <button className="slds-button slds-button_brand" onClick={onClose}>
            Close
          </button>
        </div>
      }
      onClose={onClose}
    >
      <div
        css={css`
          height: 60vh;
        `}
      >
        <MonacoEditor label="package.xml" height="100%" language="xml" value={packageXml} options={EDITOR_OPTIONS} />
      </div>
    </Modal>
  );
};

export default PackageXmlModal;
