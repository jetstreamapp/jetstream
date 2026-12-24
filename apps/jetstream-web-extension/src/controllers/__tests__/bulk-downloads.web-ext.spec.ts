import type { ApiConnection } from '@jetstream/salesforce-api';
import { describe, expect, it, vi } from 'vitest';
import { extensionRoutes } from '../extension.routes';

vi.mock('webextension-polyfill', () => ({ default: {} }));

const JOB_ID = '750000000000001AAA';
const BATCH_1 = '751000000000001AAA';
const BATCH_2 = '751000000000002AAA';
const BATCH_FAILED = '751000000000003AAA';

const HEADER = 'Id,Success,Created,Error';

async function get(path: string, jetstreamConn: unknown) {
  const url = new URL(path, 'https://example.com');
  const route = extensionRoutes.match('GET', url.pathname);
  if (!route) {
    throw new Error('No route matched');
  }
  return route.handler({ request: new Request(url), params: route.params, jetstreamConn: jetstreamConn as ApiConnection });
}

describe('GET /api/bulk/download-all/:jobId', () => {
  function createConnection() {
    const resultsByBatchId: Record<string, string> = {
      [BATCH_1]: `${HEADER}\n001A,true,true,`,
      [BATCH_2]: `${HEADER}\n,false,false,REQUIRED_FIELD_MISSING\n`,
    };
    return {
      bulk: {
        getJob: vi.fn(async () => ({
          batches: [
            { id: BATCH_1, state: 'Completed' },
            { id: BATCH_2, state: 'Completed' },
            { id: BATCH_FAILED, state: 'Failed' },
          ],
        })),
        downloadRecords: vi.fn(async (_jobId: string, batchId: string, _type: string) => new Response(resultsByBatchId[batchId]).body),
      },
    };
  }

  it('returns the rows of the completed batches in the requested order', async () => {
    const connection = createConnection();
    const response = await get(`/api/bulk/download-all/${JOB_ID}?batchIds=${BATCH_2},${BATCH_FAILED},${BATCH_1}`, connection);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: [
        { Id: null, Success: false, Created: false, Error: 'REQUIRED_FIELD_MISSING' },
        { Id: '001A', Success: true, Created: true, Error: null },
      ],
    });
    expect(connection.bulk.downloadRecords.mock.calls).toEqual([
      [JOB_ID, BATCH_2, 'result'],
      [JOB_ID, BATCH_1, 'result'],
    ]);
  });

  it('includes every completed batch when no batch ids are requested', async () => {
    const response = await get(`/api/bulk/download-all/${JOB_ID}`, createConnection());
    expect((await response.json()).data).toHaveLength(2);
  });

  it('fails the whole request when any batch cannot be downloaded', async () => {
    const connection = createConnection();
    connection.bulk.downloadRecords
      .mockResolvedValueOnce(new Response(`${HEADER}\n001A,true,true,`).body)
      .mockRejectedValueOnce(new Error('Batch expired'));
    const response = await get(`/api/bulk/download-all/${JOB_ID}?batchIds=${BATCH_1},${BATCH_2}`, connection);

    expect(response.status).toBe(400);
    expect(JSON.parse(await response.text())).toEqual({ error: true, message: 'Batch expired' });
  });
});

describe('GET /api/bulk-query/:jobId/results', () => {
  it('returns the CSV as readable text', async () => {
    async function* getResultsStream() {
      yield 'Id,Name\n1,Zoë\n';
      yield '2,Bob\n';
    }
    const response = await get(`/api/bulk-query/${JOB_ID}/results`, { bulkQuery20: { getResultsStream } });
    expect(await response.text()).toBe('Id,Name\n1,Zoë\n2,Bob\n');
  });

  it('rejects instead of hanging when Salesforce returns an error', async () => {
    // eslint-disable-next-line require-yield
    async function* getResultsStream(): AsyncGenerator<string> {
      throw new Error('Session expired');
    }
    const response = await get(`/api/bulk-query/${JOB_ID}/results`, { bulkQuery20: { getResultsStream } });
    await expect(response.text()).rejects.toThrow('Session expired');
  });

  it('stops requesting results once the reader cancels', async () => {
    const onStopped = vi.fn();
    async function* getResultsStream() {
      try {
        while (true) {
          yield 'row\n';
        }
      } finally {
        onStopped();
      }
    }
    const response = await get(`/api/bulk-query/${JOB_ID}/results`, { bulkQuery20: { getResultsStream } });
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(onStopped).toHaveBeenCalled();
  });
});
