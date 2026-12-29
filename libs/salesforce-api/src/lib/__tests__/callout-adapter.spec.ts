import { describe, expect, it, vi } from 'vitest';
import {
  ApiRequestError,
  exchangeRefreshToken,
  getApiRequestFactoryFn,
  getRejectionCode,
  getUntrustedCertificateErrorMessage,
  handleSalesforceApiError,
  isConsumableStreamBody,
  isTransientRefreshFailure,
  MAX_REDIRECT_HOPS,
  RefreshTokenExchangeError,
  resolveSameOriginRequestUrl,
  sanitizeCallerHeaders,
  TransientRefreshError,
} from '../callout-adapter';
import type { FetchFn } from '../types';

describe('resolveSameOriginRequestUrl', () => {
  const instanceUrl = 'https://test.salesforce.com';

  it('resolves host-relative paths against the instance origin', () => {
    expect(resolveSameOriginRequestUrl('/services/data/v65.0/test', instanceUrl)).toBe(
      'https://test.salesforce.com/services/data/v65.0/test',
    );
  });

  it('allows an absolute URL that is already on the instance origin', () => {
    expect(resolveSameOriginRequestUrl('https://test.salesforce.com/services/x', instanceUrl)).toBe(
      'https://test.salesforce.com/services/x',
    );
  });

  it('rejects authority-override, protocol-relative, and absolute cross-origin URLs', () => {
    for (const maliciousUrl of [
      '//evil.com/x',
      'https://evil.com/x',
      'http://test.salesforce.com/x',
      '\\\\evil.com',
      'ftp://test.salesforce.com/x',
    ]) {
      expect(() => resolveSameOriginRequestUrl(maliciousUrl, instanceUrl)).toThrow(/Salesforce instance origin/);
    }
  });

  it('keeps the org bearer on the instance origin even when a caller smuggles an @ in a relative path', () => {
    // `@evil.com/x` resolves to a same-origin PATH (not an authority), so credentials stay on Salesforce
    expect(resolveSameOriginRequestUrl('@evil.com/x', instanceUrl)).toBe('https://test.salesforce.com/@evil.com/x');
  });
});

describe('sanitizeCallerHeaders', () => {
  it('returns undefined when no headers are provided (caller omitted the field entirely)', () => {
    expect(sanitizeCallerHeaders(undefined)).toBeUndefined();
  });

  it('returns an empty object when given an empty object (preserves caller-intent)', () => {
    expect(sanitizeCallerHeaders({})).toEqual({});
  });

  it('passes through headers not in the deny list unchanged', () => {
    const input = { 'X-Custom': 'value', 'X-Request-Id': 'abc', 'Accept-Language': 'en' };
    expect(sanitizeCallerHeaders(input)).toEqual(input);
  });

  it('strips all denied headers regardless of case', () => {
    const input: Record<string, string> = {
      Authorization: 'Bearer attacker',
      AUTHORIZATION: 'Basic attacker',
      Cookie: 'sessionid=attacker',
      COOKIE: 'sessionid=attacker',
      Host: 'attacker.example.com',
      host: 'attacker.example.com',
      'X-SFDC-Session': 'attacker-session',
      'x-sfdc-session': 'attacker-session',
      'X-Sfdc-Session': 'attacker-session',
    };
    const output = sanitizeCallerHeaders(input);
    expect(Object.keys(output ?? {})).toHaveLength(0);
  });

  it('strips only denied headers while preserving the rest', () => {
    const input = {
      Authorization: 'Bearer attacker',
      'X-Custom': 'keep-me',
      Cookie: 'sessionid=attacker',
      'Content-Type': 'application/json',
    };
    const output = sanitizeCallerHeaders(input);
    expect(output).toEqual({ 'X-Custom': 'keep-me', 'Content-Type': 'application/json' });
  });

  it('does not mutate the caller-supplied headers object', () => {
    const input = { Authorization: 'Bearer attacker', 'X-Custom': 'keep' };
    sanitizeCallerHeaders(input);
    expect(input).toEqual({ Authorization: 'Bearer attacker', 'X-Custom': 'keep' });
  });
});

describe('getApiRequestFactoryFn request options', () => {
  it('never lets an HTTP cache answer the request (browser-direct Canvas/extension describes went stale)', async () => {
    const mockFetch = vi.fn<FetchFn>().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      type: 'basic',
      json: () => Promise.resolve({ sobjects: [] }),
      text: () => Promise.resolve('{"sobjects":[]}'),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      clone() {
        return this;
      },
    });

    const apiRequest = getApiRequestFactoryFn(mockFetch)();
    await apiRequest({
      url: '/services/data/v65.0/sobjects',
      sessionInfo: { accessToken: 'test-token', instanceUrl: 'https://test.salesforce.com' } as any,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][1].cache).toBe('no-store');
  });
});

// Mock XML responses from Salesforce
const MOCK_RESPONSES = {
  SOAP_DESCRIBE_METADATA: `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata"><soapenv:Body><describeMetadataResponse><result><metadataObjects><directoryName>installedPackages</directoryName><inFolder>false</inFolder><metaFile>false</metaFile><suffix>installedPackage</suffix><xmlName>InstalledPackage</xmlName></metadataObjects><metadataObjects><childXmlNames>CustomLabel</childXmlNames><directoryName>labels</directoryName><inFolder>false</inFolder><metaFile>false</metaFile><suffix>labels</suffix><xmlName>CustomLabels</xmlName></metadataObjects><organizationNamespace></organizationNamespace><partialSaveAllowed>true</partialSaveAllowed><testRequired>false</testRequired></result></describeMetadataResponse></soapenv:Body></soapenv:Envelope>`,

  SOAP_EMPTY_LIST_METADATA: `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata"><soapenv:Body><listMetadataResponse/></soapenv:Body></soapenv:Envelope>`,

  SOAP_LIST_METADATA_WITH_RESULTS: `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope
	xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
	xmlns="http://soap.sforce.com/2006/04/metadata">
	<soapenv:Body>
		<listMetadataResponse>
			<result>
				<createdById>0056g000004tCpaAAE</createdById>
				<createdByName>Austin Turner</createdByName>
				<createdDate>2021-10-01T02:46:23.000Z</createdDate>
				<fileName>classes/SBQQ__FieldDescriptorTests.cls</fileName>
				<fullName>SBQQ__FieldDescriptorTests</fullName>
				<id>01p6g00000RGbskAAD</id>
				<lastModifiedById>0056g000004tCpaAAE</lastModifiedById>
				<lastModifiedByName>Austin Turner</lastModifiedByName>
				<lastModifiedDate>2021-10-01T02:46:23.000Z</lastModifiedDate>
				<manageableState>installed</manageableState>
				<namespacePrefix>SBQQ</namespacePrefix>
				<type>ApexClass</type>
			</result>
			<result>
				<createdById>0056g000004tCpaAAE</createdById>
				<createdByName>Austin Turner</createdByName>
				<createdDate>2022-03-02T02:52:39.000Z</createdDate>
				<fileName>classes/ProjectCalloutServiceMockFailure.cls</fileName>
				<fullName>ProjectCalloutServiceMockFailure</fullName>
				<id>01p6g00000SlXzQAAV</id>
				<lastModifiedById>0056g000004tCpaAAE</lastModifiedById>
				<lastModifiedByName>Austin Turner</lastModifiedByName>
				<lastModifiedDate>2022-03-02T02:52:39.000Z</lastModifiedDate>
				<manageableState>unmanaged</manageableState>
				<type>ApexClass</type>
			</result>
		</listMetadataResponse>
	</soapenv:Body>
</soapenv:Envelope>`,

  SOAP_RETRIEVE_RESPONSE: `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata"><soapenv:Body><retrieveResponse><result><done>false</done><id>09SKf000002knYIMAY</id><state>Queued</state></result></retrieveResponse></soapenv:Body></soapenv:Envelope>`,

  SOAP_CHECK_RETRIEVE_STATUS: `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata"><soapenv:Body><checkRetrieveStatusResponse><result><done>true</done><fileProperties><createdById>0056g000004tCpaAAE</createdById><createdByName>Austin Turner</createdByName><createdDate>2021-02-01T03:16:19.000Z</createdDate><fileName>classes/AddPrimaryContactTest.cls</fileName><fullName>AddPrimaryContactTest</fullName><id>01p6g00000RikTBAAZ</id><lastModifiedById>0056g000004tCpaAAE</lastModifiedById><lastModifiedByName>Austin Turner</lastModifiedByName><lastModifiedDate>2022-03-02T02:52:38.000Z</lastModifiedDate><manageableState>unmanaged</manageableState><type>ApexClass</type></fileProperties><id>09SKf000002knYIMAY</id><status>Succeeded</status><success>true</success><zipFile>UEsDBBQACAgIAJl8TFwAAAA=</zipFile></result></checkRetrieveStatusResponse></soapenv:Body></soapenv:Envelope>`,

  SOAP_EXECUTE_ANONYMOUS: `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/08/apex" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Header><DebuggingInfo><debugLog>65.0 APEX_CODE,FINEST
Execute Anonymous: System.debug(&apos;test&apos;);
07:37:50.55 (56900211)|USER_DEBUG|[1]|DEBUG|test
</debugLog></DebuggingInfo></soapenv:Header><soapenv:Body><executeAnonymousResponse><result><column>-1</column><compileProblem xsi:nil="true"/><compiled>true</compiled><exceptionMessage xsi:nil="true"/><exceptionStackTrace xsi:nil="true"/><line>-1</line><success>true</success></result></executeAnonymousResponse></soapenv:Body></soapenv:Envelope>`,

  XML_SOBJECT_DESCRIBE: `<?xml version="1.0" encoding="UTF-8"?>
<Account xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
    <objectDescribe>
        <activateable>false</activateable>
        <associateEntityType xsi:nil="true"/>
        <associateParentEntity xsi:nil="true"/>
        <createable>true</createable>
        <custom>false</custom>
        <customSetting>false</customSetting>
        <keyPrefix>001</keyPrefix>
        <label>Account</label>
        <labelPlural>Accounts</labelPlural>
        <name>Account</name>
        <queryable>true</queryable>
    </objectDescribe>
    <recentItems type="Account" url="/services/data/v65.0/sobjects/Account/001Kf00001FGIvKIAX">
        <Id>001Kf00001FGIvKIAX</Id>
        <Name>dsfds</Name>
    </recentItems>
    <recentItems type="Account" url="/services/data/v65.0/sobjects/Account/001Kf00001FGGCiIAP">
        <Id>001Kf00001FGGCiIAP</Id>
        <Name>test</Name>
    </recentItems>
</Account>`,

  SOAP_ERROR_INVALID_SESSION: `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sf="http://soap.sforce.com/2006/04/metadata" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Body><soapenv:Fault><faultcode>sf:INVALID_SESSION_ID</faultcode><faultstring>INVALID_SESSION_ID: Invalid Session ID found in SessionHeader: Illegal Session</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`,

  SOAP_ERROR_GENERIC: `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><soapenv:Fault><faultcode>soapenv:Client</faultcode><faultstring>Invalid request data</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`,

  BULK_XML_ERROR: `<?xml version="1.0" encoding="UTF-8"?><error xmlns="http://www.force.com/2009/06/asyncapi/dataload"><exceptionCode>InvalidBatch</exceptionCode><exceptionMessage>Records not found for this batch</exceptionMessage></error>`,

  BULK_JOB_INFO_OPEN: `<?xml version="1.0" encoding="UTF-8"?><jobInfo
   xmlns="http://www.force.com/2009/06/asyncapi/dataload">
 <id>750Kf00000R1wzRIAR</id>
 <operation>update</operation>
 <object>Account</object>
 <createdById>0056g000004tCpaAAE</createdById>
 <createdDate>2026-02-12T15:43:48.000Z</createdDate>
 <systemModstamp>2026-02-12T15:43:48.000Z</systemModstamp>
 <state>Open</state>
 <concurrencyMode>Parallel</concurrencyMode>
 <contentType>CSV</contentType>
 <numberBatchesQueued>0</numberBatchesQueued>
 <numberBatchesInProgress>0</numberBatchesInProgress>
 <numberBatchesCompleted>0</numberBatchesCompleted>
 <numberBatchesFailed>0</numberBatchesFailed>
 <numberBatchesTotal>0</numberBatchesTotal>
 <numberRecordsProcessed>0</numberRecordsProcessed>
 <numberRetries>0</numberRetries>
 <apiVersion>65.0</apiVersion>
 <numberRecordsFailed>0</numberRecordsFailed>
 <totalProcessingTime>0</totalProcessingTime>
 <apiActiveProcessingTime>0</apiActiveProcessingTime>
 <apexProcessingTime>0</apexProcessingTime>
</jobInfo>`,

  BULK_BATCH_INFO: `<?xml version="1.0" encoding="UTF-8"?><batchInfo
   xmlns="http://www.force.com/2009/06/asyncapi/dataload">
 <id>751Kf000018uaV7IAI</id>
 <jobId>750Kf00000R1wzRIAR</jobId>
 <state>Queued</state>
 <createdDate>2026-02-12T15:44:04.000Z</createdDate>
 <systemModstamp>2026-02-12T15:44:04.000Z</systemModstamp>
 <numberRecordsProcessed>0</numberRecordsProcessed>
 <numberRecordsFailed>0</numberRecordsFailed>
 <totalProcessingTime>0</totalProcessingTime>
 <apiActiveProcessingTime>0</apiActiveProcessingTime>
 <apexProcessingTime>0</apexProcessingTime>
</batchInfo>`,

  BULK_JOB_INFO_CLOSED: `<?xml version="1.0" encoding="UTF-8"?><jobInfo
   xmlns="http://www.force.com/2009/06/asyncapi/dataload">
 <id>750Kf00000R1wzRIAR</id>
 <operation>update</operation>
 <object>Account</object>
 <createdById>0056g000004tCpaAAE</createdById>
 <createdDate>2026-02-12T15:43:48.000Z</createdDate>
 <systemModstamp>2026-02-12T15:44:11.000Z</systemModstamp>
 <state>Closed</state>
 <concurrencyMode>Parallel</concurrencyMode>
 <contentType>CSV</contentType>
 <numberBatchesQueued>0</numberBatchesQueued>
 <numberBatchesInProgress>0</numberBatchesInProgress>
 <numberBatchesCompleted>1</numberBatchesCompleted>
 <numberBatchesFailed>0</numberBatchesFailed>
 <numberBatchesTotal>1</numberBatchesTotal>
 <numberRecordsProcessed>251</numberRecordsProcessed>
 <numberRetries>0</numberRetries>
 <apiVersion>65.0</apiVersion>
 <numberRecordsFailed>251</numberRecordsFailed>
 <totalProcessingTime>741</totalProcessingTime>
 <apiActiveProcessingTime>497</apiActiveProcessingTime>
 <apexProcessingTime>0</apexProcessingTime>
</jobInfo>`,

  BULK_BATCH_INFO_LIST: `<?xml version="1.0" encoding="UTF-8"?><batchInfoList
   xmlns="http://www.force.com/2009/06/asyncapi/dataload">
 <batchInfo>
  <id>751Kf000018uaV7IAI</id>
  <jobId>750Kf00000R1wzRIAR</jobId>
  <state>Completed</state>
  <createdDate>2026-02-12T15:44:04.000Z</createdDate>
  <systemModstamp>2026-02-12T15:44:06.000Z</systemModstamp>
  <numberRecordsProcessed>251</numberRecordsProcessed>
  <numberRecordsFailed>251</numberRecordsFailed>
  <totalProcessingTime>741</totalProcessingTime>
  <apiActiveProcessingTime>497</apiActiveProcessingTime>
  <apexProcessingTime>0</apexProcessingTime>
 </batchInfo>
</batchInfoList>`,
};

