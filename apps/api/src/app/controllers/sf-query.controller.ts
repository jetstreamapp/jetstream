import { getLogger } from '@jetstream/api-config';
import { BooleanQueryParamSchema, QueryLocatorUrlSchema } from '@jetstream/api-types';
import { ConditionalResponse, parseApiUsage, parseIfModifiedSince } from '@jetstream/salesforce-api';
import { HTTP } from '@jetstream/shared/constants';
import { z } from 'zod';
import { Response } from '../types/route.types';
import { UserFacingError } from '../utils/error-handler';
import { sendJson } from '../utils/response.handlers';
import { createRoute, RouteValidator } from '../utils/route.utils';

export const routeDefinition = {
  describe: {
    controllerFn: () => describe,
    responseType: z.any(),
    validators: {
      query: z.object({ isTooling: BooleanQueryParamSchema }),
    } satisfies RouteValidator,
  },
  describeSObject: {
    controllerFn: () => describeSObject,
    responseType: z.any(),
    validators: {
      query: z.object({ isTooling: BooleanQueryParamSchema }),
      params: z.object({ sobject: z.string().min(1).max(255) }),
    } satisfies RouteValidator,
  },
  query: {
    controllerFn: () => query,
    responseType: z.any(),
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
    responseType: z.any(),
    validators: {
      query: z.object({
        nextRecordsUrl: QueryLocatorUrlSchema,
      }),
    } satisfies RouteValidator,
  },
};

/**
 * Sends a describe result. An unchanged describe is still a 200 with the outcome in the body, because a deferred response
 * has already sent its status and headers.
 */
function sendConditionalResponse(
  res: Response,
  result: ConditionalResponse<unknown>,
  { isTooling, ifModifiedSince }: { isTooling?: boolean; ifModifiedSince?: string },
) {
  const { notModified, limitInfo } = result;
  if (ifModifiedSince) {
    getLogger().info({ notModified, isTooling: !!isTooling, ...parseApiUsage(limitInfo) }, '[DESCRIBE][CONDITIONAL]');
  }
  if (result.notModified) {
    sendJson(res, {}, 200, { notModified: true });
    return;
  }
  sendJson(res, result.data, 200, { lastModified: result.lastModified });
}

const describe = createRoute(routeDefinition.describe.validators, async ({ query, jetstreamConn }, req, res, next) => {
  try {
    const isTooling = query.isTooling;
    const ifModifiedSince = parseIfModifiedSince(req.get(HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE));
    const result = await jetstreamConn.sobject.describeIfModified(isTooling, ifModifiedSince);
    sendConditionalResponse(res, result, { isTooling, ifModifiedSince });
  } catch (ex) {
    next(new UserFacingError(ex));
  }
});

const describeSObject = createRoute(
  routeDefinition.describeSObject.validators,
  async ({ params, query, jetstreamConn }, req, res, next) => {
    try {
      const isTooling = query.isTooling;
      const ifModifiedSince = parseIfModifiedSince(req.get(HTTP.HEADERS.X_SFDC_IF_MODIFIED_SINCE));
      const result = await jetstreamConn.sobject.describeSobjectIfModified(params.sobject, isTooling, ifModifiedSince);
      sendConditionalResponse(res, result, { isTooling, ifModifiedSince });
    } catch (ex) {
      next(new UserFacingError(ex));
    }
  },
);

const query = createRoute(routeDefinition.query.validators, async ({ body, query, jetstreamConn }, _, res, next) => {
  try {
    const isTooling = query.isTooling;
    const includeDeletedRecords = query.includeDeletedRecords;
    const useCompositeApi = query.useCompositeApi;
    const soql = body.query;

    const results = useCompositeApi
      ? await jetstreamConn.query.queryComposite(soql, isTooling, includeDeletedRecords)
      : await jetstreamConn.query.query(soql, isTooling, includeDeletedRecords);

    sendJson(res, results);
  } catch (ex) {
    next(new UserFacingError(ex));
  }
});

const queryMore = createRoute(routeDefinition.queryMore.validators, async ({ query, jetstreamConn }, _, res, next) => {
  try {
    const nextRecordsUrl = query.nextRecordsUrl as string;

    const results = await jetstreamConn.query.queryMore(nextRecordsUrl);

    sendJson(res, results);
  } catch (ex) {
    next(new UserFacingError(ex));
  }
});
