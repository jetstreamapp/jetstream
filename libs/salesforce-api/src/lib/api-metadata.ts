// eslint-disable-next-line @nx/enforce-module-boundaries
import { READ_METADATA_MAX_FULL_NAMES, type DeployOptions, type ListMetadataRequest, type ReadMetadataRequest } from '@jetstream/api-types';
import {
  arrayBufferToBase64,
  createConcurrencyLimiter,
  ensureArray,
  splitArrayToMaxSize,
  uint8ArrayToBase64,
} from '@jetstream/shared/utils';
import {
  AsyncResult,
  CancelDeployResult,
  DeployResult,
  DescribeMetadataResult,
  FileProperties,
  MetadataInfo,
  RetrieveRequest,
  RetrieveResult,
} from '@jetstream/types';
import { parse } from '@jetstreamapp/simple-xml';
import JSZip from 'jszip';
import isObject from 'lodash/isObject';
import isString from 'lodash/isString';
import { ApiRequestError, CALLOUT_ADAPTER_PARSE_OPTIONS } from './callout-adapter';
import { ApiConnection } from './connection';
import { SoapResponse } from './types';
import {
  SalesforceApi,
  correctDeployMetadataResultTypes,
  correctInvalidArrayXmlResponseTypes,
  correctInvalidXmlResponseTypes,
} from './utils';

/** Salesforce readMetadata accepts at most 10 full names per call */
const READ_METADATA_CHUNK_SIZE = 10;
/** How many readMetadata chunks are requested from Salesforce at once for a single read() call */
const READ_METADATA_MAX_CONCURRENT_REQUESTS = 5;

/**
 * Salesforce answers every SOAP fault with HTTP 500. For quick deploy and cancel, `INVALID_ID_FIELD` is an expected
 * rejection (the validation is no longer eligible, the deployment already finished), so it is reported as a 400
 * rather than looking like a Salesforce outage.
 */
function asRejectedRequestError(ex: unknown): unknown {
  if (ex instanceof ApiRequestError && ex.errorCode === 'INVALID_ID_FIELD') {
    return new ApiRequestError(ex.message, new Response(null, { status: 400, statusText: 'Bad Request' }), ex.errorCode);
  }
  return ex;
}

/**
 * Metadata records hold user-defined identifiers (picklist values, labels), so text is only converted to a number when
 * converting it back yields the same text. The parser's own coercion turns `01` into `1` and `1.0` into `1`.
 */
function parseMetadataXml<T>(xml: string): T {
  return coerceLosslessValues(parse(xml, { ...CALLOUT_ADAPTER_PARSE_OPTIONS, parseTagValue: false })) as T;
}

function coerceLosslessValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(coerceLosslessValues);
  }
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, childValue]) => [
        key,
        // Attributes are never coerced by the parser, `@_nil` is compared as a string
        key.startsWith(CALLOUT_ADAPTER_PARSE_OPTIONS.attributeNamePrefix) ? childValue : coerceLosslessValues(childValue),
      ]),
    );
  }
  if (value === 'true' || value === 'false') {
    return value === 'true';
  }
  const numericValue = Number(value);
  return Number.isFinite(numericValue) && String(numericValue) === value ? numericValue : value;
}

export class ApiMetadata extends SalesforceApi {
  constructor(connection: ApiConnection) {
    super(connection);
  }

  async describe(): Promise<DescribeMetadataResult> {
    // for some types, if folder is null then no data will be returned
    return this.apiRequest<{
      Envelope: {
        Body: {
          describeMetadataResponse: {
            result: DescribeMetadataResult;
          };
        };
      };
    }>(
      this.prepareSoapRequestOptions({
        type: 'METADATA',
        body: {
          describeMetadata: { asOfVersion: this.apiVersion },
        },
      }),
    )
      .then((response) => correctInvalidXmlResponseTypes(response.Envelope.Body.describeMetadataResponse.result))
      .then((response) => {
        response.organizationNamespace =
          isString(response.organizationNamespace) && response.organizationNamespace ? response.organizationNamespace : null;
        response.partialSaveAllowed = correctInvalidXmlResponseTypes(response.partialSaveAllowed);
        response.testRequired = correctInvalidXmlResponseTypes(response.testRequired);
        response.metadataObjects = correctInvalidArrayXmlResponseTypes(response.metadataObjects).map((item) => {
          item.childXmlNames = ensureArray(item.childXmlNames || []);
          item = correctInvalidXmlResponseTypes(item);
          return item;
        });
        response.partialSaveAllowed = correctInvalidXmlResponseTypes(response.partialSaveAllowed);
        response.testRequired = correctInvalidXmlResponseTypes(response.testRequired);
        return response;
      });
  }

  async list(types: ListMetadataRequest['types']): Promise<FileProperties[]> {
    return this.apiRequest<SoapResponse<'listMetadataResponse', FileProperties[]>>(
      this.prepareSoapRequestOptions({
        type: 'METADATA',
        body: {
          listMetadata: {
            // for some types, if folder is null then no data will be returned
            queries: types.map(({ type, folder }) => (folder ? { type, folder } : { type })),
            asOfVersion: this.apiVersion,
          },
        },
      }),
    ).then((response) => correctInvalidArrayXmlResponseTypes(response.Envelope.Body.listMetadataResponse?.result || []));
  }

