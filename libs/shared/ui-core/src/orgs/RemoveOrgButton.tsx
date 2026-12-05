import { SalesforceOrgUi } from '@jetstream/types';
import { ConfirmationModalPromise, Icon } from '@jetstream/ui';
import classNames from 'classnames';

interface RemoveOrgButtonProps {
  className?: string;
  org: SalesforceOrgUi;
  onRemoveOrg: (org: SalesforceOrgUi) => unknown;
}

/** Icon button that removes an org from Jetstream after the user confirms */
export function RemoveOrgButton({ className, org, onRemoveOrg }: RemoveOrgButtonProps) {
  const handleRemove = async () => {
    if (
      await ConfirmationModalPromise({ content: `Are you sure you want to remove ${org.label} from Jetstream?`, confirm: 'Remove Org' })
    ) {
      await onRemoveOrg(org);
    }
  };

  return (
    <button
      className={classNames('slds-button slds-button_icon slds-button_icon-border slds-button_icon-error', className)}
      title={`Remove ${org.label}`}
      onClick={handleRemove}
    >
      <Icon type="utility" icon="delete" className="slds-button__icon" omitContainer />
      <span className="slds-assistive-text">Remove {org.label}</span>
    </button>
  );
}
