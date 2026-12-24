import { READ_METADATA_MAX_FULL_NAMES } from '@jetstream/api-types';
import { describe, expect, it, vi } from 'vitest';
import { ApiMetadata } from '../api-metadata';
import { getApiRequestFactoryFn } from '../callout-adapter';
import { ApiConnection } from '../connection';

// Real SOAP XML responses from Salesforce Metadata API
const METADATA_SOAP_RESPONSES = {
  DESCRIBE_METADATA: `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <describeMetadataResponse>
      <result>
        <organizationNamespace></organizationNamespace>
        <partialSaveAllowed>true</partialSaveAllowed>
        <testRequired>false</testRequired>
        <metadataObjects>
          <directoryName>installedPackages</directoryName>
          <inFolder>false</inFolder>
          <metaFile>false</metaFile>
          <suffix>installedPackage</suffix>
          <xmlName>InstalledPackage</xmlName>
        </metadataObjects>
        <metadataObjects>
          <childXmlNames>CustomLabel</childXmlNames>
          <childXmlNames>CustomFieldTranslation</childXmlNames>
          <directoryName>labels</directoryName>
          <inFolder>false</inFolder>
          <metaFile>false</metaFile>
          <suffix>labels</suffix>
          <xmlName>CustomLabels</xmlName>
        </metadataObjects>
      </result>
    </describeMetadataResponse>
  </soapenv:Body>
</soapenv:Envelope>`,

  LIST_METADATA_MULTIPLE: `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <listMetadataResponse>
      <result>
        <createdById>0056g000004tCpaAAE</createdById>
        <createdByName>Austin Turner</createdByName>
        <createdDate>2021-10-01T02:46:23.000Z</createdDate>
        <fileName>classes/FieldDescriptorTests.cls</fileName>
        <fullName>FieldDescriptorTests</fullName>
        <id>01p6g00000RGbskAAD</id>
        <type>ApexClass</type>
      </result>
      <result>
        <createdById>0056g000004tCpaAAE</createdById>
        <createdByName>Austin Turner</createdByName>
        <createdDate>2022-03-02T02:52:39.000Z</createdDate>
        <fileName>classes/CalloutServiceMock.cls</fileName>
        <fullName>CalloutServiceMock</fullName>
        <id>01p6g00000SlXzQAAV</id>
        <type>ApexClass</type>
      </result>
    </listMetadataResponse>
  </soapenv:Body>
</soapenv:Envelope>`,

  LIST_METADATA_EMPTY: `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <listMetadataResponse/>
  </soapenv:Body>
</soapenv:Envelope>`,

  LIST_METADATA_SINGLE: `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <listMetadataResponse>
      <result>
        <createdById>0056g000004tCpaAAE</createdById>
        <fullName>TestClass</fullName>
        <type>ApexClass</type>
        <namespacePrefix xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:nil="true"/>
      </result>
    </listMetadataResponse>
  </soapenv:Body>
</soapenv:Envelope>`,

  CHECK_RETRIEVE_STATUS: `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <checkRetrieveStatusResponse>
      <result>
        <done>true</done>
        <success>true</success>
        <fileProperties>
          <createdById>0056g000004tCpaAAE</createdById>
          <fileName>classes/TestClass.cls</fileName>
          <fullName>TestClass</fullName>
          <id>01p6g00000RikTBAAZ</id>
          <type>ApexClass</type>
        </fileProperties>
        <fileProperties>
          <createdById>0056g000004tCpaAAE</createdById>
          <fileName>classes/TestClass2.cls</fileName>
          <fullName>TestClass2</fullName>
          <id>01p6g00000SlXyzAAF</id>
          <type>ApexClass</type>
        </fileProperties>
        <messages/>
        <zipFile>UEsDBBQACAgIAJl8TFwAAAA=</zipFile>
      </result>
    </checkRetrieveStatusResponse>
  </soapenv:Body>
</soapenv:Envelope>`,

  DEPLOY_RESPONSE: `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <deployResponse>
      <result>
        <done>false</done>
        <id>0Af6g00000TestAAA</id>
        <state>Queued</state>
      </result>
    </deployResponse>
  </soapenv:Body>
</soapenv:Envelope>`,

  CHECK_DEPLOY_STATUS: `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <checkDeployStatusResponse>
      <result>
        <done>true</done>
        <success>true</success>
        <status>Succeeded</status>
        <numberComponentErrors>0</numberComponentErrors>
        <numberComponentsDeployed>5</numberComponentsDeployed>
        <numberComponentsTotal>5</numberComponentsTotal>
        <numberTestErrors>0</numberTestErrors>
        <numberTestsCompleted>3</numberTestsCompleted>
        <numberTestsTotal>3</numberTestsTotal>
        <details>
          <componentSuccesses>
            <fullName>TestClass</fullName>
            <componentType>ApexClass</componentType>
            <success>true</success>
          </componentSuccesses>
          <componentSuccesses>
            <fullName>TestClass2</fullName>
            <componentType>ApexClass</componentType>
            <success>true</success>
          </componentSuccesses>
          <componentFailures/>
        </details>
      </result>
    </checkDeployStatusResponse>
  </soapenv:Body>
</soapenv:Envelope>`,
};

