import { SalesforceOrgUi } from '@jetstream/types';
import { Icon } from '@jetstream/ui';
import classNames from 'classnames';
import { Fragment, FunctionComponent, useState } from 'react';
import OrgDeploymentsModal from './OrgDeploymentsModal';

export interface OrgDeploymentsButtonProps {
  className?: string;
  selectedOrg: SalesforceOrgUi;
}

export const OrgDeploymentsButton: FunctionComponent<OrgDeploymentsButtonProps> = ({ className, selectedOrg }) => {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <Fragment>
      <button
        className={classNames('slds-button slds-button_neutral', className)}
        aria-haspopup="dialog"
        title="View every deployment and validation in this org, quick deploy validations and cancel running deployments"
        onClick={() => setIsOpen(true)}
      >
        <Icon type="utility" icon="table" className="slds-button__icon slds-button__icon_left" omitContainer />
        <span>Org Deployments</span>
      </button>
      {isOpen && <OrgDeploymentsModal initialOrg={selectedOrg} onClose={() => setIsOpen(false)} />}
    </Fragment>
  );
};

export default OrgDeploymentsButton;
