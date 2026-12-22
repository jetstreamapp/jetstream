import { BooleanQueryParamSchema, CreateJobRequestSchema } from '@jetstream/api-types';
import { concatenateCsvStreams } from '@jetstream/salesforce-api';
import { HTTP } from '@jetstream/shared/constants';
import { ensureBoolean, toBoolean } from '@jetstream/shared/utils';
import { parse as parseCsv } from 'papaparse';
import { z } from 'zod';
import { createRoute, handleErrorResponse, handleJsonResponse, RouteValidator } from '../utils/route.utils';

export const routeDefinition = {
  createJob: {
    controllerFn: () => createJob,
    validators: {
      body: CreateJobRequestSchema,
    } satisfies RouteValidator,
  },
  getJob: {
    controllerFn: () => getJob,
    validators: {
      params: z.object({ jobId: z.string().min(1) }),
    } satisfies RouteValidator,
  },
  closeOrAbortJob: {
    controllerFn: () => closeOrAbortJob,
    validators: {
      params: z.object({ jobId: z.string().min(1), action: z.enum(['close', 'abort']).nullish() }),
    } satisfies RouteValidator,
  },
  downloadResults: {
    controllerFn: () => downloadResults,
    validators: {
      params: z.object({
        jobId: z.string().min(1),
        batchId: z.string().min(1),
      }),
      query: z.object({
        type: z.enum(['request', 'result']),
        isQuery: BooleanQueryParamSchema,
      }),
    } satisfies RouteValidator,
  },
  downloadAllResults: {
    controllerFn: () => downloadAllResults,
    validators: {
      params: z.object({ jobId: z.string().min(1) }),
      query: z.object({
        /** Defaults to every completed batch of the job */
        batchIds: z
          .string()
          .nullish()
          .transform((value) => Array.from(new Set(value?.split(',').filter(Boolean)))),
      }),
    } satisfies RouteValidator,
  },
  downloadResultsFile: {
    controllerFn: () => downloadResultsFile,
    validators: {
      params: z.object({
        jobId: z.string().min(1),
        batchId: z.string().min(1),
      }),
      query: z.object({
        type: z.enum(['request', 'result']),
        isQuery: BooleanQueryParamSchema,
        fileName: z.string().nullish(),
      }),
    } satisfies RouteValidator,
  },
  addBatchToJob: {
    controllerFn: () => addBatchToJob,
    validators: {
      params: z.object({ jobId: z.string().min(1) }),
      body: z.string(),
      query: z.object({
        closeJob: BooleanQueryParamSchema,
      }),
    } satisfies RouteValidator,
  },
  addBatchToJobWithBinaryAttachment: {
    controllerFn: () => addBatchToJobWithBinaryAttachment,
    validators: {
      params: z.object({ jobId: z.string().min(1) }),
      body: z.any(),
      query: z.object({
        closeJob: BooleanQueryParamSchema,
      }),
    } satisfies RouteValidator,
  },
};

