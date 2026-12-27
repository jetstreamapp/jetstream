import { BooleanQueryParamSchema, CreateQueryJobRequestSchema, SalesforceIdSchema } from '@jetstream/api-types';
import { HTTP } from '@jetstream/shared/constants';
import { ensureBoolean } from '@jetstream/shared/utils';
import { ReadableStream as NodeReadableStream, TextEncoderStream as NodeTextEncoderStream } from 'node:stream/web';
import { z } from 'zod';
import { UserFacingError } from '../utils/error-handler';
import { pipeWebStreamToResponse, sendJson } from '../utils/response.handlers';
import { createRoute, RouteValidator } from '../utils/route.utils';

export const routeDefinition = {
  createJob: {
    controllerFn: () => createJob,
    responseType: z.any(),
    validators: {
      body: CreateQueryJobRequestSchema,
    } satisfies RouteValidator,
  },
  getJobs: {
    controllerFn: () => getJobs,
    responseType: z.any(),
    validators: {
      query: z.object({
        isPkChunkingEnabled: BooleanQueryParamSchema,
        jobType: z.enum(['Classic', 'V2Query', 'V2Ingest']).nullish(),
        concurrencyMode: z.enum(['parallel']).nullish(),
        queryLocator: z.string().nullish(),
      }),
    } satisfies RouteValidator,
  },
  getJob: {
    controllerFn: () => getJob,
    responseType: z.any(),
    validators: {
      params: z.object({ jobId: SalesforceIdSchema }),
    } satisfies RouteValidator,
  },
  abortJob: {
    controllerFn: () => abortJob,
    responseType: z.any(),
    validators: {
      params: z.object({ jobId: SalesforceIdSchema }),
    } satisfies RouteValidator,
  },
  deleteJob: {
    controllerFn: () => deleteJob,
    responseType: z.any(),
    validators: {
      params: z.object({ jobId: SalesforceIdSchema }),
    } satisfies RouteValidator,
  },
  downloadResults: {
    controllerFn: () => downloadResults,
    responseType: z.any(),
    validators: {
      params: z.object({ jobId: SalesforceIdSchema }),
      query: z.object({
        maxRecords: z
          .string()
          .nullish()
          .refine((val) => {
            if (!val) {
              return true;
            }
            return /^[0-9]+$/.test(val) && Number.isSafeInteger(Number(val)) && Number(val) > 0;
          }, 'maxRecords must be a positive integer')
          .transform((val) => (val ? parseInt(val, 10) : undefined)),
      }),
    } satisfies RouteValidator,
  },
};

const createJob = createRoute(routeDefinition.createJob.validators, async ({ body, jetstreamConn }, _, res, next) => {
  try {
    const { query, queryAll } = body;

    const results = await jetstreamConn.bulkQuery20.createJob(query, ensureBoolean(queryAll));

    sendJson(res, results);
  } catch (ex) {
    next(new UserFacingError(ex));
  }
});

const getJobs = createRoute(routeDefinition.getJobs.validators, async ({ query, jetstreamConn }, _, res, next) => {
  try {
    const options = query;

    const results = await jetstreamConn.bulkQuery20.getJobs(options);

    sendJson(res, results);
  } catch (ex) {
    next(new UserFacingError(ex));
  }
});

const getJob = createRoute(routeDefinition.getJob.validators, async ({ params, jetstreamConn }, _, res, next) => {
  try {
    const jobId = params.jobId;

    const results = await jetstreamConn.bulkQuery20.getJob(jobId);

    sendJson(res, results);
  } catch (ex) {
    next(new UserFacingError(ex));
  }
});

const abortJob = createRoute(routeDefinition.abortJob.validators, async ({ params, jetstreamConn }, _, res, next) => {
  try {
    const jobId = params.jobId;

    const results = await jetstreamConn.bulkQuery20.abortJob(jobId);

    sendJson(res, results);
  } catch (ex) {
    next(new UserFacingError(ex));
  }
});

const deleteJob = createRoute(routeDefinition.deleteJob.validators, async ({ params, jetstreamConn }, _, res, next) => {
  try {
    const jobId = params.jobId;

    await jetstreamConn.bulkQuery20.deleteJob(jobId);

    res.status(204).end();
  } catch (ex) {
    next(new UserFacingError(ex));
  }
});

/**
 * Stream CSV results to API caller
 */
const downloadResults = createRoute(routeDefinition.downloadResults.validators, async ({ params, query, jetstreamConn }, _, res, next) => {
  try {
    const { jobId } = params;
    const { maxRecords } = query;

    const results = NodeReadableStream.from(jetstreamConn.bulkQuery20.getResultsStream(jobId, maxRecords)).pipeThrough(
      new NodeTextEncoderStream(),
    ) as ReadableStream<Uint8Array>;

    res.setHeader(HTTP.HEADERS.CONTENT_TYPE, HTTP.CONTENT_TYPE.CSV);
    pipeWebStreamToResponse(res, results, (error) => {
      // Only reached when the stream fails before anything was sent, the response is then a JSON error
      res.removeHeader(HTTP.HEADERS.CONTENT_TYPE);
      next(error);
    });
  } catch (ex) {
    next(new UserFacingError(ex));
  }
});
