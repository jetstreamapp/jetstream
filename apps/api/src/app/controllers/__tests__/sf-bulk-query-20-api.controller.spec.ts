/** Runs the real results route over HTTP, since pacing and disconnects depend on a real socket */
import express from 'express';
import { get as httpGet, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routeDefinition } from '../sf-bulk-query-20-api.controller';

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
const CHUNK = `${'x'.repeat(64 * 1024 - 1)}\n`;

describe('downloadResults', () => {
  let server: ReturnType<express.Express['listen']> | undefined;

  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
  });

  async function startServer(getResultsStream: (jobId: string, maxRecords?: number) => AsyncGenerator<string>) {
    const app = express();
    app.get(
      '/api/bulk-query/:jobId/results',
      (req, res, next) => {
        res.locals.jetstreamConn = { bulkQuery20: { getResultsStream } };
        (req as unknown as { session: object }).session = {};
        next();
      },
      routeDefinition.downloadResults.controllerFn() as unknown as express.RequestHandler,
      ((err, _req, res, _next) => {
        res.status(400).json({ error: true, message: err.message });
      }) as express.ErrorRequestHandler,
    );
    server = app.listen(0);
    await new Promise((resolve) => server?.once('listening', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bulk-query/${JOB_ID}/results`;
  }

  /** Counts the chunks taken from an endless result, and whether reading it was stopped */
  function createEndlessResults() {
    const state = { chunkCount: 0, isStopped: false };
    async function* getResultsStream() {
      try {
        while (true) {
          state.chunkCount++;
          yield CHUNK;
        }
      } finally {
        state.isStopped = true;
      }
    }
    return { state, getResultsStream };
  }

  it('sends every chunk as CSV', async () => {
    const getResultsStream = vi.fn(async function* () {
      yield 'Id,Name\n1,Zoë\n';
      yield '2,Bob\n';
    });
    const response = await fetch(`${await startServer(getResultsStream)}?maxRecords=500`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/csv');
    expect(await response.text()).toBe('Id,Name\n1,Zoë\n2,Bob\n');
    expect(getResultsStream).toHaveBeenCalledWith(JOB_ID, 500);
  });

  it('sends a large result completely', async () => {
    const chunkCount = 500;
    const url = await startServer(async function* () {
      for (let i = 0; i < chunkCount; i++) {
        yield CHUNK;
      }
    });

    const body = await (await fetch(url)).arrayBuffer();

    expect(body.byteLength).toBe(chunkCount * CHUNK.length);
  });

  it.each(['abc', '12abc', 'a1', '-5', '1.5', '0', '99999999999999999999'])('rejects maxRecords=%s', async (maxRecords) => {
    const getResultsStream = vi.fn();
    const response = await fetch(`${await startServer(getResultsStream)}?maxRecords=${maxRecords}`);

    expect(response.status).toBe(400);
    expect((await response.json()).message).toContain('maxRecords must be a positive integer');
    expect(getResultsStream).not.toHaveBeenCalled();
  });

  it('returns a JSON error when the first page fails', async () => {
    // eslint-disable-next-line require-yield
    const url = await startServer(async function* (): AsyncGenerator<string> {
      throw new Error('Failed to fetch data: Not Found');
    });

    const response = await fetch(url);

    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ error: true, message: 'Failed to fetch data: Not Found' });
  });

  it('breaks the connection when a later page fails, so a partial file never looks complete', async () => {
    const url = await startServer(async function* () {
      yield 'Id\n1\n';
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error('Failed to fetch data');
    });

    await expect(fetch(url).then((response) => response.text())).rejects.toThrow();
  });

  it('waits for a client that is not reading, and stops when it disconnects', async () => {
    const { state, getResultsStream } = createEndlessResults();
    const url = await startServer(getResultsStream);

    const response = await new Promise<IncomingMessage>((resolve, reject) => httpGet(url, resolve).on('error', reject));
    response.on('error', () => undefined);
    response.pause();

    // The socket buffers fill up, then no more chunks are taken
    await vi.waitFor(
      async () => {
        const countBefore = state.chunkCount;
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(state.chunkCount).toBeGreaterThan(0);
        expect(state.chunkCount).toBe(countBefore);
      },
      { timeout: 5000 },
    );
    expect(state.isStopped).toBe(false);

    response.destroy();
    await vi.waitFor(() => expect(state.isStopped).toBe(true));
  });
});