const createJob = createRoute(routeDefinition.createJob.validators, async ({ body, jetstreamConn }) => {
  try {
    const options = body;

    const results = await jetstreamConn!.bulk.createJob(options);

    return handleJsonResponse(results);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

const getJob = createRoute(routeDefinition.getJob.validators, async ({ params, jetstreamConn }) => {
  try {
    const jobId = params.jobId;

    const results = await jetstreamConn!.bulk.getJob(jobId);

    return handleJsonResponse(results);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

const closeOrAbortJob = createRoute(routeDefinition.closeOrAbortJob.validators, async ({ params, jetstreamConn }) => {
  try {
    const jobId = params.jobId;
    const action: 'Closed' | 'Aborted' = params.action === 'abort' ? 'Aborted' : 'Closed';

    const results = await jetstreamConn!.bulk.closeJob(jobId, action);

    return handleJsonResponse(results);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

const addBatchToJob = createRoute(routeDefinition.addBatchToJob.validators, async ({ body, params, query, jetstreamConn }) => {
  try {
    const jobId = params.jobId;
    const csv = body;
    const closeJob = query.closeJob;

    const results = await jetstreamConn!.bulk.addBatchToJob(csv, jobId, closeJob);

    return handleJsonResponse(results);
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

const addBatchToJobWithBinaryAttachment = createRoute(
  routeDefinition.addBatchToJobWithBinaryAttachment.validators,
  async ({ body, params, query, jetstreamConn }) => {
    try {
      const jobId = params.jobId;
      const zip = body;
      const closeJob = query.closeJob;

      const results = await jetstreamConn!.bulk.addBatchToJob(zip, jobId, closeJob, HTTP.CONTENT_TYPE.ZIP_CSV);

      return handleJsonResponse(results);
    } catch (ex) {
      return handleErrorResponse(ex);
    }
  },
);

/**
 * Download request or results as a CSV file directly streamed from SFDC
 * this should only be called from a link and not a JSON API call
 *
 *  THIS IS USED BY BULK QUERY DOWNLOAD
 *
 */
const downloadResultsFile = createRoute(routeDefinition.downloadResultsFile.validators, async ({ params, query, jetstreamConn }) => {
  try {
    const jobId = params.jobId;
    const batchId = params.batchId;
    const type = query.type;
    const isQuery = ensureBoolean(query.isQuery);
    const fileName = query.fileName || `${type}.csv`;

    const results = isQuery
      ? await jetstreamConn!.bulk.downloadQueryResults(jobId, batchId)
      : await jetstreamConn!.bulk.downloadRecords(jobId, batchId, type);

    return new Response(results, {
      headers: {
        [HTTP.HEADERS.CONTENT_TYPE]: HTTP.CONTENT_TYPE.CSV,
        [HTTP.HEADERS.CONTENT_DISPOSITION]: `attachment; filename="${fileName}"`,
      },
    });
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

/** Reads a Bulk API CSV to the end and parses it into records */
async function parseBulkCsvStream(csvStream: ReadableStream<Uint8Array>): Promise<unknown[]> {
  const reader = csvStream.getReader();
  const chunks: Uint8Array[] = [];
  let done = false;
  while (!done) {
    const { value, done: isDone } = await reader.read();
    done = isDone;
    if (value) {
      chunks.push(value);
    }
  }

  // Concatenate the chunks into a single Uint8Array
  const totalLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0);
  const csvData = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    csvData.set(chunk, offset);
    offset += chunk.length;
  }

  // Decode the Uint8Array to a string
  const csvString = new TextDecoder().decode(csvData);

  const csv = parseCsv(csvString, {
    delimiter: ',',
    header: true,
    skipEmptyLines: true,
    transform: (data, field) => {
      if (field === 'Success' || field === 'Created') {
        return toBoolean(data);
      } else if (field === 'Id' || field === 'Error') {
        return data || null;
      }
      return data;
    },
  });
  if (csv.errors.length) {
    throw new Error(`Error parsing CSV: ${csv.errors}`);
  }
  return csv.data;
}

/**
 * Download requests or results as JSON, transformed to JSON
 */
const downloadResults = createRoute(routeDefinition.downloadResults.validators, async ({ params, query, jetstreamConn }) => {
  try {
    const jobId = params.jobId;
    const batchId = params.batchId;
    const type = query.type;
    const isQuery = ensureBoolean(query.isQuery);

    // IN THE MIDDLE OF THIS - giving some issues

    const results = isQuery
      ? await jetstreamConn!.bulk.downloadQueryResults(jobId, batchId)
      : await jetstreamConn!.bulk.downloadRecords(jobId, batchId, type);

    return handleJsonResponse(await parseBulkCsvStream(results));
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});

/**
 * Download the results of every completed batch as JSON, in the order of `batchIds`
 *
 * The client pairs result rows with the records it submitted by position, so a batch that is missing from the output
 * would shift every later row onto the wrong record. Any batch failure therefore fails the whole request.
 */
const downloadAllResults = createRoute(routeDefinition.downloadAllResults.validators, async ({ params, query, jetstreamConn }) => {
  try {
    const jobId = params.jobId;

    const job = await jetstreamConn!.bulk.getJob(jobId);
    const completedBatchIds = job.batches.filter(({ state }) => state === 'Completed').map(({ id }) => id);
    const batchIds = query.batchIds.length ? query.batchIds.filter((batchId) => completedBatchIds.includes(batchId)) : completedBatchIds;

    if (batchIds.length === 0) {
      throw new Error('No completed batches found in the job');
    }

    const results = concatenateCsvStreams(batchIds.map((batchId) => () => jetstreamConn!.bulk.downloadRecords(jobId, batchId, 'result')));

    return handleJsonResponse(await parseBulkCsvStream(results));
  } catch (ex) {
    return handleErrorResponse(ex);
  }
});
