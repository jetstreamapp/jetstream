import { Checkbox, ScopedNotification } from '@jetstream/ui';

interface MigrationParentsUnknownProps {
  reasons: string[];
  isAccepted: boolean;
  onAcceptedChange: (isAccepted: boolean) => void;
  onRetry: () => void;
}

/** Asks whether to go on when it is not known which parents the selected records require */
export const MigrationParentsUnknown = ({ reasons, isAccepted, onAcceptedChange, onRetry }: MigrationParentsUnknownProps) => (
  <div className="slds-m-top_x-small" data-testid="migration-parents-unknown">
    <ScopedNotification theme="warning">
      <p>The required parents could not be determined. Records can fail if a parent is missing in the target org.</p>
      {reasons.map((reason) => (
        <p key={reason}>{reason}</p>
      ))}
    </ScopedNotification>
    <button className="slds-button slds-button_neutral slds-m-vertical_x-small" onClick={onRetry}>
      Try again
    </button>
    <Checkbox id="migration-parents-accepted" label="Continue without them" checked={isAccepted} onChange={onAcceptedChange} />
  </div>
);
