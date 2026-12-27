import { HTTP } from '@jetstream/shared/constants';
import { BulkQuery20Job, BulkQuery20JobResults, BulkQuery20Response, Maybe } from '@jetstream/types';
import { ApiConnection } from './connection';
import { SalesforceApi, assertSalesforceId } from './utils';

export class ApiBulkQuery20 extends SalesforceApi {
  constructor(connection: ApiConnection) {
    super(connection);
  }

  async createJob(query: string, queryAll = false) {
    // https://developer.salesforce.com/docs/atlas.en-us.api_asynch.meta/api_asynch/query_create_job.htm
    return this.apiRequest<BulkQuery20Response>({
      sessionInfo: this.sessionInfo,
      url: this.getRestApiUrl('/jobs/query'),
      method: 'POST',
      body: {
        operation: queryAll ? 'queryAll' : 'query',
        query,
        contentType: 'CSV',
        columnDelimiter: 'COMMA',
        lineEnding: 'LF',
      },
    });
  }

  async getJobs({
    isPkChunkingEnabled,
    jobType,
    concurrencyMode,
    queryLocator,
  }: {
    isPkChunkingEnabled?: boolean;
    jobType?: Maybe<'Classic' | 'V2Query' | 'V2Ingest'>;
    concurrencyMode?: Maybe<'parallel'>;
    queryLocator?: Maybe<string>;
  } = {}) {
    const params = new URLSearchParams();
    if (isPkChunkingEnabled) {
      params.set('isPkChunkingEnabled', isPkChunkingEnabled.toString());
    }
    if (jobType) {
      params.set('jobType', jobType);
    }
    if (concurrencyMode) {
      params.set('concurrencyMode', concurrencyMode);
    }
    if (queryLocator) {
      params.set('queryLocator', queryLocator);
    }
    return this.apiRequest<BulkQuery20JobResults>({
      sessionInfo: this.sessionInfo,
      url: this.getRestApiUrl(`/jobs/query?${params.toString()}`),
      method: 'GET',
    });
  }

  async getJob(jobId: string) {
    return this.apiRequest<BulkQuery20Job>({
      sessionInfo: this.sessionInfo,
      url: this.getRestApiUrl(`/jobs/query/${assertSalesforceId(jobId, 'jobId')}`),
      method: 'GET',
    });
  }

  async getResults(jobId: string, { locator, maxRecords }: { locator?: string; maxRecords?: number }) {
    const params = new URLSearchParams();
    if (locator) {
      params.set('locator', locator);
    }
    if (maxRecords) {
      params.set('maxRecords', maxRecords.toString());
    }
    // TODO: could we stream the results and query more automatically?
    // Headers returned: Sforce-NumberOfRecords, Sforce-Locator
    return this.apiRequest<Response>({
      sessionInfo: this.sessionInfo,
      url: this.getRestApiUrl(`/jobs/query/${assertSalesforceId(jobId, 'jobId')}/results?${params.toString()}`),
      method: 'GET',
      outputType: 'response',
      headers: {
        [HTTP.HEADERS.ACCEPT]: HTTP.CONTENT_TYPE.CSV,
      },
    });
  }

  /**
   * Yields the results as CSV text with a single header row, reading one page after the other.
   *
   * Each page is passed on in the chunks it arrives in, so memory use does not grow with the page size, and the next page
   * is only requested once the caller has consumed the current one. Stopping early cancels the page being read.
   */
  async *getResultsStream(jobId: string, maxRecords = 20000): AsyncGenerator<string, void, undefined> {
    let locator: string | null = null;
    let isFirstPage = true;

    do {
      const params = new URLSearchParams();
      if (locator) {
        params.set('locator', locator);
      }
      if (maxRecords) {
        params.set('maxRecords', maxRecords.toString());
      }
      const response = await this.apiRequest<Response>({
        sessionInfo: this.sessionInfo,
        url: this.getRestApiUrl(`/jobs/query/${assertSalesforceId(jobId, 'jobId')}/results?${params.toString()}`),
        method: 'GET',
        outputType: 'response',
        headers: {
          [HTTP.HEADERS.ACCEPT]: HTTP.CONTENT_TYPE.CSV,
        },
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch data: ${response.statusText}`);
      }

      yield* readCsvPage(response, !isFirstPage);

      isFirstPage = false;
      locator = response.headers.get('Sforce-Locator');
    } while (locator && locator !== 'null');
  }

  async abortJob(jobId: string) {
    return this.apiRequest<BulkQuery20Job>({
      sessionInfo: this.sessionInfo,
      url: this.getRestApiUrl(`/jobs/query/${assertSalesforceId(jobId, 'jobId')}`),
      method: 'PATCH',
      body: { state: 'Aborted' },
    });
  }

  async deleteJob(jobId: string) {
    return this.apiRequest<void>({
      sessionInfo: this.sessionInfo,
      url: this.getRestApiUrl(`/jobs/query/${assertSalesforceId(jobId, 'jobId')}`),
      method: 'DELETE',
      outputType: 'void',
    });
  }
}

/** Reads a CSV response as text chunks. Column names never contain a line break, so the header row ends at the first one. */
async function* readCsvPage(response: Response, skipHeaderRow: boolean): AsyncGenerator<string, void, undefined> {
  if (!response.body) {
    return;
  }
  const reader = response.body.getReader();
  // One decoder for the whole page, so a character split across two chunks stays intact
  const decoder = new TextDecoder();
  let isHeaderRowPending = skipHeaderRow;
  let isFinished = false;
  try {
    while (!isFinished) {
      const { done, value } = await reader.read();
      isFinished = done;
      let text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (isHeaderRowPending) {
        const newlineIndex = text.indexOf('\n');
        if (newlineIndex === -1) {
          continue;
        }
        isHeaderRowPending = false;
        text = text.slice(newlineIndex + 1);
      }
      if (text) {
        yield text;
      }
    }
  } finally {
    if (!isFinished) {
      // Not awaited: the caller is done with this page, and a failure to cancel must not replace the original error
      reader.cancel().catch(() => undefined);
    }
  }
}
