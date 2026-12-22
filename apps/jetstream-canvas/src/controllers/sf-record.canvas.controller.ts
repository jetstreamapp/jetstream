import { BooleanQueryParamSchema, RecordOperationRequestSchema, SalesforceApiRequestSchema } from '@jetstream/api-types';
import { HTTP } from '@jetstream/shared/constants';
import { z } from 'zod';
import { createRoute, handleErrorResponse, handleJsonResponse, RouteValidator } from './route.utils';

export const routeDefinition = {
  binaryUpload: {
    controllerFn: () => binaryUpload,
    validators: {
      skipBodyParsing: true,
      body: z.any(),
      query: z.object({
        url: z.string(),
        method: SalesforceApiRequestSchema.shape.method,
        isTooling: z.coerce.boolean().optional().default(false),
        assignmentRuleId: z.string().optional().default('FALSE'),
        bypassDuplicateRules: BooleanQueryParamSchema,
      }),
    } satisfies RouteValidator,
  },
  recordOperation: {
    controllerFn: () => recordOperation,
    validators: {
      params: z.object({
        sobject: z.string(),
        operation: z.enum(['retrieve', 'create', 'update', 'upsert', 'delete', 'undelete']),
      }),
      body: RecordOperationRequestSchema,
      query: z.object({
        externalId: z.string().nullish(),
        allOrNone: BooleanQueryParamSchema,
        bypassDuplicateRules: BooleanQueryParamSchema,
      }),
    } satisfies RouteValidator,
  },
};

const binaryUpload = createRoute(routeDefinition.binaryUpload.validators, async ({ query, jetstreamConn }, req) => {
  try {
    const { assignmentRuleId, bypassDuplicateRules, isTooling, method, url } = query;
    // Buffered because Firefox does not support reading or sending a request body as a stream
    const body = await req.request.arrayBuffer();

    const contentType = req.request.headers.get('content-type');
    if (!contentType?.startsWith('multipart/form-data')) {
      return handleErrorResponse(new Error('Expected multipart/form-data'));
    }
    if (!body.byteLength) {
      return handleErrorResponse(new Error('Missing request body'));
    }

    // Proxy request to Salesforce
    const results = await jetstreamConn!.request.manualRequest(
      {
        method,
        url,
        body,
        headers: {
          [HTTP.HEADERS.CONTENT_TYPE]: contentType,
          // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/headers_autoassign.htm
          // default is true
          [HTTP.HEADERS.SFORCE_AUTO_ASSIGN]: assignmentRuleId || 'FALSE',
          ...(bypassDuplicateRules ? { [HTTP.HEADERS.SFORCE_DUPLICATE_RULE]: 'allowSave=true' } : {}),
        },
        isTooling,
        rawBody: true,
      },
      'json',
      true,
    );

    return handleJsonResponse(results);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

const recordOperation = createRoute(routeDefinition.recordOperation.validators, async ({ body, params, query, jetstreamConn }, _req) => {
  try {
    const { sobject, operation } = params;
    const { allOrNone, bypassDuplicateRules, externalId } = query;
    // ids and records can be one or an array
    const { ids, records } = body;

    const results = await jetstreamConn!.sobject.recordOperation({
      sobject,
      operation,
      externalId,
      records,
      allOrNone,
      bypassDuplicateRules,
      ids,
      //  isTooling,
    });

    return handleJsonResponse(results);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});
