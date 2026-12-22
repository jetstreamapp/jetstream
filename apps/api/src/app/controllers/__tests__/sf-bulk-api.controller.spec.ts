/**
 * "Download All" / "View All" pairs result rows with the submitted records by position, so a batch that silently
 * drops out of the combined response shifts every later row onto the wrong record. These tests run the real route
 * over HTTP to lock in that a failing batch fails the whole response instead of producing a complete-looking 200.
 */
import express from 'express';
import { get as httpGet, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeDefinition } from '../sf-bulk-api.controller';

vi.mock('@jetstream/api-config', () => ({
  ENV: { JETSTREAM_SERVER_URL: 'https://server.test', ENVIRONMENT: 'test', CI: false },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  errorTracker: { error: vi.fn(), warn: vi.fn(), critical: vi.fn(), info: vi.fn() },
  prisma: {},
}));

vi.mock('@jetstream/auth/server', () => ({
  AuthError: class AuthError extends Error {},
  ProviderNotAllowed: class ProviderNotAllowed extends Error {},
  StepUpAuthRequiredError: class StepUpAuthRequiredError extends Error {},
  createCSRFToken: vi.fn(),
  getCookieConfig: vi.fn(),
  getApiAddressFromReq: vi.fn(() => '127.0.0.1'),
}));

vi.mock('@jetstream/prisma', () => ({
  isPrismaError: () => false,
  Prisma: {},
  toTypedPrismaError: vi.fn(),
}));

vi.mock('../../db/salesforce-org.db', () => ({
  findByUniqueId_UNSAFE: vi.fn(),
  updateOrg_UNSAFE: vi.fn(),
}));

const JOB_ID = '750000000000001';
const CSV_HEADER = '"Id","Success","Created","Error"\n';
const encoder = new TextEncoder();

function csvStream(chunks: string[]) {
  return new Response(chunks.join('')).body as ReadableStream<Uint8Array>;
}

/** Emits `chunks`, then fails like an upstream connection reset */
function csvStreamThatFails(chunks: string[]) {
  let chunkIndex = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (chunkIndex < chunks.length) {
        controller.enqueue(encoder.encode(chunks[chunkIndex++]));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      controller.error(new Error('ECONNRESET'));
    },
  });
}

function createJetstreamConn(downloadRecords: (batchId: string) => Promise<ReadableStream<Uint8Array>>) {
  return {
    bulk: {
      getJob: vi.fn(async () => ({
        id: JOB_ID,
        batches: [
          { id: 'batch-1', state: 'Completed' },
          { id: 'batch-2', state: 'Completed' },
        ],
      })),
      downloadRecords: vi.fn((_jobId: string, batchId: string) => downloadRecords(batchId)),
    },
  };
}

