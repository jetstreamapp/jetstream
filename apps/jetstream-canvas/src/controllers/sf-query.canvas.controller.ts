import { BooleanQueryParamSchema, QueryLocatorUrlSchema } from '@jetstream/api-types';
import { ConditionalResponse, parseIfModifiedSince } from '@jetstream/salesforce-api';
import { HTTP } from '@jetstream/shared/constants';
import { z } from 'zod';
import { createRoute, handleErrorResponse, handleJsonResponse, RouteValidator } from './route.utils';

export const routeDefinition = {
  describe: {
    controllerFn: () => describe,
    validators: {
      query: z.object({ isTooling: BooleanQueryParamSchema }),
    } satisfies RouteValidator,
  },
  describeSObject: {
    controllerFn: () => describeSObject,
    validators: {
      query: z.object({ isTooling: BooleanQueryParamSchema }),
      params: z.object({ sobject: z.string().min(1).max(255) }),
    } satisfies RouteValidator,
  },
  query: {
    controllerFn: () => query,
    validators: {
      body: z.object({ query: z.string().min(1) }),
      query: z.object({
        isTooling: BooleanQueryParamSchema,
        includeDeletedRecords: BooleanQueryParamSchema,
        useCompositeApi: BooleanQueryParamSchema,
      }),
    } satisfies RouteValidator,
  },
  queryMore: {
    controllerFn: () => queryMore,
    validators: {
      query: z.object({
        nextRecordsUrl: QueryLocatorUrlSchema,
      }),
    } satisfies RouteValidator,
  },
};

function getIfModifiedSince(request: Request) {
  return parseIfModifiedSince(request.headers.get(HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE));
}

/** An unchanged describe is still a 200, matching the web API, where a deferred response cannot change its status */
function handleConditionalResponse(result: ConditionalResponse<unknown>) {
  return result.notModified
    ? handleJsonResponse({}, {}, { notModified: true })
    : handleJsonResponse(result.data, {}, { lastModified: result.lastModified });
}

const describe = createRoute(routeDefinition.describe.validators, async ({ query, jetstreamConn }, { request }) => {
  try {
    const isTooling = query.isTooling;
    const result = await jetstreamConn!.sobject.describeIfModified(isTooling, getIfModifiedSince(request));
    return handleConditionalResponse(result);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

const describeSObject = createRoute(routeDefinition.describeSObject.validators, async ({ params, query, jetstreamConn }, { request }) => {
  try {
    const isTooling = query.isTooling;
    const result = await jetstreamConn!.sobject.describeSobjectIfModified(params.sobject, isTooling, getIfModifiedSince(request));
    return handleConditionalResponse(result);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

const query = createRoute(routeDefinition.query.validators, async ({ body, query, jetstreamConn }, _req) => {
  try {
    const isTooling = query.isTooling;
    const includeDeletedRecords = query.includeDeletedRecords;
    const useCompositeApi = query.useCompositeApi;
    const soql = body.query;

    const results = useCompositeApi
      ? await jetstreamConn!.query.queryComposite(soql, isTooling, includeDeletedRecords)
      : await jetstreamConn!.query.query(soql, isTooling, includeDeletedRecords);

    return handleJsonResponse(results);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

const queryMore = createRoute(routeDefinition.queryMore.validators, async ({ query, jetstreamConn }, _req) => {
  try {
    const nextRecordsUrl = query.nextRecordsUrl as string;

    const results = await jetstreamConn!.query.queryMore(nextRecordsUrl);

    return handleJsonResponse(results);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});
