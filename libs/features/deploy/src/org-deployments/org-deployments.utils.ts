import { query } from '@jetstream/shared/data';
import { xmlUtils } from '@jetstream/shared/ui-utils';
import { DeployMessage, DeployResult, Maybe, SalesforceOrgUi } from '@jetstream/types';
import { addDays } from 'date-fns/addDays';
import { isSupersededByLaterDeployment, parseSalesforceDate, QUICK_DEPLOY_EXPIRY_DAYS } from '../utils/quick-deploy.utils';

export type DeployRequestStatus =
  | 'Pending'
  | 'InProgress'
  | 'Finalizing'
  | 'FinalizingFailed'
  | 'Succeeded'
  | 'SucceededPartial'
  | 'Failed'
  | 'Canceling'
  | 'Canceled';

/** A Tooling API `DeployRequest` row, one per deployment or validation in the org regardless of which tool started it */
export interface DeployRequestRecord {
  Id: string;
  CreatedDate: string;
  CreatedBy: Maybe<{ Name: string }>;
  StartDate: Maybe<string>;
  CompletedDate: Maybe<string>;
  CheckOnly: boolean;
  Status: DeployRequestStatus;
  /** `Api`, `Changeset` or `ApexApi` */
  Type: Maybe<string>;
  ChangeSetName: Maybe<string>;
  RunTestsEnabled: boolean;
  TestLevel: Maybe<string>;
  NumberComponentsDeployed: Maybe<number>;
  NumberComponentsTotal: Maybe<number>;
  NumberComponentErrors: Maybe<number>;
  NumberTestsCompleted: Maybe<number>;
  NumberTestsTotal: Maybe<number>;
  NumberTestErrors: Maybe<number>;
  CanceledBy: Maybe<{ Name: string }>;
  ErrorMessage: Maybe<string>;
  StateDetail: Maybe<string>;
}

export type OrgDeploymentsFilter = 'quickDeployEligible' | 'validations' | 'all';

export const ORG_DEPLOYMENTS_FILTERS: { id: OrgDeploymentsFilter; label: string; value: OrgDeploymentsFilter }[] = [
  { id: 'all', label: 'All deployments', value: 'all' },
  { id: 'validations', label: 'All validations', value: 'validations' },
  { id: 'quickDeployEligible', label: 'Ready to quick deploy', value: 'quickDeployEligible' },
];

const ORG_DEPLOYMENTS_LIMIT = 200;

const DEPLOY_REQUEST_FIELDS = [
  'Id',
  'CreatedDate',
  'CreatedBy.Name',
  'StartDate',
  'CompletedDate',
  'CheckOnly',
  'Status',
  'Type',
  'ChangeSetName',
  'RunTestsEnabled',
  'TestLevel',
  'NumberComponentsDeployed',
  'NumberComponentsTotal',
  'NumberComponentErrors',
  'NumberTestsCompleted',
  'NumberTestsTotal',
  'NumberTestErrors',
  'CanceledBy.Name',
  'ErrorMessage',
  'StateDetail',
].join(', ');

export function getQueryForOrgDeployments(filter: OrgDeploymentsFilter): string {
  switch (filter) {
    case 'quickDeployEligible':
      // LAST_N_DAYS counts calendar days, so a few rows just past the 10 day window are removed client side
      return `SELECT ${DEPLOY_REQUEST_FIELDS} FROM DeployRequest WHERE CheckOnly = true AND Status = 'Succeeded' AND RunTestsEnabled = true AND CompletedDate = LAST_N_DAYS:${QUICK_DEPLOY_EXPIRY_DAYS} ORDER BY CompletedDate DESC LIMIT ${ORG_DEPLOYMENTS_LIMIT}`;
    case 'validations':
      return `SELECT ${DEPLOY_REQUEST_FIELDS} FROM DeployRequest WHERE CheckOnly = true ORDER BY CreatedDate DESC LIMIT ${ORG_DEPLOYMENTS_LIMIT}`;
    default:
      return `SELECT ${DEPLOY_REQUEST_FIELDS} FROM DeployRequest ORDER BY CreatedDate DESC LIMIT ${ORG_DEPLOYMENTS_LIMIT}`;
  }
}

/** Salesforce rejects a quick deploy of any validation that completed before this deployment */
export const LATEST_DEPLOYMENT_QUERY =
  "SELECT CompletedDate FROM DeployRequest WHERE CheckOnly = false AND Status IN ('Succeeded', 'SucceededPartial') ORDER BY CompletedDate DESC LIMIT 1";

export async function fetchOrgDeployments(org: SalesforceOrgUi, filter: OrgDeploymentsFilter): Promise<DeployRequestRecord[]> {
  const { queryResults } = await query<DeployRequestRecord>(org, getQueryForOrgDeployments(filter), true);
  return queryResults.records;
}

