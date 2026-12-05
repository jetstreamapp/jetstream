import type {
  BulkBatchRef,
  BulkBatchState,
  CollectionResult,
  OrgClient,
  OrgInfo,
  OrgLimits,
  QueryOptions,
  RunHeaders,
  SfRecord,
} from '@jetstream/data-migration-engine';
import { getSandboxNameFromUrl } from '@jetstream/data-migration-engine';
import {
  bulkApiAddBatchToJob,
  bulkApiCloseJob,
  bulkApiCreateJob,
  bulkApiGetJob,
  bulkApiGetRecords,
  describeGlobal,
  describeSObject,
  genericRequest,
  getApiErrorCode,
  query,
  queryMore,
} from '@jetstream/shared/data';
import type { BulkJobResultRecord, DescribeGlobalSObjectResult, DescribeSObjectResult, SalesforceOrgUi } from '@jetstream/types';

const BATCH_STATES: Record<string, BulkBatchState> = {
  Queued: 'queued',
  InProgress: 'inProgress',
  Completed: 'completed',
  Failed: 'failed',
  NotProcessed: 'notProcessed',
};

/**
 * The engine tells a limit error from any other rejection by `errorCode`. Jetstream's request errors carry the
 * Salesforce code in `additionalData`, so it is copied to where the engine looks.
 */
async function withSalesforceErrorCode<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (ex) {
    const errorCode = getApiErrorCode(ex);
    throw errorCode && ex instanceof Error ? Object.assign(ex, { errorCode }) : ex;
  }
}

function stripAttributes(records: SfRecord[]): SfRecord[] {
  return records.map(({ attributes: _attributes, ...record }) => record);
}

/**
 * The engine's view of a connected org, backed by the same Jetstream API calls every other tool uses. The same code
 * runs on web, desktop, the browser extension and canvas, because the transport is chosen below this layer.
 */
export class JetstreamOrgClient implements OrgClient {
  private describeCache = new Map<string, Promise<DescribeSObjectResult>>();
  private describeGlobalCache: Promise<DescribeGlobalSObjectResult[]> | null = null;

  constructor(
    private org: SalesforceOrgUi,
    /** e.g. `v66.0` */
    private apiVersion: string,
  ) {}

  private get dataPath() {
    return `/services/data/${this.apiVersion}`;
  }

  async info(): Promise<OrgInfo> {
    const { organizationId, userId, instanceUrl, orgIsSandbox, label, username } = this.org;
    return {
      orgId: organizationId,
      userId,
      isSandbox: !!orgIsSandbox,
      sandboxName: orgIsSandbox ? getSandboxNameFromUrl(instanceUrl) : null,
      instanceUrl,
      label: label || username,
    };
  }

  describeGlobal(): Promise<DescribeGlobalSObjectResult[]> {
    if (!this.describeGlobalCache) {
      const request = describeGlobal(this.org).then(({ data }) => data.sobjects);
      request.catch(() => (this.describeGlobalCache = null));
      this.describeGlobalCache = request;
    }
    return this.describeGlobalCache;
  }

  describe(sobject: string): Promise<DescribeSObjectResult> {
    if (!this.describeCache.has(sobject)) {
      // The stored copy may predate a field that was just added, and a migration must see the org as it is now.
      // That costs one request per object each time a migration is opened; after that this client answers from memory.
      const request = describeSObject(this.org, sobject, false, true).then(({ data }) => data);
      request.catch(() => this.describeCache.delete(sobject));
      this.describeCache.set(sobject, request);
    }
    return this.describeCache.get(sobject) as Promise<DescribeSObjectResult>;
  }

  async limits(): Promise<OrgLimits> {
    const result = await genericRequest<Record<string, { Max: number; Remaining: number }>>(this.org, {
      method: 'GET',
      url: `${this.dataPath}/limits`,
      isTooling: false,
    });
    const pick = (name: string) => (result[name] ? { max: result[name].Max, remaining: result[name].Remaining } : undefined);
    return {
      dailyApiRequests: pick('DailyApiRequests'),
      dailyBulkApiBatches: pick('DailyBulkApiBatches'),
      dataStorageMb: pick('DataStorageMB'),
    };
  }

  async count(soql: string): Promise<number> {
    return (await query(this.org, soql)).queryResults.totalSize;
  }