  /**
   * Read metadata in chunks of 10 (the Salesforce per-call limit) with a bounded number of chunks in
   * flight at once, so a large name list cannot fan out into an unbounded burst of upstream requests.
   */
  async read(type: string, fullNames: ReadMetadataRequest['fullNames']): Promise<MetadataInfo[]> {
    if (fullNames.length > READ_METADATA_MAX_FULL_NAMES) {
      throw new Error(`Cannot read more than ${READ_METADATA_MAX_FULL_NAMES} metadata records at a time`);
    }
    const limitConcurrency = createConcurrencyLimiter(READ_METADATA_MAX_CONCURRENT_REQUESTS);
    return (
      await Promise.all(
        splitArrayToMaxSize(fullNames, READ_METADATA_CHUNK_SIZE).map((fullNamesChunk) =>
          limitConcurrency(() =>
            this.apiRequest<string>({
              ...this.prepareSoapRequestOptions({
                type: 'METADATA',
                body: {
                  readMetadata: {
                    type,
                    fullNames: fullNamesChunk,
                  },
                },
              }),
              outputType: 'text',
            }).then((xml) => {
              const response = parseMetadataXml<SoapResponse<'readMetadataResponse', { records: MetadataInfo[] }>>(xml);
              return correctInvalidArrayXmlResponseTypes(response.Envelope.Body.readMetadataResponse?.result.records || []);
            }),
          ),
        ),
      )
    ).flat();
  }

  /**
   * When provided with all the data, build a file and convert to base64 for deployment
   */
  async deployMetadata(metadata: { fullFilename: string; content: string }[], options: DeployOptions): Promise<AsyncResult> {
    const zip = new JSZip();
    metadata.forEach((item) => zip.file(item.fullFilename, item.content));
    return this.deploy(await zip.generateAsync({ type: 'base64' }), options);
  }

  /**
   * Deploy metadata
   * Zip should be an array buffer or base64 encoded string
   */
  async deploy(body: ArrayBuffer | Uint8Array | string, options: DeployOptions): Promise<AsyncResult> {
    let ZipFile: string;
    if (body instanceof Uint8Array) {
      ZipFile = uint8ArrayToBase64(body);
    } else if (body instanceof ArrayBuffer) {
      ZipFile = arrayBufferToBase64(body);
    } else if (isString(body)) {
      ZipFile = body;
    } else {
      throw new Error(`Invalid body type ${typeof body}`);
    }
    return this.apiRequest<SoapResponse<'deployResponse', AsyncResult>>(
      this.prepareSoapRequestOptions({
        type: 'METADATA',
        body: {
          deploy: {
            ZipFile,
            DeployOptions: options,
          },
        },
      }),
    )
      .then((result) => result.Envelope.Body.deployResponse.result)
      .then(correctInvalidXmlResponseTypes);
  }

  async checkDeployStatus(jobId: string, includeDetails = false): Promise<DeployResult> {
    return this.apiRequest<SoapResponse<'checkDeployStatusResponse', DeployResult>>(
      this.prepareSoapRequestOptions({
        type: 'METADATA',
        body: {
          checkDeployStatus: {
            asyncProcessId: jobId,
            includeDetails,
          },
        },
      }),
    )
      .then((result) => result.Envelope.Body.checkDeployStatusResponse.result)
      .then(correctDeployMetadataResultTypes);
  }

  /**
   * Quick deploy a check-only validation that succeeded within the last 10 days.
   * Unlike `deploy()`, Salesforce responds with a bare job id rather than an AsyncResult, so it is normalized here.
   */
  async deployRecentValidation(validationId: string): Promise<AsyncResult> {
    return this.apiRequest<SoapResponse<'deployRecentValidationResponse', string>>(
      this.prepareSoapRequestOptions({
        type: 'METADATA',
        body: {
          deployRecentValidation: { validationID: validationId },
        },
      }),
    )
      .then((result): AsyncResult => ({ id: result.Envelope.Body.deployRecentValidationResponse.result, done: false, state: 'Queued' }))
      .catch((ex) => {
        throw asRejectedRequestError(ex);
      });
  }

  /**
   * Request cancellation of a queued or in-progress deployment.
   * A queued job is canceled immediately (`done: true`), an in-progress job moves to `Canceling` and must be polled until done.
   */
  async cancelDeploy(jobId: string): Promise<CancelDeployResult> {
    return this.apiRequest<SoapResponse<'cancelDeployResponse', CancelDeployResult>>(
      this.prepareSoapRequestOptions({
        type: 'METADATA',
        body: {
          // The WSDL names this element `String`
          cancelDeploy: { String: jobId },
        },
      }),
    )
      .then((result) => result.Envelope.Body.cancelDeployResponse.result)
      .then(correctInvalidXmlResponseTypes)
      .catch((ex) => {
        throw asRejectedRequestError(ex);
      });
  }

  async retrieve(request: RetrieveRequest) {
    return this.apiRequest<SoapResponse<'retrieveResponse', AsyncResult>>(
      this.prepareSoapRequestOptions({
        type: 'METADATA',
        body: {
          retrieve: { request },
        },
      }),
    )
      .then((results) => {
        return results;
      })
      .then((result) => correctInvalidXmlResponseTypes(result.Envelope.Body.retrieveResponse.result));
  }

  async checkRetrieveStatus(asyncProcessId: string) {
    return this.apiRequest<SoapResponse<'checkRetrieveStatusResponse', RetrieveResult>>(
      this.prepareSoapRequestOptions({
        type: 'METADATA',
        body: {
          checkRetrieveStatus: { asyncProcessId },
        },
      }),
    )
      .then((result) => result.Envelope.Body.checkRetrieveStatusResponse.result)
      .then((results) => {
        results.fileProperties = ensureArray(results.fileProperties);
        results.messages = ensureArray(results.messages);
        return correctInvalidXmlResponseTypes(results);
      });
  }
}