describe('callout-adapter XML parsing', () => {
  const mockSessionInfo = {
    accessToken: 'test-token',
    instanceUrl: 'https://test.salesforce.com',
    apiVersion: '65.0',
    userId: 'test-user-id',
    organizationId: 'test-org-id',
  };

  // Helper to find a key that contains a specific string (handles namespace variations)
  const findKey = (obj: any, search: string): string | undefined => {
    return Object.keys(obj).find((k) => k.includes(search));
  };

  // Helper to navigate SOAP envelope structure (handles different namespace prefixes)
  const getSoapBody = (result: any): any => {
    const envelopeKey = findKey(result, 'Envelope');
    if (!envelopeKey) throw new Error('No Envelope found in result');
    const envelope = result[envelopeKey];
    const bodyKey = findKey(envelope, 'Body');
    if (!bodyKey) throw new Error('No Body found in envelope');
    return envelope[bodyKey];
  };

  // Helper to get SOAP header
  const getSoapHeader = (result: any): any => {
    const envelopeKey = findKey(result, 'Envelope');
    if (!envelopeKey) throw new Error('No Envelope found in result');
    const envelope = result[envelopeKey];
    const headerKey = findKey(envelope, 'Header');
    if (!headerKey) throw new Error('No Header found in envelope');
    return envelope[headerKey];
  };

  // Helper to create a mock fetch function
  const createMockFetch = (responses: Record<string, { status: number; body: string; headers?: Record<string, string> }>): FetchFn => {
    return vi.fn((url: string | URL, options?: RequestInit) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      const matchedKey = Object.keys(responses).find((key) => urlStr.includes(key));

      if (!matchedKey) {
        throw new Error(`No mock response for URL: ${urlStr}`);
      }

      const mockResponse = responses[matchedKey];
      const headers = new Headers({
        'content-type': 'text/xml; charset=UTF-8',
        ...mockResponse.headers,
      });

      return Promise.resolve({
        ok: mockResponse.status >= 200 && mockResponse.status < 300,
        status: mockResponse.status,
        statusText: mockResponse.status === 200 ? 'OK' : 'Error',
        headers,
        type: 'basic' as ResponseType,
        url: urlStr,
        text: () => Promise.resolve(mockResponse.body),
        json: () => Promise.reject(new Error('Not JSON')),
        clone() {
          return this;
        },
      } as any);
    }) as FetchFn;
  };

  describe('SOAP XML parsing (outputType: soap)', () => {
    it('should parse describeMetadata SOAP response', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 200, body: MOCK_RESPONSES.SOAP_DESCRIBE_METADATA },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/m/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      expect(result).toBeDefined();
      const body = getSoapBody(result);
      expect(body).toHaveProperty('describeMetadataResponse');
      expect(body.describeMetadataResponse).toHaveProperty('result');
      expect(body.describeMetadataResponse.result).toHaveProperty('metadataObjects');
    });

    it('should parse empty listMetadata SOAP response', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 200, body: MOCK_RESPONSES.SOAP_EMPTY_LIST_METADATA },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/m/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      expect(result).toBeDefined();
      const body = getSoapBody(result);
      expect(body).toHaveProperty('listMetadataResponse');
    });

    it('should parse listMetadata SOAP response with multiple results', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 200, body: MOCK_RESPONSES.SOAP_LIST_METADATA_WITH_RESULTS },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/m/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      expect(result).toBeDefined();
      const body = getSoapBody(result);
      const response = body.listMetadataResponse;
      expect(response).toHaveProperty('result');

      // Should have multiple results - parser may return array or single object
      const results = Array.isArray(response.result) ? response.result : [response.result];
      expect(results.length).toBeGreaterThan(0);
      expect(results[0]).toHaveProperty('fullName');
      expect(results[0]).toHaveProperty('fileName');
      expect(results[0]).toHaveProperty('type');
    });

    it('should parse retrieve SOAP response', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 200, body: MOCK_RESPONSES.SOAP_RETRIEVE_RESPONSE },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/m/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      expect(result).toBeDefined();
      const body = getSoapBody(result);
      const response = body.retrieveResponse;
      expect(response).toHaveProperty('result');
      expect(response.result.done).toBe(false);
      expect(response.result.id).toBe('09SKf000002knYIMAY');
      expect(response.result.state).toBe('Queued');
    });

    it('should parse checkRetrieveStatus SOAP response with zipFile', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 200, body: MOCK_RESPONSES.SOAP_CHECK_RETRIEVE_STATUS },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/m/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      expect(result).toBeDefined();
      const body = getSoapBody(result);
      const response = body.checkRetrieveStatusResponse;
      expect(response).toHaveProperty('result');
      expect(response.result.done).toBe(true);
      expect(response.result.success).toBe(true);
      expect(response.result.status).toBe('Succeeded');
      expect(response.result.id).toBe('09SKf000002knYIMAY');
      expect(response.result.zipFile).toBe('UEsDBBQACAgIAJl8TFwAAAA=');
      expect(response.result.fileProperties).toBeDefined();
      expect(response.result.fileProperties.fullName).toBe('AddPrimaryContactTest');
      expect(response.result.fileProperties.type).toBe('ApexClass');
    });

    it('should parse executeAnonymous SOAP response with header', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/s/': { status: 200, body: MOCK_RESPONSES.SOAP_EXECUTE_ANONYMOUS },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/s/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      expect(result).toBeDefined();
      const header = getSoapHeader(result);
      expect(header).toHaveProperty('DebuggingInfo');
      expect(header.DebuggingInfo).toHaveProperty('debugLog');

      const body = getSoapBody(result);
      const response = body.executeAnonymousResponse;
      expect(response).toHaveProperty('result');
      expect(response.result).toHaveProperty('compiled');
      expect(response.result).toHaveProperty('success');
    });
  });

  describe('XML parsing (outputType: xml)', () => {
    it('should parse sObject describe XML response', async () => {
      const mockFetch = createMockFetch({
        '/services/data/': { status: 200, body: MOCK_RESPONSES.XML_SOBJECT_DESCRIBE },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/data/v65.0/sobjects/Account/describe',
        method: 'GET',
        sessionInfo: mockSessionInfo,
        outputType: 'xml',
      });

      expect(result).toBeDefined();
      const account = result as any;
      expect(account).toHaveProperty('Account');
      expect(account.Account).toHaveProperty('objectDescribe');
      expect(account.Account.objectDescribe).toHaveProperty('label');
      expect(account.Account.objectDescribe.label).toBe('Account');
      expect(account.Account).toHaveProperty('recentItems');

      // Check recent items
      const recentItems = Array.isArray(account.Account.recentItems) ? account.Account.recentItems : [account.Account.recentItems];
      expect(recentItems.length).toBeGreaterThan(0);
      expect(recentItems[0]).toHaveProperty('Id');
      expect(recentItems[0]).toHaveProperty('Name');
    });

    it('should parse Bulk API jobInfo (open state)', async () => {
      const mockFetch = createMockFetch({
        '/services/async/': { status: 200, body: MOCK_RESPONSES.BULK_JOB_INFO_OPEN },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/async/65.0/job',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'xml',
      });

      expect(result).toBeDefined();
      const data = result as any;
      expect(data).toHaveProperty('jobInfo');
      expect(data.jobInfo).toHaveProperty('id');
      expect(data.jobInfo).toHaveProperty('operation');
      expect(data.jobInfo).toHaveProperty('object');
      expect(data.jobInfo).toHaveProperty('state');
      expect(data.jobInfo.state).toBe('Open');
      expect(data.jobInfo).toHaveProperty('numberBatchesTotal');
      expect(data.jobInfo).toHaveProperty('numberRecordsProcessed');
    });

    it('should parse Bulk API jobInfo (closed state)', async () => {
      const mockFetch = createMockFetch({
        '/services/async/': { status: 200, body: MOCK_RESPONSES.BULK_JOB_INFO_CLOSED },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/async/65.0/job/750Kf00000R1wzRIAR',
        method: 'GET',
        sessionInfo: mockSessionInfo,
        outputType: 'xml',
      });

      expect(result).toBeDefined();
      const data = result as any;
      expect(data).toHaveProperty('jobInfo');
      expect(data.jobInfo.state).toBe('Closed');
      expect(data.jobInfo.operation).toBe('update');
      expect(data.jobInfo.object).toBe('Account');
      expect(data.jobInfo.numberBatchesCompleted).toBe(1);
      expect(data.jobInfo.numberBatchesFailed).toBe(0);
      expect(data.jobInfo.numberBatchesTotal).toBe(1);
      expect(data.jobInfo.numberRecordsProcessed).toBe(251);
      expect(data.jobInfo.numberRecordsFailed).toBe(251);
      expect(data.jobInfo.totalProcessingTime).toBe(741);
    });

    it('should parse Bulk API batchInfo', async () => {
      const mockFetch = createMockFetch({
        '/services/async/': { status: 200, body: MOCK_RESPONSES.BULK_BATCH_INFO },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/async/65.0/job/750Kf00000R1wzRIAR/batch',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'xml',
      });

      expect(result).toBeDefined();
      const data = result as any;
      expect(data).toHaveProperty('batchInfo');
      expect(data.batchInfo).toHaveProperty('id');
      expect(data.batchInfo).toHaveProperty('jobId');
      expect(data.batchInfo).toHaveProperty('state');
      expect(data.batchInfo.state).toBe('Queued');
      expect(data.batchInfo).toHaveProperty('numberRecordsProcessed');
      expect(data.batchInfo).toHaveProperty('numberRecordsFailed');
    });

    it('should parse Bulk API batchInfoList', async () => {
      const mockFetch = createMockFetch({
        '/services/async/': { status: 200, body: MOCK_RESPONSES.BULK_BATCH_INFO_LIST },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/async/65.0/job/750Kf00000R1wzRIAR/batch',
        method: 'GET',
        sessionInfo: mockSessionInfo,
        outputType: 'xml',
      });

      expect(result).toBeDefined();
      const data = result as any;
      expect(data).toHaveProperty('batchInfoList');
      expect(data.batchInfoList).toHaveProperty('batchInfo');

      // batchInfo may be array or single object depending on parser
      const batchInfos = Array.isArray(data.batchInfoList.batchInfo) ? data.batchInfoList.batchInfo : [data.batchInfoList.batchInfo];

      expect(batchInfos.length).toBeGreaterThan(0);
      expect(batchInfos[0]).toHaveProperty('id');
      expect(batchInfos[0]).toHaveProperty('jobId');
      expect(batchInfos[0]).toHaveProperty('state');
      expect(batchInfos[0].state).toBe('Completed');
    });
  });

  describe('SOAP error parsing', () => {
    it('should extract error message from SOAP fault response', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 500, body: MOCK_RESPONSES.SOAP_ERROR_GENERIC },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      await expect(async () => {
        await apiRequest({
          url: '/services/Soap/m/65.0',
          method: 'POST',
          sessionInfo: mockSessionInfo,
          outputType: 'soap',
        });
      }).rejects.toThrow(ApiRequestError);

      try {
        await apiRequest({
          url: '/services/Soap/m/65.0',
          method: 'POST',
          sessionInfo: mockSessionInfo,
          outputType: 'soap',
        });
      } catch (error) {
        expect(error).toBeInstanceOf(ApiRequestError);
        expect((error as ApiRequestError).message).toBe('Invalid request data');
      }
    });

    it('should extract error message from INVALID_SESSION_ID SOAP fault', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 500, body: MOCK_RESPONSES.SOAP_ERROR_INVALID_SESSION },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      try {
        await apiRequest({
          url: '/services/Soap/m/65.0',
          method: 'POST',
          sessionInfo: mockSessionInfo,
          outputType: 'soap',
        });
        // Should not reach here
        expect(true).toBe(false);
      } catch (error) {
        expect(error).toBeInstanceOf(ApiRequestError);
        expect((error as ApiRequestError).message).toContain('INVALID_SESSION_ID');
        expect((error as ApiRequestError).errorCode).toBe('INVALID_SESSION_ID');
      }
    });
  });

  describe('Bulk XML error parsing', () => {
    it('should extract error message from Bulk API XML error', async () => {
      const mockFetch = createMockFetch({
        '/services/async/': { status: 400, body: MOCK_RESPONSES.BULK_XML_ERROR },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      try {
        await apiRequest({
          url: '/services/async/65.0/job/123/batch/456',
          method: 'GET',
          sessionInfo: mockSessionInfo,
          outputType: 'xml',
        });
        // Should not reach here
        expect(true).toBe(false);
      } catch (error) {
        expect(error).toBeInstanceOf(ApiRequestError);
        expect((error as ApiRequestError).message).toBe('Records not found for this batch');
        expect((error as ApiRequestError).errorCode).toBe('InvalidBatch');
      }
    });
  });

  describe('XML entity expansion protection', () => {
    it('should not expand XML entities when processEntities is disabled', async () => {
      const xmlWithEntity = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE foo [
  <!ENTITY xxe "ENTITY_EXPANDED">
]>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <testResponse>
      <result>&xxe;</result>
    </testResponse>
  </soapenv:Body>
</soapenv:Envelope>`;

      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 200, body: xmlWithEntity },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/m/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      const body = getSoapBody(result);
      // The entity should NOT be expanded to "ENTITY_EXPANDED"
      expect(body.testResponse.result).not.toBe('ENTITY_EXPANDED');
    });

    it('should safely handle standard XML entities without expansion', async () => {
      const xmlWithStandardEntities = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <testResponse>
      <result>value with &amp; and &lt;tag&gt;</result>
    </testResponse>
  </soapenv:Body>
</soapenv:Envelope>`;

      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 200, body: xmlWithStandardEntities },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/m/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      const body = getSoapBody(result);
      // Standard entities should still be handled (not cause errors)
      expect(body.testResponse.result).toBeDefined();
    });
  });

  describe('Edge cases and special characters', () => {
    it('should handle XML with attributes on elements', async () => {
      const mockFetch = createMockFetch({
        '/services/data/': { status: 200, body: MOCK_RESPONSES.XML_SOBJECT_DESCRIBE },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/data/v65.0/sobjects/Account/describe',
        method: 'GET',
        sessionInfo: mockSessionInfo,
        outputType: 'xml',
      });

      const account = result as any;
      const recentItems = Array.isArray(account.Account.recentItems) ? account.Account.recentItems : [account.Account.recentItems];

      // Check that attributes are preserved (different parsers may use @attr or just attr)
      const firstItem = recentItems[0];
      const hasTypeAttr = firstItem['@_type'] || firstItem.type;
      expect(hasTypeAttr).toBeTruthy();
      // If attributes are preserved with @, check they match expected values
      if (firstItem['@_type']) {
        expect(firstItem['@_type']).toBe('Account');
      }
    });

    it('should handle empty elements', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 200, body: MOCK_RESPONSES.SOAP_EMPTY_LIST_METADATA },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/m/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      expect(result).toBeDefined();
      const body = getSoapBody(result);
      expect(body.listMetadataResponse).toBeDefined();
    });

    it('should handle xsi:nil attributes', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/s/': { status: 200, body: MOCK_RESPONSES.SOAP_EXECUTE_ANONYMOUS },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/s/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      const body = getSoapBody(result);
      const resultData = body.executeAnonymousResponse.result;

      // Elements with xsi:nil="true" produce objects with @_nil attribute
      expect(resultData.compileProblem).toEqual({ '@_nil': 'true' });
      expect(resultData.exceptionMessage).toEqual({ '@_nil': 'true' });
      expect(resultData.exceptionStackTrace).toEqual({ '@_nil': 'true' });
      // Boolean and numeric values are coerced
      expect(resultData.compiled).toBe(true);
      expect(resultData.success).toBe(true);
      expect(resultData.column).toBe(-1);
      expect(resultData.line).toBe(-1);
    });
  });

  describe('Namespace handling', () => {
    it('should preserve or normalize namespace prefixes in SOAP responses', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 200, body: MOCK_RESPONSES.SOAP_DESCRIBE_METADATA },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/m/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      expect(result).toBeDefined();
      // Check that some form of Envelope exists (namespace prefix may vary)
      const envelopeKey = findKey(result as any, 'Envelope');
      expect(envelopeKey).toBeDefined();
    });

    it('should handle default namespace in XML responses', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 200, body: MOCK_RESPONSES.SOAP_LIST_METADATA_WITH_RESULTS },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();
      const result = await apiRequest({
        url: '/services/Soap/m/65.0',
        method: 'POST',
        sessionInfo: mockSessionInfo,
        outputType: 'soap',
      });

      const body = getSoapBody(result);
      const response = body.listMetadataResponse;

      // Elements without namespace prefix should still be accessible
      expect(response.result).toBeDefined();
      const results = Array.isArray(response.result) ? response.result : [response.result];
      expect(results[0]).toHaveProperty('createdById');
      expect(results[0]).toHaveProperty('fullName');
    });
  });

  describe('HTML error page handling', () => {
    // Verbatim bodies observed in production; the maintenance page is newline-prefixed rather than
    // starting at the first character, which is exactly what makes a naive `startsWith('<')` miss it.
    const MAINTENANCE_PAGE = `<html>\n<body>\n<center>\n\t<table bgcolor="white" cellpadding="0" cellspacing="0" width="758">\n\t\t<tbody>\n\t\t<tr>\n\t\t\t<td><span style="font-family: Verdana;">We are down for maintenance.</span><br><br>Sorry for the inconvenience. We'll be back shortly.</td><br>\n\t\t</tr>\n\t\t</tbody>\n\t</table>\n</center>\n</body>\n</html>`;
    const UPSTREAM_ERROR_PAGE = `<!doctypehtml><html lang=en-US><meta charset=UTF-8><title>Upstream Error Page</title><style>/*! normalize.css */</style>`;
    const INTERNAL_ERROR_PAGE = `\n      <html>\n<head><title>An internal server error has occurred</title></head>\n<body>\n  <div style="display:none">x</div>\n</body>\n</html>`;

    it.each([
      ['maintenance page (503)', MAINTENANCE_PAGE, 503],
      ['upstream error page (503)', UPSTREAM_ERROR_PAGE, 503],
      ['internal server error page (500)', INTERNAL_ERROR_PAGE, 500],
    ])('replaces the %s with a readable message instead of the raw markup', async (_label, body, status) => {
      const mockFetch = createMockFetch({
        '/services/data/': { status, body, headers: { 'content-type': 'text/html' } },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      try {
        await apiRequest({
          url: '/services/data/v65.0/query',
          method: 'GET',
          sessionInfo: mockSessionInfo,
          outputType: 'json',
        });
        expect(true).toBe(false);
      } catch (error) {
        const { message } = error as ApiRequestError;
        expect(message).toBe(
          `Salesforce returned an error page instead of a response (HTTP ${status}). The org may be temporarily unavailable or undergoing maintenance - please try again shortly.`,
        );
        expect(message).not.toContain('<');
      }
    });

    it('still surfaces the Salesforce message for a structured JSON error', async () => {
      const mockFetch = createMockFetch({
        '/services/data/': {
          status: 500,
          body: JSON.stringify([{ message: 'INVALID_TYPE_FOR_OPERATION: App Attestation entity query not allowed', errorCode: 'X' }]),
          headers: { 'content-type': 'application/json' },
        },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      try {
        await apiRequest({
          url: '/services/data/v65.0/query',
          method: 'GET',
          sessionInfo: mockSessionInfo,
          outputType: 'json',
        });
        expect(true).toBe(false);
      } catch (error) {
        expect((error as ApiRequestError).message).toBe('INVALID_TYPE_FOR_OPERATION: App Attestation entity query not allowed');
      }
    });

    it('still surfaces the faultstring for a SOAP fault, whose body also opens with a tag', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/': { status: 500, body: MOCK_RESPONSES.SOAP_ERROR_GENERIC },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      try {
        await apiRequest({
          url: '/services/Soap/m/65.0',
          method: 'POST',
          sessionInfo: mockSessionInfo,
          outputType: 'soap',
        });
        expect(true).toBe(false);
      } catch (error) {
        expect((error as ApiRequestError).message).toBe('Invalid request data');
      }
    });

    it('reports an HTML page served with a 2xx status as a 502 instead of a JSON parse error', async () => {
      const mockFetch = createMockFetch({
        '/services/oauth2/userinfo': { status: 200, body: `\n\n\n<!DOCTYPE html><html><body>Sign in</body></html>` },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      const request = apiRequest({ url: '/services/oauth2/userinfo', method: 'GET', sessionInfo: mockSessionInfo });
      await expect(request).rejects.toBeInstanceOf(ApiRequestError);
      await expect(request).rejects.toMatchObject({
        status: 502,
        message:
          'Salesforce returned an error page instead of a response. The org may be temporarily unavailable or undergoing maintenance - please try again shortly.',
      });
    });

    it.each([
      ['json', '[{"id":"001'],
      ['conditionalJson', '{"fields":['],
    ] as const)('reports a 2xx %s response that was cut off as a gateway failure', async (outputType, body) => {
      const apiRequest = getApiRequestFactoryFn(createMockFetch({ '/composite': { status: 200, body } }))();
      const request = apiRequest({ url: '/composite', method: 'POST', sessionInfo: mockSessionInfo, outputType });
      await expect(request).rejects.toBeInstanceOf(ApiRequestError);
      await expect(request).rejects.toMatchObject({ status: 502, message: expect.stringContaining('may have been completed') });
    });

    it.each([
      ['json', 200],
      ['text', 200],
      ['xml', 200],
      ['json', 400],
    ] as const)(
      'reports a connection that is lost while a %s body with status %i is read as a gateway failure',
      async (outputType, status) => {
        const mockFetch = (async () => {
          const body = new ReadableStream({ pull: (controller) => controller.error(new TypeError('terminated')) });
          return new Response(body, { status });
        }) as unknown as FetchFn;
        const request = getApiRequestFactoryFn(mockFetch)()({
          url: '/composite',
          method: 'POST',
          sessionInfo: mockSessionInfo,
          outputType,
        });
        await expect(request).rejects.toMatchObject({ status: 502, message: expect.stringContaining('may have been completed') });
      },
    );

    it('leaves a canceled request as it is', async () => {
      const mockFetch = (async () => {
        const body = new ReadableStream({ pull: (controller) => controller.error(new DOMException('aborted', 'AbortError')) });
        return new Response(body, { status: 200 });
      }) as unknown as FetchFn;
      const request = getApiRequestFactoryFn(mockFetch)()({ url: '/composite', method: 'GET', sessionInfo: mockSessionInfo });
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('gives the code of a rejection, and none after a failure of Salesforce', () => {
      const createError = (status: number) => new ApiRequestError('message', new Response(null, { status }), 'SOME_CODE');
      expect(getRejectionCode(createError(400))).toEqual({ code: 'SOME_CODE' });
      expect(getRejectionCode(createError(503))).toBeUndefined();
      expect(getRejectionCode(new Error('message'))).toBeUndefined();
    });

    it('still parses a 2xx JSON response', async () => {
      const mockFetch = createMockFetch({
        '/services/oauth2/userinfo': { status: 200, body: JSON.stringify({ user_id: '005' }) },
      });

      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      await expect(apiRequest({ url: '/services/oauth2/userinfo', method: 'GET', sessionInfo: mockSessionInfo })).resolves.toEqual({
        user_id: '005',
      });
    });
  });

  describe('network failures', () => {
    it('reports a domain that does not resolve as a non-retryable 404 naming the org domain', async () => {
      const mockFetch = vi.fn(() =>
        Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) })),
      ) as unknown as FetchFn;

      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      const request = apiRequest({ url: '/services/oauth2/userinfo', method: 'GET', sessionInfo: mockSessionInfo });
      await expect(request).rejects.toBeInstanceOf(ApiRequestError);
      await expect(request).rejects.toMatchObject({
        status: 404,
        message: expect.stringContaining('The Salesforce domain test.salesforce.com could not be found'),
      });
    });

    it('reports any other connection failure as a 502 naming the cause, and logs it', async () => {
      const mockFetch = vi.fn(() =>
        Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })),
      ) as unknown as FetchFn;
      const logger = { trace: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };

      const apiRequest = getApiRequestFactoryFn(mockFetch)({ logger });

      const request = apiRequest({ url: '/services/data/v67.0/jobs/ingest/750', method: 'GET', sessionInfo: mockSessionInfo });
      await expect(request).rejects.toBeInstanceOf(ApiRequestError);
      await expect(request).rejects.toMatchObject({
        status: 502,
        message: 'The connection to Salesforce failed (UND_ERR_SOCKET). This is usually temporary - please try again.',
      });
      expect(logger.warn).toHaveBeenCalledWith(
        {
          code: 'UND_ERR_SOCKET',
          cause: 'other side closed',
          method: 'GET',
          hostname: 'test.salesforce.com',
          pathname: '/services/data/v67.0/jobs/ingest/750',
        },
        '[SALESFORCE][CONNECTION FAILED]',
      );
    });

    it('reports an untrusted certificate chain as a 502 that names the cause instead of suggesting a retry', async () => {
      const mockFetch = vi.fn(() =>
        Promise.reject(
          new TypeError('fetch failed', {
            cause: Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }),
          }),
        ),
      ) as unknown as FetchFn;

      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      const request = apiRequest({ url: '/services/oauth2/userinfo', method: 'GET', sessionInfo: mockSessionInfo });
      await expect(request).rejects.toMatchObject({
        status: 502,
        message: 'The security certificate for test.salesforce.com is not trusted (SELF_SIGNED_CERT_IN_CHAIN).',
      });
    });

    it('rethrows failures that did not come from the connection unchanged', async () => {
      const abortError = new DOMException('This operation was aborted', 'AbortError');
      const mockFetch = vi.fn(() => Promise.reject(abortError)) as unknown as FetchFn;

      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      await expect(apiRequest({ url: '/services/oauth2/userinfo', method: 'GET', sessionInfo: mockSessionInfo })).rejects.toBe(abortError);
    });
  });

  describe('SSRF origin pinning', () => {
    it('throws and never calls fetch when the url would escape the instance origin', async () => {
      const mockFetch = vi.fn() as unknown as FetchFn;
      const apiRequest = getApiRequestFactoryFn(mockFetch)();

      await expect(
        apiRequest({
          url: 'https://evil.com/x',
          method: 'GET',
          sessionInfo: mockSessionInfo,
          outputType: 'json',
        }),
      ).rejects.toThrow(/Salesforce instance origin/);

      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('request logging', () => {
    it('does not log request or response details when logging is disabled', async () => {
      const mockFetch = createMockFetch({
        '/services/data/': { status: 200, body: 'ok' },
      });
      const mockLogger = {
        trace: vi.fn(),
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };

      const apiRequest = getApiRequestFactoryFn(mockFetch)({ logger: mockLogger, enableLogging: false });
      const result = await apiRequest({
        url: '/services/data/v65.0/test',
        method: 'GET',
        sessionInfo: mockSessionInfo,
        outputType: 'text',
      });

      await Promise.resolve();

      expect(result).toBe('ok');
      expect(mockLogger.trace).not.toHaveBeenCalled();
      expect(mockLogger.debug).not.toHaveBeenCalled();
    });

    it('logs request, response, and optional response body details at trace', async () => {
      const mockFetch = createMockFetch({
        '/services/data/': { status: 200, body: 'ok' },
      });
      const mockLogger = {
        trace: vi.fn(),
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };

      const apiRequest = getApiRequestFactoryFn(mockFetch)({ logger: mockLogger, enableLogging: true });
      const result = await apiRequest({
        url: '/services/data/v65.0/test',
        method: 'GET',
        sessionInfo: mockSessionInfo,
        outputType: 'text',
      });

      await Promise.resolve();

      expect(result).toBe('ok');
      expect(mockLogger.trace).toHaveBeenCalledWith('[API REQUEST]: GET https://test.salesforce.com/services/data/v65.0/test');
      expect(mockLogger.trace).toHaveBeenCalledWith('[API RESPONSE]: 200');
      expect(mockLogger.trace).toHaveBeenCalledWith({ responseBody: 'ok' });
      expect(mockLogger.debug).not.toHaveBeenCalled();
    });
  });
});

describe('callout-adapter redirect handling', () => {
  const instanceUrl = 'https://test.salesforce.com';
  const mockSessionInfo = {
    accessToken: 'test-token',
    instanceUrl,
    apiVersion: '65.0',
    userId: 'test-user-id',
    organizationId: 'test-org-id',
  };

  interface MockResponseSpec {
    status: number;
    body?: string;
    headers?: Record<string, string>;
    type?: ResponseType;
  }

  const makeResponse = ({ status, body = '', headers = {}, type = 'basic' }: MockResponseSpec) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      statusText: '',
      headers: new Headers(headers),
      type,
      text: () => Promise.resolve(body),
      json: () => Promise.resolve(JSON.parse(body)),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      clone() {
        return this;
      },
    }) as any;

  /** Mock fetch that answers each call in order, so a redirect chain can be scripted hop by hop. */
  const createSequencedFetch = (responses: MockResponseSpec[]) => {
    const queue = [...responses];
    return vi.fn<FetchFn>(() => {
      const next = queue.shift();
      if (!next) {
        throw new Error('fetch called more times than scripted');
      }
      return Promise.resolve(makeResponse(next));
    });
  };

  it('always asks the runtime not to follow redirects on its own', async () => {
    const mockFetch = createSequencedFetch([{ status: 200, body: '{}' }]);
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    await apiRequest({ url: '/services/data/v65.0/sobjects', sessionInfo: mockSessionInfo });

    expect(mockFetch.mock.calls[0][1].redirect).toBe('manual');
  });

  it('sends the access token only in the Authorization header', async () => {
    const mockFetch = createSequencedFetch([{ status: 200, body: '{}' }]);
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    await apiRequest({ url: '/services/async/65.0/job', method: 'POST', sessionInfo: mockSessionInfo });

    const headersWithToken = Object.entries(mockFetch.mock.calls[0][1].headers as Record<string, string>).filter(([, value]) =>
      value.includes('test-token'),
    );
    expect(headersWithToken).toEqual([['Authorization', 'Bearer test-token']]);
  });

  it('follows a same-origin redirect and returns the final response with the credentials still attached', async () => {
    const mockFetch = createSequencedFetch([
      { status: 302, headers: { Location: '/services/data/v65.0/sobjects/Account/describe' } },
      { status: 200, body: JSON.stringify({ name: 'Account' }) },
    ]);
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    const result = await apiRequest({
      url: '/services/data/v65.0/sobjects/Account/describe-old',
      method: 'GET',
      sessionInfo: mockSessionInfo,
      outputType: 'json',
    });

    expect(result).toEqual({ name: 'Account' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const [redirectedUrl, redirectedOptions] = mockFetch.mock.calls[1];
    expect(redirectedUrl).toBe('https://test.salesforce.com/services/data/v65.0/sobjects/Account/describe');
    expect(redirectedOptions.redirect).toBe('manual');
    expect(redirectedOptions.headers).toMatchObject({ Authorization: 'Bearer test-token' });
  });

  it('resolves a relative Location against the URL that was redirected, not the instance root', async () => {
    const mockFetch = createSequencedFetch([
      { status: 301, headers: { Location: 'describe' } },
      { status: 200, body: '{}' },
    ]);
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    await apiRequest({ url: '/services/data/v65.0/sobjects/Account/old', method: 'GET', sessionInfo: mockSessionInfo });

    expect(mockFetch.mock.calls[1][0]).toBe('https://test.salesforce.com/services/data/v65.0/sobjects/Account/describe');
  });

  it.each([
    ['a 303', 303],
    ['a 302 of a POST', 302],
    ['a 301 of a POST', 301],
  ])('turns %s into a body-less GET without the body headers, as the Fetch standard does', async (_label, status) => {
    const mockFetch = createSequencedFetch([
      { status, headers: { Location: '/services/data/v65.0/next' } },
      { status: 200, body: '{}' },
    ]);
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    await apiRequest({
      url: '/services/data/v65.0/composite',
      method: 'POST',
      body: { records: [] },
      headers: { 'Content-Length': '14', 'X-Custom': 'kept' },
      sessionInfo: mockSessionInfo,
    });

    const [, redirectedOptions] = mockFetch.mock.calls[1];
    expect(redirectedOptions.method).toBe('GET');
    expect(redirectedOptions.body).toBeUndefined();
    expect(redirectedOptions.headers).not.toHaveProperty('Content-Type');
    expect(redirectedOptions.headers).not.toHaveProperty('Content-Length');
    expect(redirectedOptions.headers).toMatchObject({ 'X-Custom': 'kept', Authorization: 'Bearer test-token' });
  });

  it.each([
    ['a 307', 307],
    ['a 308', 308],
  ])('re-sends the same method and body for %s', async (_label, status) => {
    const mockFetch = createSequencedFetch([
      { status, headers: { Location: '/services/data/v65.0/next' } },
      { status: 200, body: '{}' },
    ]);
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    await apiRequest({ url: '/services/data/v65.0/composite', method: 'POST', body: { records: [] }, sessionInfo: mockSessionInfo });

    const [, redirectedOptions] = mockFetch.mock.calls[1];
    expect(redirectedOptions.method).toBe('POST');
    expect(redirectedOptions.body).toBe('{"records":[]}');
    expect(redirectedOptions.headers).toHaveProperty('Content-Type');
  });

  it.each([
    ['another host', 'https://evil.example.com/collect'],
    ['a protocol-relative URL', '//evil.example.com/collect'],
    ['plain HTTP on the instance host', 'http://test.salesforce.com/collect'],
    ['a different Salesforce domain', 'https://other.my.salesforce.com/services/data/v65.0/query'],
  ])('refuses a redirect to %s and never sends the credentials there', async (_label, location) => {
    const mockFetch = createSequencedFetch([{ status: 302, headers: { Location: location } }]);
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    await expect(
      apiRequest({ url: '/apex/RedirectingPage', method: 'GET', sessionInfo: mockSessionInfo, outputType: 'text' }),
    ).rejects.toThrow(/Salesforce instance origin/);

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('gives up after the maximum number of hops on a redirect loop', async () => {
    const mockFetch = vi.fn<FetchFn>(() => Promise.resolve(makeResponse({ status: 302, headers: { Location: '/loop' } })));
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    await expect(apiRequest({ url: '/loop', method: 'GET', sessionInfo: mockSessionInfo })).rejects.toThrow(
      `Salesforce redirected more than ${MAX_REDIRECT_HOPS} times`,
    );

    expect(mockFetch).toHaveBeenCalledTimes(MAX_REDIRECT_HOPS + 1);
  });

  it('refuses an opaque redirect from a browser fetch, whose Location cannot be inspected', async () => {
    const mockFetch = createSequencedFetch([{ status: 0, type: 'opaqueredirect' }]);
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    await expect(apiRequest({ url: '/apex/RedirectingPage', method: 'GET', sessionInfo: mockSessionInfo })).rejects.toThrow(
      'Salesforce responded with a redirect that cannot be followed securely',
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('hands a 3xx without a Location header back as an ordinary non-ok response', async () => {
    const mockFetch = createSequencedFetch([{ status: 304, body: '' }]);
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    const request = apiRequest({ url: '/services/data/v65.0/sobjects', method: 'GET', sessionInfo: mockSessionInfo });
    await expect(request).rejects.toBeInstanceOf(ApiRequestError);
    await expect(request).rejects.toMatchObject({ status: 304 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('still refreshes an expired token when the 401 arrives at the end of a redirect', async () => {
    const refreshTokens = vi.fn(async () => ({ accessToken: 'new-access-token', refreshToken: 'new-refresh-token' }));
    const mockFetch = vi.fn<FetchFn>((url, options) => {
      if (url.endsWith('/old')) {
        return Promise.resolve(makeResponse({ status: 302, headers: { Location: '/services/data/v65.0/new' } }));
      }
      if (options.headers && (options.headers as Record<string, string>).Authorization === 'Bearer stale-access-token') {
        return Promise.resolve(makeResponse({ status: 401, body: JSON.stringify({ message: 'Session expired or invalid' }) }));
      }
      return Promise.resolve(makeResponse({ status: 200, body: JSON.stringify({ ok: true }) }));
    });
    const apiRequest = getApiRequestFactoryFn(mockFetch)({ refreshTokens });

    const result = await apiRequest({
      url: '/services/data/v65.0/old',
      method: 'GET',
      sessionInfo: { ...mockSessionInfo, accessToken: 'stale-access-token', refreshToken: 'stale-refresh-token', sfdcClientId: 'client' },
      outputType: 'json',
    });

    expect(result).toEqual({ ok: true });
    expect(refreshTokens).toHaveBeenCalledTimes(1);
    // old -> new (401), then after the refresh old -> new (200)
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      'https://test.salesforce.com/services/data/v65.0/old',
      'https://test.salesforce.com/services/data/v65.0/new',
      'https://test.salesforce.com/services/data/v65.0/old',
      'https://test.salesforce.com/services/data/v65.0/new',
    ]);
    expect((mockFetch.mock.calls[3][1].headers as Record<string, string>).Authorization).toBe('Bearer new-access-token');
  });

  it('reports a connection failure on a redirected hop the same way as on the first request', async () => {
    const mockFetch = vi.fn<FetchFn>((url) => {
      if (url.endsWith('/old')) {
        return Promise.resolve(makeResponse({ status: 302, headers: { Location: '/services/data/v65.0/new' } }));
      }
      return Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }));
    });
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    await expect(apiRequest({ url: '/services/data/v65.0/old', method: 'GET', sessionInfo: mockSessionInfo })).rejects.toMatchObject({
      status: 502,
      message: 'The connection to Salesforce failed (ECONNRESET). This is usually temporary - please try again.',
    });
  });

  describe('exchangeRefreshToken', () => {
    it('tells the runtime to fail on any redirect from the token endpoint', async () => {
      const mockFetch = createSequencedFetch([{ status: 200, body: JSON.stringify({ access_token: 'a', refresh_token: 'r' }) }]);

      await expect(
        exchangeRefreshToken(mockFetch, { ...mockSessionInfo, refreshToken: 'r', sfdcClientId: 'id', sfdcClientSecret: 'secret' }),
      ).resolves.toEqual({ access_token: 'a', refresh_token: 'r' });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe('https://test.salesforce.com/services/oauth2/token');
      expect(mockFetch.mock.calls[0][1].redirect).toBe('error');
    });

    const exchange = (status: number, body: string) =>
      exchangeRefreshToken(createSequencedFetch([{ status, body }]), { ...mockSessionInfo, refreshToken: 'r', sfdcClientId: 'id' });

    it('rejects a revoked grant as an expired connection and keeps the OAuth error code', async () => {
      const error = await exchange(
        400,
        JSON.stringify({ error: 'invalid_grant', error_description: 'expired access/refresh token' }),
      ).catch((ex) => ex);
      expect(error).toBeInstanceOf(RefreshTokenExchangeError);
      expect(error.message).toBe('expired access/refresh token');
      expect(error.oauthError).toBe('invalid_grant');
      expect(isTransientRefreshFailure(error)).toBe(false);
    });

    it.each([500, 502, 503, 408, 429])('reports a %i from the token endpoint as temporary, not as an expired grant', async (status) => {
      const error = await exchange(status, '<html>Service unavailable</html>').catch((ex) => ex);
      expect(error).toBeInstanceOf(RefreshTokenExchangeError);
      expect(error.message).not.toBe('expired access/refresh token');
      expect(isTransientRefreshFailure(error)).toBe(true);
    });

    it('still treats an unrecognised 4xx as an expired connection, as before', async () => {
      const error = await exchange(403, '<html>Forbidden</html>').catch((ex) => ex);
      expect(error.message).toBe('expired access/refresh token');
      expect(isTransientRefreshFailure(error)).toBe(false);
    });
  });
});

describe('callout-adapter 204 No Content handling', () => {
  const mockSessionInfo = {
    accessToken: 'test-token',
    instanceUrl: 'https://test.salesforce.com',
    apiVersion: '65.0',
    userId: 'test-user-id',
    organizationId: 'test-org-id',
  };

  const make204Response = () => Promise.resolve(new Response(null, { status: 204, statusText: 'No Content' }));

  it('returns the raw response for outputType "response" so callers can read the status (e.g. report DELETE via /api/request-manual)', async () => {
    const mockFetch = vi.fn(() => make204Response()) as unknown as FetchFn;
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    const result = await apiRequest<Response>({
      url: '/services/data/v65.0/analytics/reports/00OKf000001QnNbMAK',
      method: 'DELETE',
      sessionInfo: mockSessionInfo,
      outputType: 'response',
    });

    expect(result).toBeDefined();
    expect(result.status).toBe(204);
    expect(await result.text()).toBe('');
  });

  it('returns undefined for body-producing output types', async () => {
    const mockFetch = vi.fn(() => make204Response()) as unknown as FetchFn;
    const apiRequest = getApiRequestFactoryFn(mockFetch)();

    const result = await apiRequest({
      url: '/services/data/v65.0/sobjects/Account/001Kf00001FGIvKIAX',
      method: 'DELETE',
      sessionInfo: mockSessionInfo,
      outputType: 'json',
    });

    expect(result).toBeUndefined();
  });
});

describe('callout-adapter refresh token rotation', () => {
  const mockSessionInfo = {
    accessToken: 'stale-access-token',
    refreshToken: 'stale-refresh-token',
    sfdcClientId: 'test-client-id',
    instanceUrl: 'https://test.salesforce.com',
    apiVersion: '65.0',
    userId: 'test-user-id',
    organizationId: 'test-org-id',
  };

  const makeJsonResponse = (status: number, body: unknown) =>
    Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : 'Error',
      headers: new Headers({ 'content-type': 'application/json' }),
      type: 'basic' as ResponseType,
      url: '',
      text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
      json: () => Promise.resolve(body),
      clone() {
        return this;
      },
    } as any);

  it('collapses N concurrent 401s on the same connection into a single refreshTokens call', async () => {
    const refreshTokens = vi.fn(async () => ({
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
    }));

    const mockFetch = vi.fn((_url: string | URL, opts: any) => {
      const auth = opts?.headers?.Authorization;
      // First-attempt 401 on the stale bearer; retry succeeds with the rotated bearer.
      if (auth === `Bearer ${mockSessionInfo.accessToken}`) {
        return makeJsonResponse(401, { message: 'Session expired or invalid' });
      }
      return makeJsonResponse(200, { ok: true });
    }) as unknown as FetchFn;

    const apiRequest = getApiRequestFactoryFn(mockFetch)({ refreshTokens });
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        apiRequest({
          url: '/services/data/v65.0/sobjects/Account',
          method: 'GET',
          sessionInfo: { ...mockSessionInfo },
          outputType: 'json',
        }),
      ),
    );

    expect(results).toHaveLength(10);
    expect(refreshTokens).toHaveBeenCalledTimes(1);
    expect(refreshTokens).toHaveBeenCalledWith(mockSessionInfo.accessToken);
  });

  const fetchWithExpiredSession: FetchFn = (_url, opts) =>
    new Headers(opts.headers).get('Authorization') === 'Bearer rotated'
      ? makeJsonResponse(200, { ok: true })
      : makeJsonResponse(401, { message: 'Session expired or invalid' });

  it.each([
    ['first-record', 'second-record'],
    [undefined, undefined],
  ])('isolates independent grants for the same Salesforce identity (%s, %s)', async (firstId, secondId) => {
    const factory = getApiRequestFactoryFn(fetchWithExpiredSession);
    const first = factory({
      credentialRecordId: firstId,
      refreshTokens: async () => ({ accessToken: 'rotated', refreshToken: 'rotated-refresh' }),
    });
    const revoked = vi.fn().mockRejectedValue(new Error('revoked'));
    const second = factory({ credentialRecordId: secondId, refreshTokens: revoked });
    const firstSession = { ...mockSessionInfo };
    const secondSession = { ...mockSessionInfo, refreshToken: 'revoked' };
    const url = '/services/data/v65.0/sobjects/Account';
    const outcomes = await Promise.allSettled([
      first({ url, method: 'GET', sessionInfo: firstSession }),
      second({ url, method: 'GET', sessionInfo: secondSession }),
    ]);
    expect(outcomes.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(firstSession.accessToken).toBe('rotated');
    expect(secondSession).toEqual({ ...mockSessionInfo, refreshToken: 'revoked' });
  });

  it('coalesces requests from separate adapters for the same persisted grant', async () => {
    const refreshTokens = vi.fn(async () => ({ accessToken: 'rotated', refreshToken: 'rotated-refresh' }));
    const factory = getApiRequestFactoryFn(fetchWithExpiredSession);
    const request = () =>
      factory({ credentialRecordId: 'shared-record', refreshTokens })({
        url: '/services/data/v65.0/sobjects/Account',
        method: 'GET',
        sessionInfo: { ...mockSessionInfo },
      });
    refreshTokens.mockRejectedValueOnce(new Error('temporarily unavailable'));
    await expect(request()).rejects.toThrow();
    await Promise.all([request(), request()]);
    expect(refreshTokens).toHaveBeenCalledTimes(2);
  });

  it('refreshes tokens when Bulk API v1 reports InvalidSessionId as HTTP 400 XML', async () => {
    // Bulk API v1 does not use 401 for session-auth failures — it returns HTTP 400 with an XML error body.
    const bulkInvalidSessionXml = `<?xml version="1.0" encoding="UTF-8"?><error xmlns="http://www.force.com/2009/06/asyncapi/dataload"><exceptionCode>InvalidSessionId</exceptionCode><exceptionMessage>Invalid session id</exceptionMessage></error>`;
    const refreshTokens = vi.fn(async () => ({
      accessToken: 'new-access-token',
      refreshToken: 'new-refresh-token',
    }));

    const mockFetch = vi.fn((_url: string | URL, opts: any) => {
      const auth = opts?.headers?.Authorization;
      if (auth === `Bearer ${mockSessionInfo.accessToken}`) {
        return makeJsonResponse(400, bulkInvalidSessionXml);
      }
      return makeJsonResponse(
        200,
        `<?xml version="1.0" encoding="UTF-8"?><batchInfo xmlns="http://www.force.com/2009/06/asyncapi/dataload"><id>751000000000001</id><state>Queued</state></batchInfo>`,
      );
    }) as unknown as FetchFn;

    const apiRequest = getApiRequestFactoryFn(mockFetch)({ refreshTokens });
    const result = await apiRequest({
      url: '/services/async/65.0/job/123/batch',
      method: 'POST',
      sessionInfo: { ...mockSessionInfo },
      outputType: 'xml',
    });

    expect(result).toBeTruthy();
    expect(refreshTokens).toHaveBeenCalledTimes(1);
    expect(refreshTokens).toHaveBeenCalledWith(mockSessionInfo.accessToken);
  });

  it('falls through to onConnectionError when refreshTokens closure rejects', async () => {
    const refreshTokens = vi.fn(async () => {
      throw new Error('refresh failed');
    });
    const onConnectionError = vi.fn();
    const fetchTracker = vi.fn(() => makeJsonResponse(401, { message: 'Session expired or invalid' })) as unknown as FetchFn;

    const apiRequest = getApiRequestFactoryFn(fetchTracker)({ refreshTokens, onConnectionError });

    await expect(
      apiRequest({
        url: '/services/data/v65.0/sobjects/Account',
        method: 'GET',
        sessionInfo: { ...mockSessionInfo },
        outputType: 'json',
      }),
    ).rejects.toThrow();

    expect(refreshTokens).toHaveBeenCalledTimes(1);
    expect(onConnectionError).toHaveBeenCalledWith('expired access/refresh token');
  });
});

describe('callout-adapter refresh failure classification', () => {
  const sessionInfo = {
    accessToken: 'stale-access-token',
    refreshToken: 'stale-refresh-token',
    sfdcClientId: 'test-client-id',
    instanceUrl: 'https://test.salesforce.com',
    apiVersion: '65.0',
    userId: 'test-user-id',
    organizationId: 'test-org-id',
  };

  const makeResponse = (status: number, body: unknown) =>
    Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      statusText: '',
      headers: new Headers(),
      type: 'basic' as ResponseType,
      text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
      json: () => Promise.resolve(body),
      clone() {
        return this;
      },
    } as any);

  const unauthorizedFetch = () => vi.fn(() => makeResponse(401, { message: 'Session expired or invalid' })) as unknown as FetchFn;

  const getRequest = (apiRequest: ReturnType<ReturnType<typeof getApiRequestFactoryFn>>) =>
    apiRequest<ApiRequestError>({
      url: '/services/data/v65.0/sobjects/Account',
      method: 'GET',
      sessionInfo: { ...sessionInfo },
      outputType: 'json',
    });

  const transientFailures: [string, () => Error][] = [
    ['a token endpoint 5xx', () => new RefreshTokenExchangeError(503)],
    ['a timeout', () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })],
    ['a network failure', () => new TypeError('fetch failed')],
    ['a connection reset', () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
    [
      'a database transaction failure',
      () => Object.assign(new Error('Transaction already closed'), { name: 'PrismaClientKnownRequestError', code: 'P2028' }),
    ],
  ];

  it.each(transientFailures)('does not mark the connection expired after %s, and reports a retryable 502', async (_label, createError) => {
    const refreshTokens = vi.fn(async () => {
      throw createError();
    });
    const onConnectionError = vi.fn();
    const apiRequest = getApiRequestFactoryFn(unauthorizedFetch())({ refreshTokens, onConnectionError });

    const error = await getRequest(apiRequest).catch((ex): ApiRequestError => ex);

    expect(onConnectionError).not.toHaveBeenCalled();
    expect(error).toBeInstanceOf(ApiRequestError);
    expect(error.status).toBe(502);
    expect(error).toBeInstanceOf(TransientRefreshError);
    expect(error.message).toMatch(/temporary/);
    // must not be mistaken for an expired connection by the API's error handler
    expect(error.message).not.toBe('expired access/refresh token');
  });

  it('marks the connection expired when the grant is definitively rejected', async () => {
    const refreshTokens = vi.fn(async () => {
      throw new RefreshTokenExchangeError(400, 'invalid_grant');
    });
    const onConnectionError = vi.fn();
    const apiRequest = getApiRequestFactoryFn(unauthorizedFetch())({ refreshTokens, onConnectionError });

    const error = await getRequest(apiRequest).catch((ex): ApiRequestError => ex);

    expect(onConnectionError).toHaveBeenCalledWith('expired access/refresh token');
    expect(error.message).toBe('expired access/refresh token');
  });

  it('applies the same rules on the legacy refresh path', async () => {
    const tokenEndpointFailure = (status: number, body: unknown) =>
      vi.fn((url: string) =>
        url.endsWith('/services/oauth2/token') ? makeResponse(status, body) : makeResponse(401, { message: 'Session expired or invalid' }),
      ) as unknown as FetchFn;

    const transientConnectionError = vi.fn();
    const transientError = await getRequest(
      getApiRequestFactoryFn(tokenEndpointFailure(503, 'unavailable'))({ onConnectionError: transientConnectionError }),
    ).catch((ex): ApiRequestError => ex);
    expect(transientConnectionError).not.toHaveBeenCalled();
    expect(transientError.status).toBe(502);

    const revokedConnectionError = vi.fn();
    await expect(
      getRequest(
        getApiRequestFactoryFn(tokenEndpointFailure(400, { error: 'invalid_grant' }))({ onConnectionError: revokedConnectionError }),
      ),
    ).rejects.toThrow('expired access/refresh token');
    expect(revokedConnectionError).toHaveBeenCalledWith('expired access/refresh token');
  });

  it('keeps treating unrecognised refresh failures as an expired connection', async () => {
    const onConnectionError = vi.fn();
    const refreshTokens = vi.fn(async () => {
      throw new Error('Stored Salesforce tokens are not decryptable — org needs to be reconnected');
    });
    await expect(getRequest(getApiRequestFactoryFn(unauthorizedFetch())({ refreshTokens, onConnectionError }))).rejects.toThrow();
    expect(onConnectionError).toHaveBeenCalledWith('expired access/refresh token');
  });

  it('hands back the original 401 for raw-response callers when the refresh failed temporarily', async () => {
    const refreshTokens = vi.fn(async () => {
      throw new RefreshTokenExchangeError(503);
    });
    const response = await getApiRequestFactoryFn(unauthorizedFetch())({ refreshTokens })({
      url: '/services/data/v65.0/x',
      sessionInfo: { ...sessionInfo },
      outputType: 'response',
    });
    expect((response as Response).status).toBe(401);
  });

  describe('retrying an upload stream', () => {
    const makeStream = () => new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });

    const authFetch = (calls: { body: unknown; auth: string }[]) =>
      vi.fn((_url: string, options: any) => {
        calls.push({ body: options.body, auth: options.headers.Authorization });
        return options.headers.Authorization === 'Bearer stale-access-token'
          ? makeResponse(401, 'Session expired or invalid')
          : makeResponse(200, '{"id":"1"}');
      }) as unknown as FetchFn;

    it('refreshes the credentials but asks for a resubmit instead of resending a consumed stream', async () => {
      const calls: { body: unknown; auth: string }[] = [];
      const refreshTokens = vi.fn(async () => ({ accessToken: 'fresh-access-token', refreshToken: 'fresh-refresh-token' }));
      const onConnectionError = vi.fn();
      const apiRequest = getApiRequestFactoryFn(authFetch(calls))({ refreshTokens, onConnectionError });

      const error = await apiRequest<ApiRequestError>({
        url: '/services/data/v65.0/sobjects/ContentVersion',
        method: 'POST',
        body: makeStream(),
        rawBody: true,
        duplex: 'half',
        sessionInfo: { ...sessionInfo },
        outputType: 'json',
      }).catch((ex): ApiRequestError => ex);

      expect(refreshTokens).toHaveBeenCalledTimes(1);
      expect(calls).toHaveLength(1);
      expect(error).toBeInstanceOf(ApiRequestError);
      expect(error.message).toMatch(/try the upload again/);
      expect(onConnectionError).not.toHaveBeenCalled();
    });

    it('does not call the same-session retry on the legacy path either', async () => {
      const calls: { body: unknown; auth: string }[] = [];
      const fetchWithTokenEndpoint = vi.fn((url: string, options: any) =>
        url.endsWith('/services/oauth2/token')
          ? makeResponse(200, { access_token: 'fresh-access-token', refresh_token: 'fresh-refresh-token' })
          : authFetch(calls)(url, options),
      ) as unknown as FetchFn;
      const onConnectionError = vi.fn();

      const error = await getApiRequestFactoryFn(fetchWithTokenEndpoint)({ onConnectionError })<ApiRequestError>({
        url: '/services/data/v65.0/sobjects/ContentVersion',
        method: 'POST',
        body: makeStream(),
        rawBody: true,
        duplex: 'half',
        sessionInfo: { ...sessionInfo },
        outputType: 'json',
      }).catch((ex): ApiRequestError => ex);

      expect(calls).toHaveLength(1);
      expect(error.message).toMatch(/try the upload again/);
      expect(onConnectionError).not.toHaveBeenCalled();
    });

    it.each([
      ['a string', () => '{"a":1}'],
      ['a buffer', () => Buffer.from('abc')],
      ['form data', () => new FormData()],
      ['a blob', () => new Blob(['abc'])],
    ])('still retries automatically when the body is %s', async (_label, createBody) => {
      const calls: { body: unknown; auth: string }[] = [];
      const refreshTokens = vi.fn(async () => ({ accessToken: 'fresh-access-token', refreshToken: 'fresh-refresh-token' }));
      const apiRequest = getApiRequestFactoryFn(authFetch(calls))({ refreshTokens });

      const result = await apiRequest({
        url: '/services/data/v65.0/sobjects/ContentVersion',
        method: 'POST',
        body: createBody(),
        rawBody: true,
        sessionInfo: { ...sessionInfo },
        outputType: 'json',
      });

      expect(result).toEqual({ id: '1' });
      expect(calls.map(({ auth }) => auth)).toEqual(['Bearer stale-access-token', 'Bearer fresh-access-token']);
    });

    it('refuses to replay a consumed stream across a same-origin 307 instead of sending an empty body', async () => {
      const mockFetch = vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 307,
          statusText: '',
          headers: new Headers({ Location: '/services/data/v65.0/other' }),
          type: 'basic',
          text: () => Promise.resolve(''),
          clone() {
            return this;
          },
        } as any),
      ) as unknown as FetchFn;

      await expect(
        getApiRequestFactoryFn(mockFetch)()({
          url: '/services/data/v65.0/sobjects/ContentVersion',
          method: 'POST',
          body: makeStream(),
          rawBody: true,
          duplex: 'half',
          sessionInfo: { ...sessionInfo },
          outputType: 'json',
        }),
      ).rejects.toThrow(/try the upload again/);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('isTransientRefreshFailure', () => {
    const databaseError = (name: string, code?: string) => Object.assign(new Error('db'), { name, code });
    const fetchFailed = (cause: Record<string, unknown>) => new TypeError('fetch failed', { cause });

    it.each([
      ['an unreachable database', databaseError('PrismaClientInitializationError')],
      ['a database connection timeout', databaseError('PrismaClientKnownRequestError', 'P1008')],
      ['a transaction conflict', databaseError('PrismaClientKnownRequestError', 'P2034')],
      ['a connection reset surfaced through fetch', fetchFailed({ code: 'ECONNRESET' })],
    ])('treats %s as temporary', (_label, error) => {
      expect(isTransientRefreshFailure(error)).toBe(true);
    });

    it.each([
      ['a missing row (the org was deleted mid-refresh)', databaseError('PrismaClientKnownRequestError', 'P2025')],
      ['a unique constraint violation', databaseError('PrismaClientKnownRequestError', 'P2002')],
      ['a Prisma validation error, which is a bug', databaseError('PrismaClientValidationError')],
      ['a domain that no longer resolves', fetchFailed({ code: 'ENOTFOUND' })],
      ['an untrusted certificate chain, which retrying never fixes', fetchFailed({ code: 'SELF_SIGNED_CERT_IN_CHAIN' })],
      ['the token endpoint refusing to follow a redirect', fetchFailed({ message: 'unexpected redirect' })],
      ['something unrecognised', new Error('Stored tokens are missing')],
      ['a non-error value', 'boom'],
    ])('keeps treating %s as an expired connection', (_label, error) => {
      expect(isTransientRefreshFailure(error)).toBe(false);
    });
  });

  it('does not mark the connection expired when a stream retry is refused after a concurrent refresh by another worker', async () => {
    const calls: string[] = [];
    const mockFetch = vi.fn((url: string, options: any) => {
      calls.push(options.headers.Authorization);
      return makeResponse(401, 'Session expired or invalid');
    }) as unknown as FetchFn;
    const onConnectionError = vi.fn();
    const onRefresh = vi.fn();
    const failingExchange = vi.fn((url: string) =>
      url.endsWith('/services/oauth2/token') ? makeResponse(400, { error: 'invalid_grant' }) : undefined,
    );
    const fetchWithTokenEndpoint = vi.fn((url: string, options: any) =>
      url.endsWith('/services/oauth2/token') ? failingExchange(url) : mockFetch(url, options),
    ) as unknown as FetchFn;

    const error = await getApiRequestFactoryFn(fetchWithTokenEndpoint)({
      onConnectionError,
      onRefresh,
      getFreshTokens: async () => ({ accessToken: 'fresh-from-other-worker', refreshToken: 'fresh-refresh' }),
    })<ApiRequestError>({
      url: '/services/data/v65.0/sobjects/ContentVersion',
      method: 'POST',
      body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
      rawBody: true,
      duplex: 'half',
      sessionInfo: { ...sessionInfo },
      outputType: 'json',
    }).catch((ex): ApiRequestError => ex);

    expect(error.message).toMatch(/try the upload again/);
    expect(onConnectionError).not.toHaveBeenCalled();
    expect(calls).toEqual(['Bearer stale-access-token']);
  });

  describe('isConsumableStreamBody', () => {
    it('matches only one-shot streams', async () => {
      const { Readable } = await import('node:stream');
      expect(isConsumableStreamBody(new ReadableStream())).toBe(true);
      expect(isConsumableStreamBody(Readable.from(['a']))).toBe(true);
      expect(isConsumableStreamBody(undefined)).toBe(false);
      expect(isConsumableStreamBody('text')).toBe(false);
      expect(isConsumableStreamBody(new Uint8Array(2))).toBe(false);
      expect(isConsumableStreamBody(new URLSearchParams('a=1'))).toBe(false);
    });
  });
});

