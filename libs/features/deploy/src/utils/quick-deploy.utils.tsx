import { DeployHistoryQuickDeployState, DeployResult, Maybe, SalesforceDeployHistoryItem } from '@jetstream/types';
import { ConfirmationModalPromise } from '@jetstream/ui';
import { addDays } from 'date-fns/addDays';
import { parseISO } from 'date-fns/parseISO';

/** Salesforce accepts a quick deploy of a validation for this many days after it completes */
export const QUICK_DEPLOY_EXPIRY_DAYS = 10;

/**
 * A succeeded check-only validation that ran tests. Salesforce rejects a quick deploy of a validation that ran no tests,
 * even when the package contains no Apex.
 */
export function isQuickDeployableValidation(results: Maybe<DeployResult>): results is DeployResult {
  return !!results?.done && !!results.checkOnly && results.status === 'Succeeded' && !!results.runTestsEnabled;
}

export function getQuickDeployExpiration(results: DeployResult): Date | null {
  const completedDate = parseSalesforceDate(results.completedDate);
  return completedDate ? addDays(completedDate, QUICK_DEPLOY_EXPIRY_DAYS) : null;
}

/** Tooling API dates look like `2026-11-28T19:31:16.000+0000`, which `new Date()` does not parse in every browser */
export function parseSalesforceDate(value: Maybe<string>): Date | null {
  return value ? parseISO(value) : null;
}

/** Salesforce rejects a quick deploy of any validation that completed before the org's latest deployment */
export function isSupersededByLaterDeployment(validationCompletedDate: Maybe<Date>, latestDeploymentCompletedDate: Maybe<Date>) {
  return !!validationCompletedDate && !!latestDeploymentCompletedDate && latestDeploymentCompletedDate > validationCompletedDate;
}

/** Ids of validations that local history shows were quick deployed successfully */
export function getQuickDeployedValidationIds(items: SalesforceDeployHistoryItem[]): Set<string> {
  return new Set(
    items
      .filter(({ type, status, validatedDeployId }) => type === 'quickDeploy' && validatedDeployId && status === 'Succeeded')
      .map(({ validatedDeployId }) => validatedDeployId as string),
  );
}

/**
 * Quick deploy eligibility for a local history item.
 * `latestDeploymentCompletedDate` comes from querying the org and is undefined until that query returns (or if it fails),
 * in which case a superseded validation is still offered and Salesforce's rejection is shown instead.
 */
export function getHistoryQuickDeployState(
  item: SalesforceDeployHistoryItem,
  {
    quickDeployedValidationIds,
    isOrgConnected,
    latestDeploymentCompletedDate,
    now = new Date(),
  }: {
    quickDeployedValidationIds: Set<string>;
    isOrgConnected: boolean;
    latestDeploymentCompletedDate?: Maybe<Date>;
    now?: Date;
  },
): DeployHistoryQuickDeployState {
  const { results } = item;
  if (!results?.id || !isQuickDeployableValidation(results)) {
    return { canQuickDeploy: false, alreadyQuickDeployed: false, isSuperseded: false, expiresAt: null };
  }
  const alreadyQuickDeployed = quickDeployedValidationIds.has(results.id);
  const isSuperseded =
    !alreadyQuickDeployed && isSupersededByLaterDeployment(parseSalesforceDate(results.completedDate), latestDeploymentCompletedDate);
  const expiresAt = getQuickDeployExpiration(results);
  const isExpired = !expiresAt || expiresAt <= now;
  return {
    canQuickDeploy: !isExpired && !alreadyQuickDeployed && !isSuperseded && isOrgConnected,
    alreadyQuickDeployed,
    isSuperseded,
    expiresAt,
  };
}

/**
 * Salesforce refuses an ineligible validation with an `INVALID_ID_FIELD` fault. The message prefix is the one signal
 * every runtime (web, desktop, extension, canvas) passes through, and it separates a refusal from a request that
 * failed for another reason (network, session, Salesforce outage), where the validation is still eligible.
 */
export function isQuickDeployRejection(errorMessage: string): boolean {
  return /^INVALID_ID_FIELD\b/.test(errorMessage);
}

/** What the user can do about a quick deploy Salesforce refused to start, based on its error message */
export function getQuickDeployRejectionHelp(errorMessage: string): string {
  if (/did not run tests/i.test(errorMessage)) {
    return 'Validate again with a test level that runs at least one test, then quick deploy the new validation.';
  }
  if (/deploys in the org since/i.test(errorMessage)) {
    return 'Another deployment has completed in this org since this validation ran. Validate again, then quick deploy the new validation.';
  }
  return 'Validate again, then quick deploy the new validation.';
}

/** With `isDelete` the validation was of a deletion, committing it removes the components instead of deploying them */
export function confirmQuickDeploy(orgLabel: string, { isDelete = false }: { isDelete?: boolean } = {}) {
  if (isDelete) {
    return ConfirmationModalPromise({
      header: 'Delete the validated components?',
      content: (
        <p>
          The components from this validation will be deleted from <strong>{orgLabel}</strong> without running tests again.
        </p>
      ),
      confirm: 'Delete',
    });
  }
  return ConfirmationModalPromise({
    header: 'Quick deploy validated components?',
    content: (
      <p>
        Quick deploy commits the components from this validation to <strong>{orgLabel}</strong> without running tests again.
      </p>
    ),
    confirm: 'Quick Deploy',
  });
}
