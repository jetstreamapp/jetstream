import type { DescribeGlobalSObjectResult, DescribeSObjectResult } from '@jetstream/types';
import { parseCsv } from '../csv';
import { parseServerDate } from '../server-clock';
import type {
  BulkBatchRef,
  BulkBatchState,
  BulkBatchStatus,
  CollectionResult,
  OrgClient,
  OrgInfo,
  OrgLimits,
  QueryOptions,
  RecordError,
  RunHeaders,
  SfRecord,
} from '../types';

export interface RestOrgClientOptions {
  instanceUrl: string;
  accessToken: string;
  /** e.g. `66.0` */
  apiVersion: string;
  label?: string;
  /** Called once when Salesforce rejects the token, to get a new one */
  refreshAccessToken?: () => Promise<string>;
  fetchFn?: typeof fetch;
}

const READ_RETRIES = 3;
const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export class SalesforceRequestError extends Error {
  constructor(
    message: string,
    public status: number,
    public errorCode?: string,
  ) {
    super(message);
    this.name = 'SalesforceRequestError';
  }
}

/** Works out what a sandbox appends to production usernames from its My Domain url (`mydomain--name.sandbox...`) */
export function getSandboxNameFromUrl(instanceUrl: string): string | null {
  const match = /--([a-z0-9]+)\.sandbox\./i.exec(instanceUrl);
  return match ? match[1].toLowerCase() : null;
}

export function coerceCsvValue(value: string, fieldType: string | undefined): unknown {
  if (value === '') {
    return null;
  }
  switch (fieldType) {
    case 'boolean':
      // Spreadsheets write TRUE and FALSE
      return value.trim().toLowerCase() === 'true';
    case 'int':
    case 'double':
    case 'long':
    case 'currency':
    case 'percent': {
      // A value that is not a number (a cell formatted as "$1,000") is kept as it is, so Salesforce names the field
      // in its error instead of the field being silently left empty
      const number = Number(value);
      return Number.isFinite(number) ? number : value;
    }
    default:
      return value;
  }
}

const BULK_ERROR_FIELDS = /^\s*[A-Za-z]\w*(?:\s*,\s*[A-Za-z]\w*)*\s*$/;

/**
 * Bulk API results hold the errors of a record as one text, `CODE:message:Field1,Field2 --`, several in a row when
 * there are more. The message may contain colons itself, and the list of fields may be empty.
 */
export function parseBulkErrors(text: string | null | undefined): RecordError[] {
  const errors = (text ?? '')
    .split(/\s*--(?=\s*(?:[A-Z][A-Z_]+:|$))/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!errors.length) {
    return [{ code: 'UNKNOWN', message: '' }];
  }
  return errors.map((error) => {
    const [code, ...rest] = error.split(':');
    if (!rest.length) {
      return { code: 'UNKNOWN', message: error };
    }
    const fieldList = rest.length > 1 ? rest[rest.length - 1] : undefined;
    // Without a space in front it is the list of fields. With one it is the end of a sentence ("invalid email: foo").
    const hasFields = !!fieldList && !fieldList.startsWith(' ') && BULK_ERROR_FIELDS.test(fieldList);
    const message = (hasFields || fieldList === '' ? rest.slice(0, -1) : rest).join(':').trim();
    return {
      code: code || 'UNKNOWN',
      message: message || error,
      ...(hasFields ? { fields: fieldList.split(',').map((fieldName) => fieldName.trim()) } : {}),
    };
  });
}

function stripAttributes(records: SfRecord[]): SfRecord[] {
  records.forEach((record) => {
    delete record.attributes;
  });
  return records;
}

function toCollectionResults(results: any[]): CollectionResult[] {
  return results.map((result) => ({
    id: result.id ?? null,
    success: !!result.success,
    errors: (result.errors ?? []).map((error: any) => ({
      code: error.statusCode ?? 'UNKNOWN',
      message: error.message ?? '',
      fields: error.fields,
    })),
  }));
}