describe('getUntrustedCertificateErrorMessage', () => {
  function fetchFailure(code: string) {
    return new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
  }

  it('returns null for failures other than an untrusted certificate chain', () => {
    expect(getUntrustedCertificateErrorMessage(fetchFailure('ECONNRESET'), 'login.salesforce.com')).toBeNull();
    // An expired certificate or a hostname mismatch is not fixed by trusting another certificate authority
    expect(getUntrustedCertificateErrorMessage(fetchFailure('CERT_HAS_EXPIRED'), 'login.salesforce.com')).toBeNull();
    expect(getUntrustedCertificateErrorMessage(fetchFailure('ERR_TLS_CERT_ALTNAME_INVALID'), 'login.salesforce.com')).toBeNull();
    expect(getUntrustedCertificateErrorMessage(new Error('SELF_SIGNED_CERT_IN_CHAIN'), 'login.salesforce.com')).toBeNull();
  });

  it('points desktop users to the setting that trusts the operating system certificate store', () => {
    Object.defineProperty(process.versions, 'electron', { value: '43.8.6', configurable: true, enumerable: true });
    try {
      expect(getUntrustedCertificateErrorMessage(fetchFailure('UNABLE_TO_GET_ISSUER_CERT_LOCALLY'), 'login.salesforce.com')).toBe(
        'The security certificate for login.salesforce.com is not trusted (UNABLE_TO_GET_ISSUER_CERT_LOCALLY). This usually means a proxy or firewall on your network is inspecting traffic. Turn on "Trust certificates installed on this computer" in Settings, or ask your IT team to install their certificate authority on this computer.',
      );
    } finally {
      delete (process.versions as Record<string, string | undefined>).electron;
    }
  });
});

