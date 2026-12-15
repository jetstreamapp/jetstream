import { logger } from '@jetstream/shared/client-logger';
import { genericRequest } from '@jetstream/shared/data';
import { getErrorMessage } from '@jetstream/shared/utils';
import type { CompositeGraphResponse, CompositeGraphResponseBody, SalesforceOrgUi } from '@jetstream/types';
import type { LoadMultiObjectRequestWithResult } from './load-records-multi-object-types';

/** Merge Salesforce composite graph responses into a fresh copy of the request (no shared-state mutation) */
export function applyResultsToRequest(
  request: LoadMultiObjectRequestWithResult,
  results: CompositeGraphResponse[],
): LoadMultiObjectRequestWithResult {
  const dataWithResultsByGraphId = { ...request.dataWithResultsByGraphId };
  const recordWithResponseByRefId = { ...request.recordWithResponseByRefId };

  results.forEach((result) => {
    // in some random cases the response body is an array, but in all or most other cases it is an object
    const compositeResponse = result.graphResponse.compositeResponse.map((response) => ({
      ...response,
      body: Array.isArray(response.body) ? response.body[0] : response.body,
    }));

    dataWithResultsByGraphId[result.graphId] = {
      ...dataWithResultsByGraphId[result.graphId],
      isSuccess: result.isSuccessful,
      compositeResponse,
    };

    compositeResponse.forEach((recordResponse) => {
      recordWithResponseByRefId[recordResponse.referenceId] = {
        ...recordWithResponseByRefId[recordResponse.referenceId],
        response: recordResponse,
      };
    });
  });

  return { ...request, finished: new Date(), loading: false, results, dataWithResultsByGraphId, recordWithResponseByRefId };
}

export type CompositeGraphRequestUpdate = (request: LoadMultiObjectRequestWithResult) => LoadMultiObjectRequestWithResult;

export interface CompositeGraphRunOptions {
  /** Checked before each request is sent */
  isCancelled: () => boolean;
  /** The request at `requestIdx` is about to be sent. `applyUpdate` marks it as loading. */
  onRequestStarted: (requestIdx: number, applyUpdate: CompositeGraphRequestUpdate) => void;
  /** The request at `requestIdx` succeeded or failed. `applyUpdate` merges the outcome into it. */
  onRequestSettled: (requestIdx: number, applyUpdate: CompositeGraphRequestUpdate) => void;
}

/**
 * Sends composite graph requests to the org one after the other. The caller owns the request state, so every change
 * is handed over as a pure update to apply. Cancelling stops between requests - a request already sent to Salesforce
 * cannot be aborted because each graph is an atomic transaction on the server.
 */
export async function runCompositeGraphRequests(
  org: SalesforceOrgUi,
  apiVersion: string,
  requests: LoadMultiObjectRequestWithResult[],
  { isCancelled, onRequestStarted, onRequestSettled }: CompositeGraphRunOptions,
): Promise<{ cancelled: boolean }> {
  for (let requestIdx = 0; requestIdx < requests.length; requestIdx++) {
    if (isCancelled()) {
      return { cancelled: true };
    }
    onRequestStarted(requestIdx, (request) => ({ ...request, loading: true, started: new Date() }));
    try {
      const response = await genericRequest<CompositeGraphResponseBody>(org, {
        method: 'POST',
        url: `/services/data/${apiVersion}/composite/graph`,
        body: { graphs: requests[requestIdx].data },
        isTooling: false,
      });
      logger.info('[COMPOSITE GRAPH] Request finished', { response });
      onRequestSettled(requestIdx, (request) => applyResultsToRequest(request, response.graphs));
    } catch (ex) {
      logger.error('[COMPOSITE GRAPH] Request failed', ex);
      const errorMessage = getErrorMessage(ex);
      onRequestSettled(requestIdx, (request) => ({ ...request, finished: new Date(), loading: false, errorMessage }));
    }
  }
  return { cancelled: false };
}
