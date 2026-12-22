import { pluralizeFromNumber } from '@jetstream/shared/utils';
import { Maybe } from '@jetstream/types';
import { Icon } from '@jetstream/ui';
import { FunctionComponent } from 'react';

export interface CreateNewObjectPermissionsResultProps {
  recordResults: {
    skipped: number;
    success: number;
    failed: number;
    errors: Maybe<string>[];
  };
}

export const CreateNewObjectPermissionsResult: FunctionComponent<CreateNewObjectPermissionsResultProps> = ({ recordResults }) => {
  const { skipped, success, errors } = recordResults;
  const skippedMessage = skipped > 0 && (
    <p className="slds-text-color_weak">
      {skipped} {pluralizeFromNumber('permission', skipped)} already existed and {skipped === 1 ? 'was' : 'were'} not changed. Use Manage
      Permissions to update existing permissions.
    </p>
  );

  if (!errors || errors.length === 0) {
    if (success === 0 && skippedMessage) {
      return skippedMessage;
    }
    return (
      <div>
        <Icon
          type="utility"
          icon="success"
          className="slds-icon slds-icon-text-success slds-icon_x-small slds-m-right_xx-small"
          containerClassname="slds-icon_container slds-icon-utility-success"
          description="Permissions deployed successfully"
        />
        <span className="slds-text-color_success">
          {skippedMessage ? 'New permissions deployed successfully' : 'All permissions deployed successfully'}
        </span>
        {skippedMessage}
      </div>
    );
  }

  return (
    <div className="slds-text-color_error">
      <div>
        <Icon
          type="utility"
          icon="error"
          className="slds-icon slds-icon-text-error slds-icon_x-small slds-m-right_xx-small"
          containerClassname="slds-icon_container slds-icon-utility-error"
          description="Permissions had errors"
        />
        There was an error deploying some permissions
      </div>
      <ul className="slds-list_dotted">
        {errors.map((error, i) => (
          <li key={`${i}-error`}>{error}</li>
        ))}
      </ul>
      {skippedMessage}
    </div>
  );
};

export default CreateNewObjectPermissionsResult;