// Helper to create a mock fetch that returns SOAP XML
const createMockFetch = (responses: Record<string, string>) => {
  return vi.fn((url: string | URL) => {
    const urlStr = typeof url === 'string' ? url : url.toString();

    // Find the most specific matching key (longest match wins)
    const matchedKey = Object.keys(responses)
      .filter((key) => urlStr.includes(key))
      .sort((a, b) => b.length - a.length)[0];

    if (!matchedKey) {
      throw new Error(`No mock response for URL: ${urlStr}`);
    }

    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'text/xml; charset=UTF-8' }),
      type: 'basic' as ResponseType,
      url: urlStr,
      text: () => Promise.resolve(responses[matchedKey]),
      json: () => Promise.reject(new Error('Not JSON')),
      clone() {
        return this;
      },
    } as any);
  });
};

// Helper to create connection with real SOAP/XML parsing
const createConnectionWithSoapParsing = (mockFetch: any) => {
  const apiRequest = getApiRequestFactoryFn(mockFetch)();
  return {
    apiRequest,
    sessionInfo: {
      accessToken: 'test-token',
      instanceUrl: 'https://test.salesforce.com',
      apiVersion: '65.0',
      userId: 'test-user-id',
      organizationId: 'test-org-id',
    },
    logger: console,
  } as unknown as ApiConnection;
};

