import { DeployResult, Maybe, SalesforceDeployHistoryItem } from '@jetstream/types';
import { ConfirmationModalPromise } from '@jetstream/ui';
import { addDays } from 'date-fns/addDays';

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
  return results.completedDate ? addDays(new Date(results.completedDate), QUICK_DEPLOY_EXPIRY_DAYS) : null;
}

/** Ids of validations that local history shows were quick deployed successfully */
export function getQuickDeployedValidationIds(items: SalesforceDeployHistoryItem[]): Set<string> {
  return new Set(
    items
      .filter(({ type, status, validatedDeployId }) => type === 'quickDeploy' && validatedDeployId && status === 'Succeeded')
      .map(({ validatedDeployId }) => validatedDeployId as string),
  );
}

export interface HistoryQuickDeployState {
  /** Quick Deploy is offered only when this is true */
  canQuickDeploy: boolean;
  alreadyQuickDeployed: boolean;
  expiresAt: Date | null;
}

/**
 * Quick deploy eligibility for a local history item, using only what is known without querying the org.
 * Salesforce also rejects a validation once any later deployment completes in the org, which is not checked here,
 * so a rejected quick deploy must still show the Salesforce error.
 */
export function getHistoryQuickDeployState(
  item: SalesforceDeployHistoryItem,
  quickDeployedValidationIds: Set<string>,
  isOrgConnected: boolean,
  now = new Date(),
): HistoryQuickDeployState {
  const { results } = item;
  if (!results?.id || !isQuickDeployableValidation(results)) {
    return { canQuickDeploy: false, alreadyQuickDeployed: false, expiresAt: null };
  }
  const alreadyQuickDeployed = quickDeployedValidationIds.has(results.id);
  const expiresAt = getQuickDeployExpiration(results);
  const isExpired = !expiresAt || expiresAt <= now;
  return { canQuickDeploy: !isExpired && !alreadyQuickDeployed && isOrgConnected, alreadyQuickDeployed, expiresAt };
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

export function confirmQuickDeploy(orgLabel: string) {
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
