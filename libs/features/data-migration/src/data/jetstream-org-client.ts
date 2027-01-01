import type {
  BulkBatchRef,
  BulkBatchState,
  BulkBatchStatus,
  CollectionResult,
  OrgClient,
  OrgInfo,
  OrgLimits,
  QueryOptions,
  RunHeaders,
  SfRecord,
} from '@jetstream/data-migration-engine';
import { getSandboxNameFromUrl, parseBulkErrors, parseServerDate, to15 } from '@jetstream/data-migration-engine';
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
  manualRequest,
  query,
  queryMore,
} from '@jetstream/shared/data';
import { getErrorMessage } from '@jetstream/shared/utils';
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

/** The connected user cannot read the Organization object. Any other failure says nothing about the org. */
const NO_ACCESS_ERROR_CODES = ['INVALID_TYPE', 'INVALID_FIELD', 'INSUFFICIENT_ACCESS', 'INSUFFICIENT_ACCESS_OR_READONLY'];
/** Only the web app passes the code on. The other platforms have the text Salesforce sends with it. */
const NO_ACCESS_MESSAGE = /sObject type '\w+' is not supported|No such column '\w+' on entity|insufficient access/i;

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
  private infoCache: Promise<OrgInfo> | null = null;

  constructor(
    private org: SalesforceOrgUi,
    /** e.g. `v66.0` */
    private apiVersion: string,
  ) {}

  private get dataPath() {
    return `/services/data/${this.apiVersion}`;
  }

  /** Remembered only once the org has answered, so a failed request can be tried again */
  info(): Promise<OrgInfo> {
    if (!this.infoCache) {
      const request = this.readInfo();
      const forget = () => (this.infoCache = null);
      request.then(({ isSandbox }) => isSandbox === null && forget(), forget);
      this.infoCache = request;
    }
    return this.infoCache;
  }

  /** The stored org record can be missing what kind of org this is, or be out of date, so the org itself is asked */
  private async readInfo(): Promise<OrgInfo> {
    const { organizationId, userId, instanceUrl, orgIsSandbox, username } = this.org;
    const label = this.org.label || username;
    const organization = await this.readOrganization(label);
    if (organization?.Id && to15(organization.Id) !== to15(organizationId)) {
      throw new Error(`${label} is now connected to a different org. Remove it from Jetstream and connect it again.`);
    }
    // Without the Id there is no telling which org answered
    const isSandbox = organization?.Id && typeof organization.IsSandbox === 'boolean' ? organization.IsSandbox : null;
    return {
      orgId: organizationId,
      userId,
      isSandbox,
      sandboxName: (isSandbox ?? orgIsSandbox) ? getSandboxNameFromUrl(instanceUrl) : null,
      instanceUrl,
      label,
    };
  }

  private async readOrganization(label: string): Promise<{ Id?: string; IsSandbox?: boolean } | null> {
    try {
      const { queryResults } = await query<{ Id?: string; IsSandbox?: boolean }>(this.org, 'SELECT Id, IsSandbox FROM Organization');
      return queryResults.records[0] ?? null;
    } catch (ex) {
      if (NO_ACCESS_ERROR_CODES.includes(getApiErrorCode(ex) ?? '') || NO_ACCESS_MESSAGE.test(getErrorMessage(ex))) {
        return null;
      }
      throw new Error(`Could not check which org ${label} is connected to. Try again. ${getErrorMessage(ex)}`, { cause: ex });
    }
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

  async serverTime() {
    // Every answer from Salesforce says when it was sent, and this is the request that returns the headers with it
    const { headers } = await manualRequest(this.org, { method: 'GET', url: `${this.dataPath}/limits` });
    return parseServerDate(headers ? JSON.parse(headers).date : undefined);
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
              body: { allOrNone: false, records: records.map((record) => ({ ...record, attributes: { type: sobject } })) },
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

  async bulkCreateJob(op: 'insert' | 'update' | 'delete', sobject: string, { serial }: { serial: boolean }): Promise<string> {
    const { id } = await withSalesforceErrorCode(() =>
      bulkApiCreateJob(this.org, { type: op.toUpperCase() as 'INSERT', sObject: sobject, serialMode: serial }),
    );
    if (!id) {
      throw new Error('Salesforce did not return a Bulk API job');
    }
    return id;
  }

  async bulkSubmit(jobId: string, csv: string): Promise<BulkBatchRef> {
    const batch = await withSalesforceErrorCode(() => bulkApiAddBatchToJob(this.org, jobId, csv, false));
    return { jobId, batchId: batch.id };
  }

  async bulkListBatches(jobId: string): Promise<BulkBatchRef[]> {
    return (await withSalesforceErrorCode(() => bulkApiGetJob(this.org, jobId))).batches.map(({ id }) => ({ jobId, batchId: id }));
  }

  async bulkPoll(ref: BulkBatchRef): Promise<BulkBatchStatus> {
    const job = await withSalesforceErrorCode(() => bulkApiGetJob(this.org, ref.jobId, { keepDates: true }));
    const batch = job.batches.find(({ id }) => id === ref.batchId);
    const state = BATCH_STATES[batch?.state ?? ''];
    if (!state) {
      // Waiting on a batch that is missing, or in a state that is not understood, would never end
      throw new Error(`Salesforce returned an unexpected Bulk API batch state: ${batch?.state ?? 'batch not found'}`);
    }
    // Read from XML, so a number can arrive as text
    const processed = parseInt(String(batch?.numberRecordsProcessed), 10);
    return {
      state,
      message: batch?.stateMessage,
      processed: Number.isNaN(processed) ? undefined : processed,
      completedAtServerMs: parseServerDate(batch?.systemModstamp),
    };
  }

  async bulkResults(ref: BulkBatchRef): Promise<CollectionResult[]> {
    const rows = await withSalesforceErrorCode(() => bulkApiGetRecords<BulkJobResultRecord>(this.org, ref.jobId, ref.batchId, 'result'));
    return rows.map(({ Id, Success, Error: error }) => {
      const success = Success === true || (Success as unknown) === 'true';
      return { id: Id || null, success, errors: success ? [] : parseBulkErrors(error) };
    });
  }

  async bulkCloseJob(jobId: string): Promise<void> {
    await withSalesforceErrorCode(() => bulkApiCloseJob(this.org, jobId));
  }
}
