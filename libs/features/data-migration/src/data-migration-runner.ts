import { runCompositeGraphRequests, type LoadMultiObjectRequestWithResult } from '@jetstream/feature/load-records-multi-object';
import type { SalesforceOrgUi } from '@jetstream/types';
import { assertValidMigrationTarget } from './data-migration-utils';

export interface MigrationRunOptions {
  sourceOrg: SalesforceOrgUi;
  targetOrg: SalesforceOrgUi;
  apiVersion: string;
  isCancelled: () => boolean;
  onRequestUpdate: (requests: LoadMultiObjectRequestWithResult[]) => void;
}

/**
 * Sends each composite graph request to the TARGET org in order. Every graph is an all-or-nothing transaction,
 * so a failure never leaves a partial group behind. Cancelling stops between requests, since a request that has
 * been sent cannot be recalled.
 */
export async function runMigrationRequests(
  requests: LoadMultiObjectRequestWithResult[],
  { sourceOrg, targetOrg, apiVersion, isCancelled, onRequestUpdate }: MigrationRunOptions,
): Promise<{ requests: LoadMultiObjectRequestWithResult[]; cancelled: boolean }> {
  // The last line of defense: nothing is ever sent back into the source org
  assertValidMigrationTarget(sourceOrg, targetOrg);
  let current = requests;
  const update = (index: number, change: (request: LoadMultiObjectRequestWithResult) => LoadMultiObjectRequestWithResult) => {
    current = current.map((request, requestIndex) => (requestIndex === index ? change(request) : request));
    onRequestUpdate(current);
  };

  const { cancelled } = await runCompositeGraphRequests(targetOrg, apiVersion, requests, {
    isCancelled,
    onRequestStarted: update,
    onRequestSettled: update,
  });
  return { requests: current, cancelled };
}