/**
 * Talks to Salesforce directly with an access token. Used by scripts and integration tests; the browser cannot use
 * it (no CORS), there the engine is given a client that goes through the Jetstream API.
 */
export class RestOrgClient implements OrgClient {
  readonly supportsBulkQuery = true;
  private accessToken: string;
  private fetchFn: typeof fetch;
  private infoPromise: Promise<OrgInfo> | null = null;
  private describeCache = new Map<string, Promise<DescribeSObjectResult>>();

  constructor(private options: RestOrgClientOptions) {
    this.accessToken = options.accessToken;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private get dataPath() {
    return `/services/data/v${this.options.apiVersion}`;
  }

  private async request(
    method: string,
    path: string,
    {
      body,
      headers = {},
      signal,
      retries = 0,
      raw = false,
    }: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; retries?: number; raw?: boolean } = {},
  ): Promise<any> {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        const isBulkV1 = path.startsWith('/services/async/');
        response = await this.fetchFn(`${this.options.instanceUrl}${path}`, {
          method,
          signal,
          headers: {
            ...(isBulkV1 ? { 'X-SFDC-Session': this.accessToken } : { Authorization: `Bearer ${this.accessToken}` }),
            ...(body !== undefined && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}),
            ...headers,
          },
          body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        });
      } catch (ex) {
        if (signal?.aborted || attempt >= retries) {
          throw ex;
        }
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (response.status === 401 && this.options.refreshAccessToken && !refreshed) {
        refreshed = true;
        this.accessToken = await this.options.refreshAccessToken();
        continue;
      }
      if (response.status >= 500 && attempt < retries) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      const text = await response.text();
      if (!response.ok) {
        let errorCode: string | undefined;
        let message = text.slice(0, 500);
        try {
          const parsed = JSON.parse(text);
          const first = Array.isArray(parsed) ? parsed[0] : parsed;
          errorCode = first?.errorCode ?? first?.exceptionCode;
          message = first?.message ?? first?.exceptionMessage ?? message;
        } catch {
          // Bulk API errors are XML. Anything else keeps the text.
          errorCode = /<exceptionCode>([^<]+)<\/exceptionCode>/.exec(text)?.[1];
          message = /<exceptionMessage>([^<]*)<\/exceptionMessage>/.exec(text)?.[1] || message;
        }
        throw new SalesforceRequestError(message, response.status, errorCode);
      }
      if (raw || !text) {
        return raw ? { text, headers: response.headers } : null;
      }
      return JSON.parse(text);
    }
  }

  info(): Promise<OrgInfo> {
    if (!this.infoPromise) {
      this.infoPromise = (async () => {
        const [userInfo, organization] = await Promise.all([
          this.request('GET', '/services/oauth2/userinfo', { retries: READ_RETRIES }),
          this.request('GET', `${this.dataPath}/query?q=${encodeURIComponent('SELECT Id, Name, IsSandbox FROM Organization')}`, {
            retries: READ_RETRIES,
          }),
        ]);
        const { Id, Name, IsSandbox } = organization.records[0];
        return {
          orgId: Id,
          userId: userInfo.user_id,
          isSandbox: !!IsSandbox,
          sandboxName: IsSandbox ? getSandboxNameFromUrl(this.options.instanceUrl) : null,
          instanceUrl: this.options.instanceUrl,
          label: this.options.label ?? Name,
        };
      })();
    }
    return this.infoPromise;
  }

  async describeGlobal(): Promise<DescribeGlobalSObjectResult[]> {
    const result = await this.request('GET', `${this.dataPath}/sobjects`, { retries: READ_RETRIES });
    return result.sobjects;
  }

  describe(sobject: string): Promise<DescribeSObjectResult> {
    if (!this.describeCache.has(sobject)) {
      this.describeCache.set(sobject, this.request('GET', `${this.dataPath}/sobjects/${sobject}/describe`, { retries: READ_RETRIES }));
    }
    return this.describeCache.get(sobject) as Promise<DescribeSObjectResult>;
  }

  async limits(): Promise<OrgLimits> {
    const result = await this.request('GET', `${this.dataPath}/limits`, { retries: READ_RETRIES });
    const pick = (name: string) => (result[name] ? { max: result[name].Max, remaining: result[name].Remaining } : undefined);
    return {
      dailyApiRequests: pick('DailyApiRequests'),
      dailyBulkApiBatches: pick('DailyBulkApiBatches'),
      dataStorageMb: pick('DataStorageMB'),
    };
  }

  async serverTime() {
    const { headers } = await this.request('GET', `${this.dataPath}/limits`, { raw: true });
    return parseServerDate(headers.get('date'));
  }

  async count(soql: string): Promise<number> {
    const result = await this.request('GET', `${this.dataPath}/query?q=${encodeURIComponent(soql)}`, { retries: READ_RETRIES });
    return result.totalSize;
  }

  async queryPages(soql: string, onPage: (records: SfRecord[]) => Promise<void>, options: QueryOptions = {}): Promise<void> {
    if (options.preferBulk) {
      return this.bulkQueryPages(soql, onPage, options);
    }
    let result = await this.request('GET', `${this.dataPath}/query?q=${encodeURIComponent(soql)}`, {
      retries: READ_RETRIES,
      signal: options.signal,
      headers: { 'Sforce-Query-Options': 'batchSize=2000' },
    });
    for (;;) {
      await onPage(stripAttributes(result.records));
      if (result.done || !result.nextRecordsUrl) {
        return;
      }
      result = await this.request('GET', result.nextRecordsUrl, { retries: READ_RETRIES, signal: options.signal });
    }
  }

  /** Bulk API 2.0 query: one job, results read in pages of CSV */
  private async bulkQueryPages(soql: string, onPage: (records: SfRecord[]) => Promise<void>, options: QueryOptions): Promise<void> {
    const job = await this.request('POST', `${this.dataPath}/jobs/query`, { body: { operation: 'query', query: soql } });
    let delay = 1000;
    for (;;) {
      const state = await this.request('GET', `${this.dataPath}/jobs/query/${job.id}`, { retries: READ_RETRIES, signal: options.signal });
      if (state.state === 'JobComplete') {
        break;
      }
      if (state.state === 'Failed' || state.state === 'Aborted') {
        throw new SalesforceRequestError(state.errorMessage || `The query job ${state.state.toLowerCase()}`, 400, 'BULK_QUERY_FAILED');
      }
      await sleep(delay);
      delay = Math.min(delay * 1.5, 10_000);
    }
    let locator: string | null = null;
    do {
      const { text, headers }: { text: string; headers: Headers } = await this.request(
        'GET',
        `${this.dataPath}/jobs/query/${job.id}/results?maxRecords=5000${locator ? `&locator=${encodeURIComponent(locator)}` : ''}`,
        { raw: true, retries: READ_RETRIES, signal: options.signal, headers: { Accept: 'text/csv' } },
      );
      const rows = parseCsv(text);
      const header = rows.shift() ?? [];
      await onPage(
        rows.map((row) => {
          const record: SfRecord = {};
          header.forEach((fieldName, i) => {
            record[fieldName] = coerceCsvValue(row[i] ?? '', options.fieldTypes?.[fieldName]);
          });
          return record;
        }),
      );
      const nextLocator = headers.get('Sforce-Locator');
      locator = nextLocator && nextLocator !== 'null' ? nextLocator : null;
    } while (locator);
  }

  async collections(
    op: 'insert' | 'update' | 'delete',
    sobject: string,
    records: SfRecord[],
    headers: RunHeaders = {},
    signal?: AbortSignal,
  ): Promise<CollectionResult[]> {
    const requestHeaders: Record<string, string> = {
      'Sforce-Auto-Assign': headers.runAssignmentRules ? 'TRUE' : 'FALSE',
      ...(headers.allowDuplicates ? { 'Sforce-Duplicate-Rule-Header': 'allowSave=true' } : {}),
    };
    if (op === 'delete') {
      const ids = records.map(({ Id }) => Id).join(',');
      const results = await this.request('DELETE', `${this.dataPath}/composite/sobjects?ids=${ids}&allOrNone=false`, {
        signal,
        headers: requestHeaders,
      });
      return toCollectionResults(results);
    }
    const results = await this.request(op === 'insert' ? 'POST' : 'PATCH', `${this.dataPath}/composite/sobjects`, {
      signal,
      headers: requestHeaders,
      body: { allOrNone: false, records: records.map((record) => ({ ...record, attributes: { type: sobject } })) },
    });
    return toCollectionResults(results);
  }

  private get asyncPath() {
    return `/services/async/${this.options.apiVersion}`;
  }

  async bulkCreateJob(op: 'insert' | 'update' | 'delete', sobject: string, { serial }: { serial: boolean }): Promise<string> {
    const job = await this.request('POST', `${this.asyncPath}/job`, {
      body: { operation: op, object: sobject, contentType: 'CSV', concurrencyMode: serial ? 'Serial' : 'Parallel' },
    });
    return job.id;
  }

  async bulkSubmit(jobId: string, csv: string): Promise<BulkBatchRef> {
    const { text } = await this.request('POST', `${this.asyncPath}/job/${jobId}/batch`, {
      body: csv,
      raw: true,
      headers: { 'Content-Type': 'text/csv; charset=UTF-8', Accept: 'application/json' },
    });
    const batchId = /<id>([^<]+)<\/id>/.exec(text)?.[1] ?? JSON.parse(text).id;
    return { jobId, batchId };
  }

  async bulkListBatches(jobId: string): Promise<BulkBatchRef[]> {
    const { text } = await this.request('GET', `${this.asyncPath}/job/${jobId}/batch`, { raw: true, retries: READ_RETRIES });
    return Array.from((text as string).matchAll(/<id>([^<]+)<\/id>/g)).map(([, batchId]) => ({ jobId, batchId }));
  }

  async bulkPoll(ref: BulkBatchRef): Promise<BulkBatchStatus> {
    const { text } = await this.request('GET', `${this.asyncPath}/job/${ref.jobId}/batch/${ref.batchId}`, {
      raw: true,
      retries: READ_RETRIES,
    });
    const state = /<state>([^<]+)<\/state>/.exec(text)?.[1] ?? '';
    const message = /<stateMessage>([^<]*)<\/stateMessage>/.exec(text)?.[1];
    const states: Record<string, BulkBatchState> = {
      Queued: 'queued',
      InProgress: 'inProgress',
      Completed: 'completed',
      Failed: 'failed',
      NotProcessed: 'notProcessed',
    };
    if (!states[state]) {
      // Waiting on a state that is not understood would never end
      throw new Error(`Salesforce returned an unexpected Bulk API batch state: ${state || 'none'}`);
    }
    const processed = /<numberRecordsProcessed>(\d+)<\/numberRecordsProcessed>/.exec(text)?.[1];
    return {
      state: states[state],
      message,
      processed: processed === undefined ? undefined : Number(processed),
      completedAtServerMs: parseServerDate(/<systemModstamp>([^<]+)<\/systemModstamp>/.exec(text)?.[1]),
    };
  }

  async bulkResults(ref: BulkBatchRef): Promise<CollectionResult[]> {
    const { text } = await this.request('GET', `${this.asyncPath}/job/${ref.jobId}/batch/${ref.batchId}/result`, {
      raw: true,
      retries: READ_RETRIES,
    });
    const rows = parseCsv(text);
    rows.shift();
    return rows.map(([id, success, , error]) => ({
      id: id || null,
      success: success === 'true',
      errors: success === 'true' ? [] : parseBulkErrors(error),
    }));
  }

  async bulkCloseJob(jobId: string): Promise<void> {
    await this.request('POST', `${this.asyncPath}/job/${jobId}`, { body: { state: 'Closed' }, retries: READ_RETRIES });
  }
}
