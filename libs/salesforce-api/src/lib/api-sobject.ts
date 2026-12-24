import { HTTP } from '@jetstream/shared/constants';
import {
  CompositeResponse,
  DescribeGlobalResult,
  DescribeSObjectResult,
  Maybe,
  OperationReturnType,
  RecordResult,
  SalesforceRecord,
  SobjectOperation,
} from '@jetstream/types';
import { ApiConnection } from './connection';
import { ConditionalResponse, SoapResponse } from './types';
import { correctRecordResultSoapXmlResponse, SalesforceApi } from './utils';

export class ApiSObject extends SalesforceApi {
  constructor(connection: ApiConnection) {
    super(connection);
  }

  async describe(isTooling = false): Promise<DescribeGlobalResult> {
    const url = this.getRestApiUrl('/sobjects', isTooling);
    return this.apiRequest<DescribeGlobalResult>({ sessionInfo: this.sessionInfo, url });
  }

  async describeSobject(sobject: string, isTooling = false): Promise<DescribeSObjectResult> {
    const url = this.getRestApiUrl(`/sobjects/${sobject}/describe`, isTooling);
    return this.apiRequest<DescribeSObjectResult>({ sessionInfo: this.sessionInfo, url });
  }

  /** Same as `describe`, but skips the response body when nothing changed since `ifModifiedSince` */
  async describeIfModified(isTooling = false, ifModifiedSince?: string): Promise<ConditionalResponse<DescribeGlobalResult>> {
    return this.getIfModified(this.getRestApiUrl('/sobjects', isTooling), ifModifiedSince);
  }

  /** Same as `describeSobject`, but skips the response body when nothing changed since `ifModifiedSince` */
  async describeSobjectIfModified(
    sobject: string,
    isTooling = false,
    ifModifiedSince?: string,
  ): Promise<ConditionalResponse<DescribeSObjectResult>> {
    return this.getIfModified(this.getRestApiUrl(`/sobjects/${sobject}/describe`, isTooling), ifModifiedSince);
  }

  /** `ifModifiedSince` must be the `lastModified` of an earlier response. Salesforce ignores dates in the future. */
  private getIfModified<T>(url: string, ifModifiedSince?: string): Promise<ConditionalResponse<T>> {
    return this.apiRequest<ConditionalResponse<T>>({
      sessionInfo: this.sessionInfo,
      url,
      headers: ifModifiedSince ? { [HTTP.HEADERS.IF_MODIFIED_SINCE]: ifModifiedSince } : undefined,
      outputType: 'conditionalJson',
    });
  }