export async function fetchLatestDeploymentCompletedDate(org: SalesforceOrgUi): Promise<Date | null> {
  const { queryResults } = await query<Pick<DeployRequestRecord, 'CompletedDate'>>(org, LATEST_DEPLOYMENT_QUERY, true);
  return parseSalesforceDate(queryResults.records[0]?.CompletedDate);
}

export type QuickDeployUnavailableReason = 'notValidation' | 'quickDeployed' | 'noTests' | 'expired' | 'superseded';

export interface OrgDeploymentQuickDeployState {
  canQuickDeploy: boolean;
  unavailableReason: QuickDeployUnavailableReason | null;
  expiresAt: Date | null;
}

export const QUICK_DEPLOY_UNAVAILABLE_LABELS: Record<Exclude<QuickDeployUnavailableReason, 'notValidation'>, string> = {
  quickDeployed: 'Quick deployed',
  noTests: 'Cannot quick deploy: no tests ran',
  expired: `Cannot quick deploy: older than ${QUICK_DEPLOY_EXPIRY_DAYS} days`,
  superseded: 'Cannot quick deploy: a later deployment completed',
};

export function getOrgDeploymentQuickDeployState(
  record: DeployRequestRecord,
  {
    latestDeploymentCompletedDate,
    quickDeployedValidationIds,
    now = new Date(),
  }: { latestDeploymentCompletedDate: Maybe<Date>; quickDeployedValidationIds: Set<string>; now?: Date },
): OrgDeploymentQuickDeployState {
  const completedDate = parseSalesforceDate(record.CompletedDate);
  const expiresAt = completedDate ? addDays(completedDate, QUICK_DEPLOY_EXPIRY_DAYS) : null;
  const unavailable = (unavailableReason: QuickDeployUnavailableReason) => ({ canQuickDeploy: false, unavailableReason, expiresAt });

  if (!record.CheckOnly || record.Status !== 'Succeeded' || !expiresAt) {
    return unavailable('notValidation');
  }
  // A quick deploy of this validation is itself the later deployment, so this has to be checked before superseded
  if (quickDeployedValidationIds.has(record.Id)) {
    return unavailable('quickDeployed');
  }
  if (!record.RunTestsEnabled) {
    return unavailable('noTests');
  }
  if (expiresAt <= now) {
    return unavailable('expired');
  }
  if (isSupersededByLaterDeployment(completedDate, latestDeploymentCompletedDate)) {
    return unavailable('superseded');
  }
  return { canQuickDeploy: true, unavailableReason: null, expiresAt };
}

const CANCELABLE_STATUSES = new Set<DeployRequestStatus>(['Pending', 'InProgress']);
const RUNNING_STATUSES = new Set<DeployRequestStatus>(['Pending', 'InProgress', 'Finalizing', 'Canceling']);

export function isCancelableDeployment({ Status }: DeployRequestRecord) {
  return CANCELABLE_STATUSES.has(Status);
}

export function isRunningDeployment({ Status }: DeployRequestRecord) {
  return RUNNING_STATUSES.has(Status);
}

/** Viewing deployments needs a Salesforce permission that most non-admins lack, which surfaces as a generic query error */
export function getOrgDeploymentsErrorMessage(errorMessage: string): string {
  if (/INVALID_TYPE|INSUFFICIENT_ACCESS|not supported|insufficient access/i.test(errorMessage)) {
    return 'Your Salesforce user cannot view deployments in this org. Viewing deployments requires the "Modify Metadata Through Metadata API Functions" or "Modify All Data" permission.';
  }
  return `There was a problem loading the deployments in this org: ${errorMessage}`;
}

/**
 * Rebuilds a package.xml from the components Salesforce reports for a deployment.
 * Deleted components are left out, since they came from a destructive changes manifest rather than package.xml.
 * Returns null when Salesforce no longer reports any components, which happens for older deployments.
 */
export function buildPackageXmlFromDeployResult(results: Maybe<DeployResult>, apiVersion: string): string | null {
  const components: DeployMessage[] = [...(results?.details?.componentSuccesses || []), ...(results?.details?.componentFailures || [])];
  const membersByType = components.reduce((output: Record<string, Set<string>>, { componentType, fullName, deleted }) => {
    // Salesforce includes a row for package.xml itself with an empty component type
    if (!componentType || !fullName || deleted) {
      return output;
    }
    output[componentType] = output[componentType] || new Set();
    output[componentType].add(fullName);
    return output;
  }, {});

  const types = Object.keys(membersByType).sort();
  if (!types.length) {
    return null;
  }
  return xmlUtils.generatePackageXml(apiVersion, Object.fromEntries(types.map((type) => [type, Array.from(membersByType[type]).sort()])));
}

/** Older deployments keep their counts but Salesforce stops returning their component and test details */
export function hasPurgedDeployDetails(results: Maybe<DeployResult>) {
  return (
    !!results?.done &&
    (results.numberComponentsTotal || 0) > 0 &&
    !results.details?.componentSuccesses?.length &&
    !results.details?.componentFailures?.length
  );
}