describe('handleSalesforceApiError', () => {
  it('reads the message and error code from a REST error array', () => {
    expect(handleSalesforceApiError('json', JSON.stringify([{ message: 'Invalid DateTime', errorCode: 'UNKNOWN_EXCEPTION' }]))).toEqual({
      message: 'Invalid DateTime',
      errorCode: 'UNKNOWN_EXCEPTION',
    });
  });

  it('reads the message from a single REST error object without an error code', () => {
    expect(handleSalesforceApiError('json', JSON.stringify({ message: 'Something failed' }))).toEqual({
      message: 'Something failed',
      errorCode: undefined,
    });
  });

  it('falls back to the raw body when a JSON error has no message', () => {
    const body = JSON.stringify({ error: 'invalid_grant', error_description: 'expired access/refresh token' });
    expect(handleSalesforceApiError('json', body)).toEqual({ message: body, errorCode: undefined });
  });

  it('falls back to the raw body when it is not valid JSON', () => {
    expect(handleSalesforceApiError('json', 'Service Unavailable')).toEqual({ message: 'Service Unavailable' });
  });

  it('strips the namespace prefix from a SOAP fault code', () => {
    const body = `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sf="http://soap.sforce.com/2006/04/metadata"><soapenv:Body><soapenv:Fault><faultcode>sf:INVALID_SESSION_ID</faultcode><faultstring>INVALID_SESSION_ID: Invalid Session ID</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`;
    expect(handleSalesforceApiError('soap', body)).toEqual({
      message: 'INVALID_SESSION_ID: Invalid Session ID',
      errorCode: 'INVALID_SESSION_ID',
    });
  });

  it('reads the exception code from a Bulk API XML error', () => {
    const body = `<?xml version="1.0" encoding="UTF-8"?><error xmlns="http://www.force.com/2009/06/asyncapi/dataload"><exceptionCode>InvalidBatch</exceptionCode><exceptionMessage>Records not found for this batch</exceptionMessage></error>`;
    expect(handleSalesforceApiError('xml', body)).toEqual({ message: 'Records not found for this batch', errorCode: 'InvalidBatch' });
  });

  it('returns no error code for an HTML error page', () => {
    expect(handleSalesforceApiError('json', '<!DOCTYPE html><html></html>', 503)).toEqual({
      message:
        'Salesforce returned an error page instead of a response (HTTP 503). The org may be temporarily unavailable or undergoing maintenance - please try again shortly.',
    });
  });
});