  async recordOperation<O extends SobjectOperation>({
    sobject,
    operation,
    externalId,
    allOrNone = true,
    isTooling = false,
    bypassDuplicateRules = false,
    ids,
    records,
  }: {
    sobject: string;
    operation: 'retrieve' | 'create' | 'update' | 'upsert' | 'delete' | 'undelete';
    externalId?: Maybe<string>;
    allOrNone?: Maybe<boolean>;
    ids?: Maybe<string | string[]>;
    isTooling?: Maybe<boolean>;
    /**
     * Save records that a duplicate rule flags with an alert ("Use one of these records?") instead of failing them.
     * Rules whose action is Block still reject the record. Only applies to create, update and upsert.
     */
    bypassDuplicateRules?: Maybe<boolean>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    records?: Maybe<any | any[]>;
  }): Promise<OperationReturnType<O>> {
    let operationPromise: Promise<OperationReturnType<O>> | undefined;

    if (ids) {
      ids = Array.isArray(ids) ? ids : [ids];
    }
    if (records) {
      records = Array.isArray(records) ? records : [records];
    }

    // POST https://MyDomainName.my.salesforce.com/services/data/v60.0/composite/sobjects/
    const BASE_URL = this.getRestApiUrl('/composite', isTooling);
    // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/headers_duplicaterules.htm
    const writeHeaders = bypassDuplicateRules ? { [HTTP.HEADERS.SFORCE_DUPLICATE_RULE]: 'allowSave=true' } : undefined;

    switch (operation) {
      case 'retrieve': {
        if (!Array.isArray(ids)) {
          throw new Error(`The ids property must be included`);
        }

        // Returns an array of records
        operationPromise = this.apiRequest<CompositeResponse<SalesforceRecord>>({
          method: 'POST',
          sessionInfo: this.sessionInfo,
          url: BASE_URL,
          body: {
            allOrNone,
            compositeRequest: ids
              .map((id) => this.getRestApiUrl(`/sobjects/${sobject}/${id}`, isTooling))
              .map((url, i) => ({ method: 'GET', url, referenceId: `${i}` })),
          },
        }).then((response) => {
          return response.compositeResponse.map((item) => item.body); //
        });

        break;
      }
      case 'create': {
        if (!Array.isArray(records)) {
          throw new Error(`The records property must be included`);
        }

        // FIXME: there was a case where "clone record" included a related field (Parent) and caused this to fail
        // Returns RecordResult[]
        operationPromise = this.apiRequest({
          method: 'POST',
          sessionInfo: this.sessionInfo,
          url: `${BASE_URL}/sobjects`, // VALIDATE URL
          headers: writeHeaders,
          body: {
            allOrNone,
            records: records.map((record) => ({ ...record, attributes: { type: sobject }, Id: undefined })),
          },
        });
        break;
      }
      case 'update': {
        if (!Array.isArray(records)) {
          throw new Error(`The records property must be included`);
        }

        // Returns RecordResult[]
        operationPromise = this.apiRequest({
          method: 'PATCH',
          sessionInfo: this.sessionInfo,
          url: `${BASE_URL}/sobjects`, // VALIDATE URL
          headers: writeHeaders,
          body: {
            allOrNone,
            records: records.map((record) => ({ ...record, attributes: { type: sobject }, Id: record.Id })),
          },
        });

        break;
      }
      case 'upsert': {
        if (!Array.isArray(records) || !externalId) {
          throw new Error(`The records and external id properties must be included`);
        }

        // Returns RecordResult[]
        operationPromise = this.apiRequest({
          method: 'PATCH',
          sessionInfo: this.sessionInfo,
          url: `${BASE_URL}/sobjects/${sobject}/${externalId}`,
          headers: writeHeaders,
          body: {
            allOrNone,
            records: records.map((record) => ({ ...record, attributes: { type: sobject } })),
          },
        });
        break;
      }
      case 'delete': {
        if (!Array.isArray(ids)) {
          throw new Error(`The ids property must be included`);
        }

        // Collection deletes default to partial success on Salesforce's side, so allOrNone must be sent explicitly
        const deleteParams = new URLSearchParams({ ids: ids.join(','), allOrNone: String(!!allOrNone) });

        // Returns RecordResult[]
        operationPromise = this.apiRequest({
          method: 'DELETE',
          sessionInfo: this.sessionInfo,
          url: `${BASE_URL}/sobjects?${deleteParams.toString()}`,
        });

        break;
      }
      case 'undelete': {
        if (!Array.isArray(ids)) {
          throw new Error(`The ids property must be included`);
        }
        operationPromise = this.apiRequest<SoapResponse<'undeleteResponse', RecordResult[]>>(
          this.prepareSoapRequestOptions({
            type: 'PARTNER',
            header: {
              AllOrNoneHeader: { allOrNone: allOrNone ? 'true' : 'false' },
            },
            body: { undelete: { ids } },
          }),
        ).then((response) => {
          return correctRecordResultSoapXmlResponse(response.Envelope.Body.undeleteResponse.result);
        });
        break;
      }
      default:
        throw new Error(`The operation ${operation} is not valid`);
    }

    if (!operationPromise) {
      throw new Error('operationPromise is undefined');
    }

    return await operationPromise.then((response) => {
      return response.map((item) => {
        // Some error responses are of some random type (e.x. invalid id in retrieve)
        // Convert to normalized error format
        // ex: [[{"errorCode": "NOT_FOUND", "message": "The requested resource does not exist"}]]
        if (Array.isArray(item) && item.length > 0 && 'errorCode' in item[0] && 'message' in item[0]) {
          return {
            errors: item.map((error) => ({
              fields: [],
              message: error.message,
              statusCode: error.errorCode,
            })),
            success: false,
          };
        }
        return item;
      });
    });
  }
}
