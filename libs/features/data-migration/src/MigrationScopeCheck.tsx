import { Icon, ScopedNotification } from '@jetstream/ui';
import type { TargetCheck } from './useScopeChecks';

interface MigrationScopeCheckProps {
  targetLabel: string;
  check: TargetCheck | null;
  onRetry: () => void;
}

/** What comparing the selection with the target org found. A check that failed does not hold the user up. */
export const MigrationScopeCheck = ({ targetLabel, check, onRetry }: MigrationScopeCheckProps) => {
  if (!check) {
    return null;
  }
  if (check.status === 'checking') {
    return (
      <p className="slds-text-color_weak slds-m-top_x-small" aria-live="polite">
        Checking {targetLabel}…
      </p>
    );
  }
  if (check.status === 'failed') {
    return (
      <div className="slds-m-top_x-small" data-testid="migration-scope-check">
        <ScopedNotification theme="warning">
          {targetLabel} could not be checked: {check.message}
        </ScopedNotification>
        <button className="slds-button slds-button_neutral slds-m-top_x-small" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }

  const errors = check.problems.filter(({ severity }) => severity === 'error');
  const warnings = check.problems.filter(({ severity }) => severity === 'warning');
  const missingRequired = check.issues.filter(({ kind }) => kind === 'requiredMissing');
  if (!errors.length && !warnings.length && !missingRequired.length) {
    return (
      <p className="slds-m-top_x-small" aria-live="polite" data-testid="migration-scope-check">
        <Icon
          type="utility"
          icon="success"
          className="slds-icon slds-icon_x-small slds-icon-text-success slds-m-right_xx-small"
          omitContainer
        />
        No issues found in {targetLabel}
      </p>
    );
  }
  return (
    <div className="slds-m-top_medium" data-testid="migration-scope-check">
      <h3 className="slds-text-heading_small">Issues in {targetLabel}</h3>
      {errors.length > 0 && (
        <ScopedNotification theme="error" className="slds-m-top_x-small">
          {errors.map(({ sobject, field, message }) => (
            <p key={`${sobject}-${field}-${message}`}>{message}</p>
          ))}
        </ScopedNotification>
      )}
      {missingRequired.length > 0 && (
        <ScopedNotification theme="warning" className="slds-m-top_x-small">
          <p>Required fields without a source value. Set a value in the Review step:</p>
          {missingRequired.map(({ sobject, field, label }) => (
            <p key={`${sobject}-${field}`}>
              {sobject}: {label} ({field})
            </p>
          ))}
        </ScopedNotification>
      )}
      {warnings.length > 0 && (
        <ul className="slds-list_dotted slds-m-top_x-small">
          {warnings.map(({ sobject, message }) => (
            <li key={`${sobject}-${message}`}>
              {sobject ? `${sobject}: ` : ''}
              {message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
