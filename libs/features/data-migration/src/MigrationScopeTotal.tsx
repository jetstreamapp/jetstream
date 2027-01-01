import type { ScopeTotal } from '@jetstream/data-migration-engine';
import { APP_ROUTES } from '@jetstream/shared/ui-router';
import { ScopedNotification } from '@jetstream/ui';
import { Link } from 'react-router';
import { describeScopeTotal, getLimitStatus } from './migration-scope-utils';
import type { CountState } from './useScopeChecks';

interface MigrationScopeTotalProps {
  counts: Record<string, CountState>;
  total: ScopeTotal | null;
  isCounting: boolean;
  objectCount: number;
  /** Referenced objects that are added while reading */
  broughtAlong: string[];
  maxRecords: number;
  /** The limit of a paid plan, when the user can upgrade to it */
  upgradeMaxRecords: number | null;
  getObjectLabel: (sobject: string) => string;
}

/** The size of the selection, and whether the plan allows it */
export const MigrationScopeTotal = ({
  counts,
  total,
  isCounting,
  objectCount,
  broughtAlong,
  maxRecords,
  upgradeMaxRecords,
  getObjectLabel,
}: MigrationScopeTotalProps) => {
  const limitStatus = getLimitStatus(total, maxRecords, broughtAlong);
  // One cause, such as an expired session, usually stops every count
  const errors = new Set(
    Object.values(counts).flatMap((count) => (count !== 'loading' && count.status === 'unknown' && count.error ? [count.error] : [])),
  );
  const isPartial = !!total && (total.maximum === null || broughtAlong.length > 0);

  return (
    <>
      <p className="slds-m-top_small" aria-live="polite" data-testid="migration-scope-total">
        {(isCounting || !total) && `${isCounting ? 'Counting records… ' : ''}The limit is ${maxRecords.toLocaleString()} records.`}
        {!isCounting && total && (
          <>
            <strong>
              {describeScopeTotal(total, broughtAlong, maxRecords)}
              {!isPartial && objectCount > 1 && ` from ${objectCount} objects`}
            </strong>
            {total.uncounted.length > 0 && total.maximum === null && (
              <span className="slds-text-color_weak"> ({total.uncounted.map(getObjectLabel).join(', ')})</span>
            )}
          </>
        )}
      </p>
      {errors.size > 0 && (
        <ScopedNotification theme="warning" className="slds-m-top_x-small">
          Some records could not be counted: {Array.from(errors).join(' ')}
        </ScopedNotification>
      )}
      {limitStatus === 'unsure' && !isCounting && (
        <p className="slds-text-color_weak" data-testid="migration-scope-limit-hint">
          Reading may find more records, and stops at the limit of {maxRecords.toLocaleString()} records.
        </p>
      )}
      {(limitStatus === 'maybe' || limitStatus === 'over') && (
        <ScopedNotification theme={limitStatus === 'over' ? 'error' : 'warning'} className="slds-m-top_x-small">
          Your Jetstream plan is limited to {maxRecords.toLocaleString()} records per migration.{' '}
          {limitStatus === 'over' ? 'Select fewer records to continue.' : 'Reading stops if this selection exceeds the limit.'}
          {upgradeMaxRecords && (
            <>
              {' '}
              <Link to={APP_ROUTES.BILLING.ROUTE}>Upgrade</Link> for up to {upgradeMaxRecords.toLocaleString()} records.
            </>
          )}
        </ScopedNotification>
      )}
    </>
  );
};
