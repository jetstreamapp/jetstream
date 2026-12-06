import { HTTP } from '@jetstream/shared/constants';
import { bulkApiEnsureTyped, ensureArray, getErrorMessage } from '@jetstream/shared/utils';
import {
  BulkApiCreateJobRequestPayload,
  BulkApiDownloadType,
  BulkJobBatchInfoUntyped,
  BulkJobUntyped,
  BulkJobWithBatches,
} from '@jetstream/types';
import { ApiConnection } from './connection';
import { concatenateCsvStreams } from './csv-stream.utils';
import { SalesforceApi, assertSalesforceId, prepareBulkApiRequestPayload, prepareCloseOrAbortJobPayload } from './utils';

export class ApiBulk extends SalesforceApi {
  constructor(connection: ApiConnection) {
    super(connection);
  }

  async createJob(options: BulkApiCreateJobRequestPayload) {
    const result = await this.apiRequest<{ jobInfo: BulkJobUntyped }>({
      sessionInfo: this.sessionInfo,
      url: this.getBulkApiUrl('/job'),
      method: 'POST',
      body: prepareBulkApiRequestPayload(options),
      headers: { [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.CSV, Accept: HTTP.CONTENT_TYPE.XML },
      outputType: 'xml',
    }).then(({ jobInfo }) => bulkApiEnsureTyped(jobInfo));

    return result;
  }

  async getJob(jobId: string): Promise<BulkJobWithBatches> {
    const [jobResults, batchesResults] = await Promise.all([
      this.apiRequest<{ jobInfo: BulkJobUntyped }>({
        sessionInfo: this.sessionInfo,
        url: this.getBulkApiUrl(`/job/${assertSalesforceId(jobId, 'jobId')}`),
        outputType: 'xml',
        headers: { [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.XML, Accept: HTTP.CONTENT_TYPE.XML },
      }).then(({ jobInfo }) => bulkApiEnsureTyped(jobInfo)),
      this.apiRequest<{ batchInfoList: { batchInfo: BulkJobBatchInfoUntyped[] } }>({
        sessionInfo: this.sessionInfo,
        url: this.getBulkApiUrl(`/job/${assertSalesforceId(jobId, 'jobId')}/batch`),
        method: 'GET',
        outputType: 'xml',
        headers: { Accept: HTTP.CONTENT_TYPE.XML },
      })
        .then(({ batchInfoList }) => ensureArray(batchInfoList.batchInfo))
        .then((batchInfoItems) => batchInfoItems.map((batchInfo) => bulkApiEnsureTyped(batchInfo))),
    ]);

    return { ...jobResults, batches: batchesResults || [] };
  }

  async closeJob(jobId: string, state: 'Closed' | 'Aborted' = 'Closed') {
    const result = await this.apiRequest<{ jobInfo: BulkJobUntyped }>({
      sessionInfo: this.sessionInfo,
      url: this.getBulkApiUrl(`/job/${assertSalesforceId(jobId, 'jobId')}`),
      method: 'POST',
      body: prepareCloseOrAbortJobPayload(state),
      headers: { [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.CSV, Accept: HTTP.CONTENT_TYPE.XML },
      outputType: 'xml',
    }).then(({ jobInfo }) => bulkApiEnsureTyped(jobInfo));

    return result;
  }

  async addBatchToJob(
    body: string | Buffer | ArrayBuffer,
    jobId: string,
    closeJob = false,
    contentType: typeof HTTP.CONTENT_TYPE.CSV | typeof HTTP.CONTENT_TYPE.ZIP_CSV = HTTP.CONTENT_TYPE.CSV,
    /** Set when `body` is already gzip-compressed - Salesforce decodes it */
    contentEncoding?: 'gzip',
  ) {
    const result = await this.apiRequest<{ batchInfo: BulkJobBatchInfoUntyped }>({
      sessionInfo: this.sessionInfo,
      url: this.getBulkApiUrl(`/job/${assertSalesforceId(jobId, 'jobId')}/batch`),
      method: 'POST',
      body,
      headers: {
        [HTTP.HEADERS.CONTENT_TYPE]: contentType,
        Accept: HTTP.CONTENT_TYPE.XML,
        ...(contentEncoding && { [HTTP.HEADERS.CONTENT_ENCODING]: contentEncoding }),
      },
      outputType: 'xml',
      rawBody: true,
    }).then(({ batchInfo }) => bulkApiEnsureTyped(batchInfo));

    if (closeJob) {
      // Salesforce has already accepted the batch by this point, so letting a failed close reject the
      // whole call would throw away a result the caller needs - callers treat a rejection as "this batch
      // failed" and record every row in it as an error, while Salesforce goes on to process them. The
      // job is left Open instead, which Salesforce eventually expires on its own.
      try {
        await this.closeJob(jobId, 'Closed');
      } catch (ex) {
        this.logger.warn({ message: getErrorMessage(ex), jobId }, 'Batch was accepted but closing the job failed');
      }
    }

    return result;
  }

  async getQueryResultsJobIds(jobId: string, batchId: string): Promise<string[]> {
    const results = await this.apiRequest<{ 'result-list': { result: string | string[] } }>({
      sessionInfo: this.sessionInfo,
      url: this.getBulkApiUrl(`/job/${assertSalesforceId(jobId, 'jobId')}/batch/${assertSalesforceId(batchId, 'batchId')}/result`),
      method: 'GET',
      headers: { [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.XML_UTF8, Accept: HTTP.CONTENT_TYPE.XML },
      outputType: 'xml',
    }).then((resultXml) => ensureArray(resultXml?.['result-list']?.result));
    return results;
  }

  /**
   * Stream every result file of a Bulk API v1 query batch as a single CSV.
   *
   * Salesforce splits large query results into multiple files (up to 15, each up to 1GB), and each file repeats
   * the CSV header row, so files 2..n have their header line dropped. Files are fetched one at a time, in order,
   * as the stream is consumed. A batch with no result files produces an empty stream.
   */
  async downloadQueryResults(jobId: string, batchId: string): Promise<ReadableStream<Uint8Array>> {
    const resultIds = await this.getQueryResultsJobIds(jobId, batchId);
    return concatenateCsvStreams(resultIds.map((resultId) => () => this.downloadRecords(jobId, batchId, 'result', resultId)));
  }

  // Stream results from SFDC to user
  async downloadRecords(
    jobId: string,
    batchId: string,
    type: BulkApiDownloadType,
    /** For query jobs, an id is required - prefer `downloadQueryResults`, which includes every result file */
    resultId?: string,
  ) {
    const urlSuffix = resultId ? `/${assertSalesforceId(resultId, 'resultId')}` : '';
    const results = await this.apiRequest<ReadableStream<Uint8Array>>({
      sessionInfo: this.sessionInfo,
      url: this.getBulkApiUrl(
        `/job/${assertSalesforceId(jobId, 'jobId')}/batch/${assertSalesforceId(batchId, 'batchId')}/${type}${urlSuffix}`,
      ),
      method: 'GET',
      headers: { [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.XML_UTF8, Accept: HTTP.CONTENT_TYPE.CSV },
      outputType: 'stream',
    });
    return results;
  }
}