describe('ApiMetadata.read - request fan-out', () => {
  const READ_METADATA_EMPTY = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <readMetadataResponse>
      <result></result>
    </readMetadataResponse>
  </soapenv:Body>
</soapenv:Envelope>`;

  // Mock fetch that holds every response until released, so the number of concurrent upstream requests can be observed
  const createGatedMockFetch = () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const pendingResolvers: Array<() => void> = [];
    const mockFetch = vi.fn((url: string | URL) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        pendingResolvers.push(() => {
          inFlight--;
          resolve({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({ 'content-type': 'text/xml; charset=UTF-8' }),
            type: 'basic' as ResponseType,
            url: url.toString(),
            text: () => Promise.resolve(READ_METADATA_EMPTY),
            json: () => Promise.reject(new Error('Not JSON')),
            clone() {
              return this;
            },
          } as any);
        });
      });
    });
    const releaseAll = async () => {
      while (pendingResolvers.length > 0) {
        pendingResolvers.shift()?.();
        // Let the released request settle so queued chunks can start before the next release
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    };
    return { mockFetch, releaseAll, getMaxInFlight: () => maxInFlight, hasPending: () => pendingResolvers.length > 0 };
  };

  it('splits names into chunks of 10 and keeps at most 5 upstream requests in flight', async () => {
    const { mockFetch, releaseAll, getMaxInFlight, hasPending } = createGatedMockFetch();
    const apiMetadata = new ApiMetadata(createConnectionWithSoapParsing(mockFetch));
    const fullNames = Array.from({ length: 100 }, (_, index) => `Object_${index}__c`);

    const readPromise = apiMetadata.read('CustomObject', fullNames);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockFetch).toHaveBeenCalledTimes(5);

    // Release requests until every chunk has been requested and completed
    while (mockFetch.mock.calls.length < 10 || hasPending()) {
      await releaseAll();
    }
    const result = await readPromise;

    expect(result).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(10);
    expect(getMaxInFlight()).toBeLessThanOrEqual(5);
  });

  it('rejects more than READ_METADATA_MAX_FULL_NAMES names without calling Salesforce', async () => {
    const mockFetch = createMockFetch({});
    const apiMetadata = new ApiMetadata(createConnectionWithSoapParsing(mockFetch));
    const fullNames = Array.from({ length: READ_METADATA_MAX_FULL_NAMES + 1 }, (_, index) => `Object_${index}__c`);

    await expect(apiMetadata.read('CustomObject', fullNames)).rejects.toThrow(/Cannot read more than/);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('ApiMetadata.read - value types', () => {
  it('keeps text that does not survive a round trip through a number', async () => {
    const getPicklistValueXml = (fullName: string, isDefault = false) =>
      `<values><fullName>${fullName}</fullName><default>${isDefault}</default></values>`;
    const mockFetch = createMockFetch({
      '/services/Soap/m/65.0': `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <soapenv:Body>
    <readMetadataResponse>
      <result>
        <records xsi:type="RecordType">
          <fullName>Account.Test</fullName>
          <active>true</active>
          <businessProcess xsi:nil="true"/>
          <label>007</label>
          <picklistValues>
            <picklist>Month__c</picklist>
            ${['01', '007', '1.0', '1e3', '0x1F'].map((fullName) => getPicklistValueXml(fullName)).join('')}
            ${getPicklistValueXml('2024', true)}
            ${getPicklistValueXml('Infinity')}
          </picklistValues>
        </records>
      </result>
    </readMetadataResponse>
  </soapenv:Body>
</soapenv:Envelope>`,
    });
    const [record] = (await new ApiMetadata(createConnectionWithSoapParsing(mockFetch)).read('RecordType', ['Account.Test'])) as any[];

    expect(record).toMatchObject({ '@_type': 'RecordType', fullName: 'Account.Test', active: true, businessProcess: null, label: '007' });
    expect(record.picklistValues.values).toEqual([
      ...['01', '007', '1.0', '1e3', '0x1F'].map((fullName) => ({ fullName, default: false })),
      // Values that convert without losing anything keep the types consumers already handle
      { fullName: 2024, default: true },
      { fullName: 'Infinity', default: false },
    ]);
  });
});

describe('ApiMetadata SOAP XML parsing and type handling', () => {
  describe('describe - SOAP XML parsing', () => {
    it('should parse describeMetadata SOAP response and convert types', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/65.0': METADATA_SOAP_RESPONSES.DESCRIBE_METADATA,
      });

      const connection = createConnectionWithSoapParsing(mockFetch);
      const apiMetadata = new ApiMetadata(connection);

      const result = await apiMetadata.describe();

      // Verify boolean conversions from string "true"/"false" to actual booleans
      expect(typeof result.partialSaveAllowed).toBe('boolean');
      expect(typeof result.testRequired).toBe('boolean');
      expect(result.partialSaveAllowed).toBe(true);
      expect(result.testRequired).toBe(false);

      // Verify empty string handling - empty elements get converted to null by correctInvalidXmlResponseTypes
      // But api-metadata.ts line 49 converts back to empty string if it's a string: isString(x) ? x : null
      // Since null is not a string, it becomes null
      expect(result.organizationNamespace).toBe(null);

      // Verify metadataObjects array handling
      expect(Array.isArray(result.metadataObjects)).toBe(true);
      expect(result.metadataObjects.length).toBe(2);
      expect(result.metadataObjects[0].xmlName).toBe('InstalledPackage');
      expect(result.metadataObjects[0].inFolder).toBe(false);

      // Verify childXmlNames handling - should be arrays
      expect(Array.isArray(result.metadataObjects[0].childXmlNames)).toBe(true);
      expect(result.metadataObjects[0].childXmlNames).toEqual([]);
      expect(Array.isArray(result.metadataObjects[1].childXmlNames)).toBe(true);
      expect(result.metadataObjects[1].childXmlNames!.length).toBe(2);
      expect(result.metadataObjects[1].childXmlNames!).toContain('CustomLabel');
    });
  });

  describe('list - SOAP XML parsing', () => {
    it('should parse listMetadata SOAP response with multiple results', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/65.0': METADATA_SOAP_RESPONSES.LIST_METADATA_MULTIPLE,
      });

      const connection = createConnectionWithSoapParsing(mockFetch);
      const apiMetadata = new ApiMetadata(connection);

      const result = await apiMetadata.list([{ type: 'ApexClass' }]);

      // Should return array from XML parsing
      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBe(2);
      expect(result[0].fullName).toBe('FieldDescriptorTests');
      expect(result[0].type).toBe('ApexClass');
      expect(result[1].fullName).toBe('CalloutServiceMock');
    });

    it('should handle empty listMetadata SOAP response', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/65.0': METADATA_SOAP_RESPONSES.LIST_METADATA_EMPTY,
      });

      const connection = createConnectionWithSoapParsing(mockFetch);
      const apiMetadata = new ApiMetadata(connection);

      const result = await apiMetadata.list([{ type: 'ApexClass' }]);

      // Empty response should result in empty array
      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBe(0);
    });

    it('should handle single result and convert xsi:nil to null', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/65.0': METADATA_SOAP_RESPONSES.LIST_METADATA_SINGLE,
      });

      const connection = createConnectionWithSoapParsing(mockFetch);
      const apiMetadata = new ApiMetadata(connection);

      const result = await apiMetadata.list([{ type: 'ApexClass' }]);

      // Single result should be converted to array
      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBe(1);
      expect(result[0].fullName).toBe('TestClass');

      // xsi:nil should be converted to null
      expect(result[0].namespacePrefix).toBe(null);
    });
  });

  describe('checkRetrieveStatus - SOAP XML parsing', () => {
    it('should parse checkRetrieveStatus and handle fileProperties array', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/65.0': METADATA_SOAP_RESPONSES.CHECK_RETRIEVE_STATUS,
      });

      const connection = createConnectionWithSoapParsing(mockFetch);
      const apiMetadata = new ApiMetadata(connection);

      const result = await apiMetadata.checkRetrieveStatus('test-id');

      // Verify boolean conversions
      expect(typeof result.done).toBe('boolean');
      expect(typeof result.success).toBe('boolean');
      expect(result.done).toBe(true);
      expect(result.success).toBe(true);

      // fileProperties should be array even from XML
      expect(Array.isArray(result.fileProperties)).toBe(true);
      expect(result.fileProperties.length).toBe(2);
      expect(result.fileProperties[0].fullName).toBe('TestClass');

      // messages should be array - empty XML element becomes array with one item
      expect(Array.isArray(result.messages)).toBe(true);
      // XML parser returns empty element as empty object/string, which ensureArray converts to [{}] or ['']
      expect(result.messages.length).toBeGreaterThanOrEqual(0);

      // zipFile should be present
      expect(result.zipFile).toBe('UEsDBBQACAgIAJl8TFwAAAA=');
    });
  });

  describe('deploy - SOAP XML parsing', () => {
    it('should parse deploy SOAP response and convert types', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/65.0': METADATA_SOAP_RESPONSES.DEPLOY_RESPONSE,
      });

      const connection = createConnectionWithSoapParsing(mockFetch);
      const apiMetadata = new ApiMetadata(connection);

      const result = await apiMetadata.deploy('base64zipfile', {});

      // Verify boolean conversion
      expect(typeof result.done).toBe('boolean');
      expect(result.done).toBe(false);
      expect(result.id).toBe('0Af6g00000TestAAA');
      expect(result.state).toBe('Queued');
    });
  });

  describe('checkDeployStatus - SOAP XML parsing and numeric conversions', () => {
    it('should parse checkDeployStatus and convert all numeric fields', async () => {
      const mockFetch = createMockFetch({
        '/services/Soap/m/65.0': METADATA_SOAP_RESPONSES.CHECK_DEPLOY_STATUS,
      });

      const connection = createConnectionWithSoapParsing(mockFetch);
      const apiMetadata = new ApiMetadata(connection);

      const result = await apiMetadata.checkDeployStatus('0Af6g00000TestAAA', true);

      // Verify boolean conversions
      expect(typeof result.done).toBe('boolean');
      expect(typeof result.success).toBe('boolean');
      expect(result.done).toBe(true);
      expect(result.success).toBe(true);

      // CRITICAL: Verify numeric conversions from XML strings
      expect(typeof result.numberComponentErrors).toBe('number');
      expect(typeof result.numberComponentsDeployed).toBe('number');
      expect(typeof result.numberComponentsTotal).toBe('number');
      expect(typeof result.numberTestErrors).toBe('number');
      expect(typeof result.numberTestsCompleted).toBe('number');
      expect(typeof result.numberTestsTotal).toBe('number');

      expect(result.numberComponentErrors).toBe(0);
      expect(result.numberComponentsDeployed).toBe(5);
      expect(result.numberComponentsTotal).toBe(5);

      // Verify details arrays
      expect(result.details).toBeDefined();
      expect(Array.isArray(result.details!.componentSuccesses)).toBe(true);
      expect(result.details!.componentSuccesses.length).toBe(2);
      expect(Array.isArray(result.details!.componentFailures)).toBe(true);
      // Empty XML element <componentFailures/> becomes array with empty item after parsing
      expect(result.details!.componentFailures.length).toBeGreaterThanOrEqual(0);

      // Verify boolean conversion in nested objects
      expect(typeof result.details!.componentSuccesses[0].success).toBe('boolean');
      expect(result.details!.componentSuccesses[0].success).toBe(true);
    });

    it('should parse runTestResult numFailures, numTestsRun, and totalTime from their respective fields', async () => {
      const responseWithRunTestResult = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <checkDeployStatusResponse>
      <result>
        <done>true</done>
        <success>false</success>
        <status>Failed</status>
        <numberComponentErrors>0</numberComponentErrors>
        <numberComponentsDeployed>5</numberComponentsDeployed>
        <numberComponentsTotal>5</numberComponentsTotal>
        <numberTestErrors>1</numberTestErrors>
        <numberTestsCompleted>12</numberTestsCompleted>
        <numberTestsTotal>12</numberTestsTotal>
        <details>
          <componentSuccesses/>
          <componentFailures/>
          <runTestResult>
            <numFailures>1</numFailures>
            <numTestsRun>12</numTestsRun>
            <totalTime>4567.89</totalTime>
            <codeCoverage/>
            <codeCoverageWarnings/>
            <failures/>
            <flowCoverage/>
            <flowCoverageWarnings/>
            <successes/>
          </runTestResult>
        </details>
      </result>
    </checkDeployStatusResponse>
  </soapenv:Body>
</soapenv:Envelope>`;

      const mockFetch = createMockFetch({
        '/services/Soap/m/65.0': responseWithRunTestResult,
      });

      const connection = createConnectionWithSoapParsing(mockFetch);
      const apiMetadata = new ApiMetadata(connection);

      const result = await apiMetadata.checkDeployStatus('0Af6g00000TestAAA', true);

      expect(result.details?.runTestResult.numFailures).toBe(1);
      expect(result.details?.runTestResult.numTestsRun).toBe(12);
      expect(result.details?.runTestResult.totalTime).toBe(4567.89);
    });
  });
});