describe('downloadAllResults', () => {
  let server: ReturnType<express.Express['listen']> | undefined;

  afterEach(async () => {
    await new Promise((resolve) => server?.close(resolve));
    server = undefined;
  });

  async function startServer(jetstreamConn: ReturnType<typeof createJetstreamConn>) {
    const app = express();
    app.get(
      '/api/bulk/:jobId/results',
      (req, res, next) => {
        res.locals.jetstreamConn = jetstreamConn;
        (req as unknown as { session: object }).session = {};
        next();
      },
      routeDefinition.downloadAllResults.controllerFn() as unknown as express.RequestHandler,
      ((err, _req, res, _next) => {
        res.status(400).json({ error: true, message: err.message });
      }) as express.ErrorRequestHandler,
    );
    server = app.listen(0);
    await new Promise((resolve) => server?.once('listening', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bulk/${JOB_ID}/results?batchIds=batch-1,batch-2`;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('combines every batch into one JSON array', async () => {
    const url = await startServer(
      createJetstreamConn(async (batchId) =>
        batchId === 'batch-1'
          ? csvStream([CSV_HEADER, '"001A","true","true",""\n'])
          : csvStream([CSV_HEADER, '"001B","false","false","REQUIRED_FIELD_MISSING"\n']),
      ),
    );

    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: [
        { Id: '001A', Success: true, Created: true, Error: null },
        { Id: '001B', Success: false, Created: false, Error: 'REQUIRED_FIELD_MISSING' },
      ],
    });
  });

  it('fails the response instead of skipping a batch whose download is rejected', async () => {
    const url = await startServer(
      createJetstreamConn(async (batchId) => {
        if (batchId === 'batch-2') {
          throw new Error('Salesforce unavailable');
        }
        return csvStream([CSV_HEADER, '"001A","true","true",""\n', '"001B","true","true",""\n']);
      }),
    );

    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });

    // Rows from batch 1 were already streamed, so the only honest signal left is a broken connection
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
  });

  it('fails the response without hanging when a later batch errors mid-stream', async () => {
    const url = await startServer(
      createJetstreamConn(async (batchId) =>
        batchId === 'batch-1'
          ? csvStream([CSV_HEADER, '"001A","true","true",""\n'])
          : csvStreamThatFails([CSV_HEADER, '"001B","true","true",""\n']),
      ),
    );

    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });

    await expect(response.text()).rejects.toThrow();
  });

  it('stops fetching batches when the client disconnects while the first batch is being requested', async () => {
    const abortController = new AbortController();
    const onFirstBatchCancel = vi.fn();
    const jetstreamConn = createJetstreamConn(async (batchId) => {
      if (batchId === 'batch-1') {
        // the client leaves while Salesforce is still responding to the first request
        abortController.abort();
        await new Promise((resolve) => setTimeout(resolve, 50));
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`${CSV_HEADER}"001A","true","true",""\n`));
          },
          cancel: onFirstBatchCancel,
        });
      }
      return csvStream([CSV_HEADER, '"001B","true","true",""\n']);
    });
    const url = await startServer(jetstreamConn);

    await expect(fetch(url, { signal: abortController.signal })).rejects.toThrow();

    await vi.waitFor(() => expect(onFirstBatchCancel).toHaveBeenCalled());
    expect(jetstreamConn.bulk.downloadRecords).toHaveBeenCalledTimes(1);
  });

  it('returns an error status when the first batch cannot be downloaded', async () => {
    const url = await startServer(
      createJetstreamConn(async () => {
        throw new Error('Salesforce unavailable');
      }),
    );

    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: true, message: 'Salesforce unavailable' });
  });
});

/**
 * This route is reached by a plain link (cookie auth, org id in the query string), so a cross-site page can point a
 * signed-in user at it. The ids become Salesforce path segments and the file name becomes a response header.
 */
describe('downloadResultsFile', () => {
  const BATCH_ID = '751000000000001';
  let server: ReturnType<express.Express['listen']> | undefined;

  afterEach(async () => {
    await new Promise((resolve) => server?.close(resolve));
    server = undefined;
  });

  async function startServer(downloadRecords = vi.fn(async () => csvStream([CSV_HEADER]))) {
    const app = express();
    app.get(
      '/static/bulk/:jobId/:batchId/file',
      (req, res, next) => {
        res.locals.jetstreamConn = { bulk: { downloadRecords } };
        (req as unknown as { session: object }).session = {};
        next();
      },
      routeDefinition.downloadResultsFile.controllerFn() as unknown as express.RequestHandler,
      ((err, _req, res, _next) => {
        res.status(400).json({ error: true, message: err.message });
      }) as express.ErrorRequestHandler,
    );
    server = app.listen(0);
    await new Promise((resolve) => server?.once('listening', resolve));
    return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/static/bulk`, downloadRecords };
  }

  it.each([
    [`${encodeURIComponent('../../../data/v64.0/tooling/executeAnonymous/?anonymousBody=x#')}/${BATCH_ID}`],
    [`${JOB_ID}/${encodeURIComponent('../result?x=')}`],
    [`${JOB_ID}/batch-1`],
  ])('rejects the ids in %s without calling Salesforce', async (path) => {
    const { baseUrl, downloadRecords } = await startServer();

    const response = await fetch(`${baseUrl}/${path}/file?type=result`, { signal: AbortSignal.timeout(5000) });

    expect(response.status).toBe(400);
    expect(downloadRecords).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a.csv\"; filename*=UTF-8''evil.bat",
      `attachment; filename="a.csv; filename*=UTF-8''evil.bat"; filename*=UTF-8''a.csv%3B%20filename%2A%3DUTF-8%27%27evil.bat`,
    ],
    ['résumé – 日本.csv', `attachment; filename="r_sum_ _ __.csv"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E2%80%93%20%E6%97%A5%E6%9C%AC.csv`],
    ['', `attachment; filename="result.csv"; filename*=UTF-8''result.csv`],
  ])('builds a safe Content-Disposition for the file name %j', async (fileName, expected) => {
    const { baseUrl, downloadRecords } = await startServer();

    const response = await fetch(`${baseUrl}/${JOB_ID}/${BATCH_ID}/file?type=result&fileName=${encodeURIComponent(fileName)}`, {
      signal: AbortSignal.timeout(5000),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBe(expected);
    expect(downloadRecords).toHaveBeenCalledWith(JOB_ID, BATCH_ID, 'result');
  });

  it.each([
    [
      'Salesforce refuses the request',
      async (): Promise<ReadableStream<Uint8Array>> => {
        throw new Error('The job has expired');
      },
    ],
    ['the stream fails before any data arrives', async () => csvStreamThatFails([])],
  ])('does not label the JSON error as a CSV attachment when %s', async (_, downloadRecords) => {
    const { baseUrl } = await startServer(vi.fn(downloadRecords));

    const response = await fetch(`${baseUrl}/${JOB_ID}/${BATCH_ID}/file?type=result&fileName=results.csv`, {
      signal: AbortSignal.timeout(5000),
    });

    expect(response.status).toBe(400);
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(response.headers.get('content-type')).toContain('application/json');
    await expect(response.json()).resolves.toMatchObject({ error: true });
  });
});

describe('downloadResults', () => {
  const BATCH_ID = '751000000000001';
  let server: ReturnType<express.Express['listen']> | undefined;

  afterEach(async () => {
    await new Promise((resolve) => server?.close(resolve));
    server = undefined;
  });

  async function startServer(csv: ReadableStream<Uint8Array>) {
    const app = express();
    app.get(
      '/api/bulk/:jobId/:batchId',
      (req, res, next) => {
        res.locals.jetstreamConn = { bulk: { downloadQueryResults: async () => csv } };
        (req as unknown as { session: object }).session = {};
        next();
      },
      routeDefinition.downloadResults.controllerFn() as unknown as express.RequestHandler,
    );
    server = app.listen(0);
    await new Promise((resolve) => server?.once('listening', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bulk/${JOB_ID}/${BATCH_ID}?type=result&isQuery=true`;
  }

  it('keeps multi-byte characters that are split across chunks intact', async () => {
    const csvBytes = encoder.encode('"Id","Name"\n"001A","é日本🎉"\n');
    const url = await startServer(
      new ReadableStream<Uint8Array>({
        start(controller) {
          csvBytes.forEach((byte) => controller.enqueue(new Uint8Array([byte])));
          controller.close();
        },
      }),
    );

    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });

    expect(await response.json()).toEqual({ data: [{ Id: '001A', Name: 'é日本🎉' }] });
  });

  it('stops reading from Salesforce while the client is not reading, then delivers every row', async () => {
    const rowsPerChunk = 500;
    const totalChunks = 400;
    const padding = 'x'.repeat(200);
    let chunksRead = 0;
    const url = await startServer(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksRead === totalChunks) {
            controller.close();
            return;
          }
          const rows = Array.from({ length: rowsPerChunk }, (_, i) => `"${chunksRead * rowsPerChunk + i}","${padding}"\n`).join('');
          controller.enqueue(encoder.encode(chunksRead === 0 ? `"Id","Name"\n${rows}` : rows));
          chunksRead++;
        },
      }),
    );

    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpGet(url, resolve).on('error', reject);
    });
    // Wait for the socket buffers to fill and the reads to settle
    let previousChunksRead = -1;
    while (previousChunksRead !== chunksRead) {
      previousChunksRead = chunksRead;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(chunksRead).toBeLessThan(totalChunks);

    const body: Buffer[] = [];
    for await (const chunk of response) {
      body.push(chunk);
    }
    const { data } = JSON.parse(Buffer.concat(body).toString()) as { data: { Id: string }[] };
    expect(data).toHaveLength(rowsPerChunk * totalChunks);
    expect(data.every(({ Id }, i) => Id === String(i))).toBe(true);
  });
});

describe('createJob', () => {
  it('passes the assignment rule to Salesforce', async () => {
    const createJob = vi.fn(async (_options: Record<string, unknown>) => ({ id: JOB_ID }));
    const body = { type: 'INSERT', sObject: 'Lead', serialMode: false, assignmentRuleId: '01Q000000000001AAA' };
    const res = {
      locals: { jetstreamConn: { bulk: { createJob } } },
      status: vi.fn(),
      json: vi.fn(),
    };
    const next = vi.fn();

    await (routeDefinition.createJob.controllerFn() as unknown as express.RequestHandler)(
      { body, params: {}, query: {}, headers: {}, session: {} } as unknown as express.Request,
      res as unknown as express.Response,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(createJob).toHaveBeenCalledWith(body);
  });
});