  async queryPages(soql: string, onPage: (records: SfRecord[]) => Promise<void>, options: QueryOptions = {}): Promise<void> {
    let { queryResults } = await query(this.org, soql, false, false, options.signal);
    for (;;) {
      await onPage(stripAttributes(queryResults.records));
      if (queryResults.done || !queryResults.nextRecordsUrl) {
        return;
      }
      ({ queryResults } = await queryMore(this.org, queryResults.nextRecordsUrl, false, options.signal));
    }
  }

  async collections(
    op: 'insert' | 'update' | 'delete',
    sobject: string,
    records: SfRecord[],
    headers: RunHeaders = {},
  ): Promise<CollectionResult[]> {
    const requestHeaders = {
      'Sforce-Auto-Assign': headers.runAssignmentRules ? 'TRUE' : 'FALSE',
      ...(headers.allowDuplicates ? { 'Sforce-Duplicate-Rule-Header': 'allowSave=true' } : {}),
    };
    const results = await withSalesforceErrorCode(() =>
      genericRequest<{ id?: string; success: boolean; errors?: { statusCode: string; message: string; fields?: string[] }[] }[]>(
        this.org,
        op === 'delete'
          ? {
              method: 'DELETE',
              url: `${this.dataPath}/composite/sobjects?ids=${records.map(({ Id }) => Id).join(',')}&allOrNone=false`,
              isTooling: false,
              headers: requestHeaders,
            }
          : {
              method: op === 'insert' ? 'POST' : 'PATCH',
              url: `${this.dataPath}/composite/sobjects`,
              isTooling: false,
              headers: requestHeaders,
              body: { allOrNone: false, records: records.map((record) => ({ attributes: { type: sobject }, ...record })) },
            },
      ),
    );
    return results.map((result) => ({
      id: result.id ?? null,
      success: !!result.success,
      errors: (result.errors ?? []).map(({ statusCode, message, fields }) => ({
        code: statusCode ?? 'UNKNOWN',
        message: message ?? '',
        fields,
      })),
    }));
  }

  async bulkSubmit(
    op: 'insert' | 'update' | 'delete',
    sobject: string,
    csv: string,
    options: { serial: boolean; jobId?: string },
  ): Promise<BulkBatchRef> {
    return withSalesforceErrorCode(async () => {
      const jobId =
        options.jobId ??
        (await bulkApiCreateJob(this.org, { type: op.toUpperCase() as 'INSERT', sObject: sobject, serialMode: options.serial })).id;
      if (!jobId) {
        throw new Error('Salesforce did not return a Bulk API job');
      }
      try {
        const batch = await bulkApiAddBatchToJob(this.org, jobId, csv, false);
        return { jobId, batchId: batch.id };
      } catch (ex) {
        if (!options.jobId) {
          // The job was opened for this batch alone, so nothing else will close it
          await bulkApiCloseJob(this.org, jobId).catch(() => undefined);
        }
        throw ex;
      }
    });
  }

  async bulkPoll(ref: BulkBatchRef): Promise<{ state: BulkBatchState; message?: string }> {
    const job = await bulkApiGetJob(this.org, ref.jobId);
    const batch = job.batches.find(({ id }) => id === ref.batchId);
    const state = BATCH_STATES[batch?.state ?? ''];
    if (!state) {
      // Waiting on a batch that is missing, or in a state that is not understood, would never end
      throw new Error(`Salesforce returned an unexpected Bulk API batch state: ${batch?.state ?? 'batch not found'}`);
    }
    return { state, message: batch?.stateMessage };
  }

  async bulkResults(ref: BulkBatchRef): Promise<CollectionResult[]> {
    const rows = await bulkApiGetRecords<BulkJobResultRecord>(this.org, ref.jobId, ref.batchId, 'result');
    return rows.map(({ Id, Success, Error: error }) => {
      const success = Success === true || (Success as unknown) === 'true';
      const [code, ...rest] = (error ?? '').split(':');
      return { id: Id || null, success, errors: success ? [] : [{ code: code || 'UNKNOWN', message: rest.join(':') || error || '' }] };
    });
  }

  async bulkCloseJob(jobId: string): Promise<void> {
    await bulkApiCloseJob(this.org, jobId);
  }
}