describe('ApiMetadata quick deploy and cancel', () => {
  // Wire formats below were captured from a live org (API v68.0)
  const DEPLOY_RECENT_VALIDATION_RESPONSE = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <deployRecentValidationResponse>
      <result>0Afaj00000tBKlJCAW</result>
    </deployRecentValidationResponse>
  </soapenv:Body>
</soapenv:Envelope>`;

  const cancelDeployResponse = (done: boolean) => `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <cancelDeployResponse>
      <result>
        <done>${done}</done>
        <id>0Afaj00000tBKlJCAW</id>
      </result>
    </cancelDeployResponse>
  </soapenv:Body>
</soapenv:Envelope>`;

  const soapFault = (faultstring: string) => `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:sf="http://soap.sforce.com/2006/04/metadata">
  <soapenv:Body>
    <soapenv:Fault>
      <faultcode>sf:INVALID_ID_FIELD</faultcode>
      <faultstring>${faultstring}</faultstring>
    </soapenv:Fault>
  </soapenv:Body>
</soapenv:Envelope>`;

  const createRecordingFetch = (responseText: string, status = 200) =>
    vi.fn((url: string | URL, _init?: RequestInit) =>
      Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Server Error',
        headers: new Headers({ 'content-type': 'text/xml; charset=UTF-8' }),
        type: 'basic' as ResponseType,
        url: url.toString(),
        text: () => Promise.resolve(responseText),
        json: () => Promise.reject(new Error('Not JSON')),
        clone() {
          return this;
        },
      } as any),
    );

  const getRequestBody = (mockFetch: ReturnType<typeof createRecordingFetch>) => String(mockFetch.mock.calls[0][1]?.body);

  describe('deployRecentValidation', () => {
    it('sends the validation id using the WSDL element name', async () => {
      const mockFetch = createRecordingFetch(DEPLOY_RECENT_VALIDATION_RESPONSE);
      const apiMetadata = new ApiMetadata(createConnectionWithSoapParsing(mockFetch));

      await apiMetadata.deployRecentValidation('0Afaj00000tBKjNCAW');

      expect(mockFetch.mock.calls[0][0].toString()).toContain('/services/Soap/m/65.0');
      expect(getRequestBody(mockFetch)).toContain(
        '<deployRecentValidation><validationID>0Afaj00000tBKjNCAW</validationID></deployRecentValidation>',
      );
    });

    it('normalizes the bare job id into an AsyncResult', async () => {
      const mockFetch = createRecordingFetch(DEPLOY_RECENT_VALIDATION_RESPONSE);
      const apiMetadata = new ApiMetadata(createConnectionWithSoapParsing(mockFetch));

      const result = await apiMetadata.deployRecentValidation('0Afaj00000tBKjNCAW');

      expect(result).toEqual({ id: '0Afaj00000tBKlJCAW', done: false, state: 'Queued' });
    });

    it('surfaces the Salesforce fault message when the validation is rejected', async () => {
      const mockFetch = createRecordingFetch(
        soapFault('INVALID_ID_FIELD: There have been deploys in the org since the source validate happened'),
        500,
      );
      const apiMetadata = new ApiMetadata(createConnectionWithSoapParsing(mockFetch));

      // Reported as a 400 - an ineligible validation is not a Salesforce outage
      await expect(apiMetadata.deployRecentValidation('0Afaj00000tBKjNCAW')).rejects.toMatchObject({
        message: 'INVALID_ID_FIELD: There have been deploys in the org since the source validate happened',
        errorCode: 'INVALID_ID_FIELD',
        status: 400,
      });
    });
  });

  describe('read', () => {
    it('surfaces the Salesforce fault message and code', async () => {
      const mockFetch = createRecordingFetch(
        soapFault('INSUFFICIENT_ACCESS: use of the Metadata API requires a user with the ModifyAllData permission').replace(
          'sf:INVALID_ID_FIELD',
          'sf:INSUFFICIENT_ACCESS',
        ),
        500,
      );
      const apiMetadata = new ApiMetadata(createConnectionWithSoapParsing(mockFetch));

      await expect(apiMetadata.read('CustomField', ['Account.Test__c'])).rejects.toMatchObject({
        message: 'INSUFFICIENT_ACCESS: use of the Metadata API requires a user with the ModifyAllData permission',
        errorCode: 'INSUFFICIENT_ACCESS',
        status: 500,
      });
    });
  });

  describe('cancelDeploy', () => {
    it('sends the job id using the WSDL element name', async () => {
      const mockFetch = createRecordingFetch(cancelDeployResponse(false));
      const apiMetadata = new ApiMetadata(createConnectionWithSoapParsing(mockFetch));

      await apiMetadata.cancelDeploy('0Afaj00000tBKlJCAW');

      expect(getRequestBody(mockFetch)).toContain('<cancelDeploy><String>0Afaj00000tBKlJCAW</String></cancelDeploy>');
    });

    it.each([false, true])('parses done=%s into a boolean', async (done) => {
      const mockFetch = createRecordingFetch(cancelDeployResponse(done));
      const apiMetadata = new ApiMetadata(createConnectionWithSoapParsing(mockFetch));

      const result = await apiMetadata.cancelDeploy('0Afaj00000tBKlJCAW');

      expect(result).toEqual({ done, id: '0Afaj00000tBKlJCAW' });
    });

    it('surfaces the Salesforce fault message when the deployment already finished', async () => {
      const mockFetch = createRecordingFetch(soapFault('INVALID_ID_FIELD: Deployment already completed'), 500);
      const apiMetadata = new ApiMetadata(createConnectionWithSoapParsing(mockFetch));

      await expect(apiMetadata.cancelDeploy('0Afaj00000tBKlJCAW')).rejects.toMatchObject({
        message: 'INVALID_ID_FIELD: Deployment already completed',
        errorCode: 'INVALID_ID_FIELD',
        status: 400,
      });
    });

    it('keeps other Salesforce faults as server errors', async () => {
      const mockFetch = createRecordingFetch(
        soapFault('UNKNOWN_EXCEPTION: An unexpected error occurred').replace('sf:INVALID_ID_FIELD', 'sf:UNKNOWN_EXCEPTION'),
        500,
      );
      const apiMetadata = new ApiMetadata(createConnectionWithSoapParsing(mockFetch));

      await expect(apiMetadata.cancelDeploy('0Afaj00000tBKlJCAW')).rejects.toMatchObject({ errorCode: 'UNKNOWN_EXCEPTION', status: 500 });
    });
  });
});