describe('ApiRequestError error code', () => {
  it('exposes the Salesforce error code as additionalData so the API returns it to the client', () => {
    const error = new ApiRequestError('Invalid DateTime', new Response(null, { status: 400 }), 'UNKNOWN_EXCEPTION');
    expect(error.errorCode).toBe('UNKNOWN_EXCEPTION');
    expect(error.additionalData).toEqual({ code: 'UNKNOWN_EXCEPTION' });
  });

  it('has no additionalData without an error code', () => {
    const error = new ApiRequestError('Something failed', new Response(null, { status: 400 }));
    expect(error.errorCode).toBeUndefined();
    expect(error.additionalData).toBeUndefined();
  });
});

describe('callout-adapter conditional requests', () => {
  const LAST_MODIFIED = 'Thu, 24 Dec 2026 19:11:14 GMT';
  const sessionInfo = {
    accessToken: 'stale-access-token',
    refreshToken: 'refresh-token',
    sfdcClientId: 'test-client-id',
    instanceUrl: 'https://test.salesforce.com',
    apiVersion: '65.0',
    userId: 'test-user-id',
    organizationId: 'test-org-id',
  };
  const conditionalRequest = {
    url: '/services/data/v65.0/sobjects',
    headers: { 'If-Modified-Since': LAST_MODIFIED },
    outputType: 'conditionalJson' as const,
  };
  const notModifiedResponse = () => new Response(null, { status: 304, headers: { 'Sforce-Limit-Info': 'api-usage=183/15000' } });

  it('reports a 304 as not modified', async () => {
    const mockFetch = vi.fn<FetchFn>(async () => notModifiedResponse());

    const result = await getApiRequestFactoryFn(mockFetch)()({ ...conditionalRequest, sessionInfo: { ...sessionInfo } });

    expect(result).toEqual({ notModified: true, limitInfo: 'api-usage=183/15000' });
    expect(new Headers(mockFetch.mock.calls[0][1].headers).get('If-Modified-Since')).toBe(LAST_MODIFIED);
    expect(mockFetch.mock.calls[0][1].cache).toBe('no-store');
  });

  it('returns the parsed body and its Last-Modified when there is a new response', async () => {
    const mockFetch: FetchFn = async () => new Response('{"sobjects":[]}', { headers: { 'Last-Modified': LAST_MODIFIED } });

    const result = await getApiRequestFactoryFn(mockFetch)()({ ...conditionalRequest, sessionInfo: { ...sessionInfo } });

    expect(result).toEqual({ notModified: false, data: { sobjects: [] }, lastModified: LAST_MODIFIED });
  });

  it.each([
    ['another output type', { ...conditionalRequest, outputType: 'json' as const }],
    ['a request without a date', { ...conditionalRequest, headers: undefined }],
  ])('still treats a 304 as an error for %s', async (_, request) => {
    const apiRequest = getApiRequestFactoryFn(async () => notModifiedResponse())();

    await expect(apiRequest({ ...request, sessionInfo: { ...sessionInfo } })).rejects.toMatchObject({ status: 304 });
  });

  it('sends the date again after refreshing an expired token', async () => {
    const mockFetch = vi.fn<FetchFn>(async (_url, options) =>
      new Headers(options.headers).get('Authorization') === 'Bearer rotated'
        ? notModifiedResponse()
        : new Response('[{"message":"Session expired or invalid","errorCode":"INVALID_SESSION_ID"}]', { status: 401 }),
    );
    const refreshTokens = vi.fn(async () => ({ accessToken: 'rotated', refreshToken: 'rotated-refresh' }));

    const result = await getApiRequestFactoryFn(mockFetch)({ refreshTokens })({ ...conditionalRequest, sessionInfo: { ...sessionInfo } });

    expect(result).toMatchObject({ notModified: true });
    expect(refreshTokens).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls.map(([, options]) => new Headers(options.headers).get('If-Modified-Since'))).toEqual([
      LAST_MODIFIED,
      LAST_MODIFIED,
    ]);
  });

  it('reports a Salesforce error the same way as a regular request', async () => {
    const body = '[{"errorCode":"NOT_FOUND","message":"The requested resource does not exist"}]';
    const apiRequest = getApiRequestFactoryFn(async () => new Response(body, { status: 404 }))();

    await expect(apiRequest({ ...conditionalRequest, sessionInfo: { ...sessionInfo } })).rejects.toMatchObject({
      message: 'The requested resource does not exist',
      status: 404,
      errorCode: 'NOT_FOUND',
    });
  });

  it('reports an HTML page served with a 200 as an error instead of a describe', async () => {
    const apiRequest = getApiRequestFactoryFn(async () => new Response('<!DOCTYPE html><html></html>'))();

    await expect(apiRequest({ ...conditionalRequest, sessionInfo: { ...sessionInfo } })).rejects.toMatchObject({ status: 502 });
  });
});
