import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiConnection } from '../connection';
import { Logger } from '../types';

const NOOP_LOG = () => undefined;
const testLogger: Logger = { trace: NOOP_LOG, debug: NOOP_LOG, info: NOOP_LOG, warn: NOOP_LOG, error: NOOP_LOG };

const apiRequest = vi.fn();

function buildConnection() {
  return new ApiConnection({
    accessToken: 'test',
    apiRequestAdapter: (() => apiRequest) as never,
    apiVersion: '62.0',
    instanceUrl: 'https://test.my.salesforce.com',
    organizationId: '00D000000000001AAA',
    userId: '005000000000001AAA',
    callOptions: {},
    enableLogging: false,
    refreshToken: 'test',
    logger: testLogger,
  });
}

const DUPLICATE_RULE_HEADER = { 'Sforce-Duplicate-Rule-Header': 'allowSave=true' };

describe('ApiSObject.recordOperation duplicate rule bypass', () => {
  beforeEach(() => {
    apiRequest.mockReset();
    apiRequest.mockResolvedValue([{ id: '003000000000001AAA', success: true, errors: [] }]);
  });

  it.each([
    { operation: 'create' as const, records: [{ LastName: 'Test' }], externalId: undefined },
    { operation: 'update' as const, records: [{ Id: '003000000000001AAA', LastName: 'Test' }], externalId: undefined },
    { operation: 'upsert' as const, records: [{ External_Id__c: 'abc', LastName: 'Test' }], externalId: 'External_Id__c' },
  ])('sends the duplicate rule header on $operation when the bypass is requested', async ({ operation, records, externalId }) => {
    await buildConnection().sobject.recordOperation({ sobject: 'Contact', operation, records, externalId, bypassDuplicateRules: true });

    expect(apiRequest).toHaveBeenCalledWith(expect.objectContaining({ headers: DUPLICATE_RULE_HEADER }));
  });

  it('does not send the duplicate rule header unless the bypass is requested', async () => {
    await buildConnection().sobject.recordOperation({
      sobject: 'Contact',
      operation: 'update',
      records: [{ Id: '003000000000001AAA', LastName: 'Test' }],
    });

    expect(apiRequest).toHaveBeenCalledTimes(1);
    expect(apiRequest.mock.calls[0][0].headers).toBeUndefined();
  });

  it('does not send the duplicate rule header on a delete, which cannot create a duplicate', async () => {
    await buildConnection().sobject.recordOperation({
      sobject: 'Contact',
      operation: 'delete',
      ids: ['003000000000001AAA'],
      bypassDuplicateRules: true,
    });

    expect(apiRequest.mock.calls[0][0].headers).toBeUndefined();
  });
});

describe('ApiSObject.recordOperation delete atomicity', () => {
  const ids = ['003000000000001AAA', '003000000000002AAA'];

  beforeEach(() => {
    apiRequest.mockReset();
    apiRequest.mockResolvedValue([]);
  });

  function getDeleteRequest() {
    const { method, url } = apiRequest.mock.calls[0][0];
    const parsedUrl = new URL(url, 'https://test.my.salesforce.com');
    return { method, pathname: parsedUrl.pathname, params: parsedUrl.searchParams };
  }

  it.each([
    { allOrNone: true, expected: 'true' },
    { allOrNone: false, expected: 'false' },
  ])('forwards allOrNone=$allOrNone together with the ids', async ({ allOrNone, expected }) => {
    await buildConnection().sobject.recordOperation({ sobject: 'Contact', operation: 'delete', ids, allOrNone });

    const { method, pathname, params } = getDeleteRequest();
    expect(method).toBe('DELETE');
    expect(pathname).toMatch(/\/composite\/sobjects$/);
    expect(params.get('ids')).toBe(ids.join(','));
    expect(params.get('allOrNone')).toBe(expected);
  });

  it('keeps the existing partial-success behaviour when the caller passes allOrNone=false', async () => {
    await buildConnection().sobject.recordOperation({ sobject: 'Contact', operation: 'delete', ids, allOrNone: false });

    expect(getDeleteRequest().params.get('allOrNone')).toBe('false');
  });
});

describe('ApiSObject.recordOperation retrieve errors', () => {
  it('normalizes a failed subrequest with the code and message in the same fields as every other operation', async () => {
    apiRequest.mockReset();
    apiRequest.mockResolvedValue({
      compositeResponse: [
        {
          body: [{ errorCode: 'NOT_FOUND', message: 'The requested resource does not exist' }],
          httpHeaders: {},
          httpStatusCode: 404,
          referenceId: '0',
        },
      ],
    });

    const results = await buildConnection().sobject.recordOperation({
      sobject: 'Contact',
      operation: 'retrieve',
      ids: ['003000000000001AAA'],
    });

    expect(results).toEqual([
      { success: false, errors: [{ fields: [], message: 'The requested resource does not exist', statusCode: 'NOT_FOUND' }] },
    ]);
  });
});

describe('ApiSObject describes', () => {
  const lastModified = 'Thu, 24 Dec 2026 19:11:14 GMT';

  beforeEach(() => {
    apiRequest.mockReset();
    apiRequest.mockResolvedValue({ notModified: true });
  });

  it('sends the date to Salesforce when there is one', async () => {
    const { sobject } = buildConnection();

    await expect(sobject.describeIfModified(false, lastModified)).resolves.toEqual({ notModified: true });
    await sobject.describeSobjectIfModified('ApexClass', true, lastModified);

    const options = { headers: { 'If-Modified-Since': lastModified }, outputType: 'conditionalJson' };
    expect(apiRequest).toHaveBeenNthCalledWith(1, expect.objectContaining({ ...options, url: '/services/data/v62.0/sobjects' }));
    expect(apiRequest).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ ...options, url: '/services/data/v62.0/tooling/sobjects/ApexClass/describe' }),
    );
  });

  it('makes a regular request that still returns Last-Modified when there is no date', async () => {
    await buildConnection().sobject.describeSobjectIfModified('Account');

    expect(apiRequest).toHaveBeenCalledWith(expect.objectContaining({ headers: undefined, outputType: 'conditionalJson' }));
  });

  it('returns only the describe from the unconditional methods', async () => {
    apiRequest.mockResolvedValue({ name: 'Account' });

    await expect(buildConnection().sobject.describeSobject('Account')).resolves.toEqual({ name: 'Account' });
    expect(apiRequest.mock.calls[0][0]).not.toHaveProperty('outputType');
  });
});
