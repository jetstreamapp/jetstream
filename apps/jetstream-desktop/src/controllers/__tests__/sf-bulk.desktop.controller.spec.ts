import { beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopRoutes } from '../desktop.routes';

vi.mock('electron-log', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('electron', () => ({ app: { getPath: vi.fn() }, shell: {}, net: {} }));
vi.mock('../../config/environment', () => ({ ENV: {} }));
vi.mock('../../services/persistence.service', () => ({}));

const JOB_ID = '750000000000001AAA';

describe('bulk API routes', () => {
  const bulk = { getJob: vi.fn(), downloadRecords: vi.fn(), addBatchToJob: vi.fn() };
  const bulkQuery20 = { getResultsStream: vi.fn() };

  /** Goes through the router because route order decides which handler a path reaches */
  async function request(path: string, init: RequestInit & { method: 'GET' | 'POST' } = { method: 'GET' }) {
    const url = new URL(`app://jetstream${path}`);
    const route = desktopRoutes.match(init.method, url.pathname);
    if (!route) {
      throw new Error(`No route for ${path}`);
    }
    return route.handler({
      request: new Request(url, init),
      params: route.params,
      org: { uniqueId: 'org-1' },
      jetstreamConn: { bulk, bulkQuery20 },
    } as never);
  }

  beforeEach(() => {
    vi.resetAllMocks();
    bulk.getJob.mockResolvedValue({
      batches: [
        { id: 'batch-1', state: 'Completed' },
        { id: 'batch-2', state: 'Failed' },
        { id: 'batch-3', state: 'Completed' },
      ],
    });
    bulk.downloadRecords.mockImplementation(
      async (_jobId: string, batchId: string) => new Response(`"Id","Success","Created","Error"\n"${batchId}","true","false",""\n`).body,
    );
  });

  describe('download all results', () => {
    const resultFor = (batchId: string) => ({ Id: batchId, Success: true, Created: false, Error: null });

    it('returns the results of the requested batches in the requested order', async () => {
      const response = await request(`/api/bulk/download-all/${JOB_ID}?batchIds=batch-3,batch-1`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ data: [resultFor('batch-3'), resultFor('batch-1')] });
    });

    it('defaults to every completed batch', async () => {
      const response = await request(`/api/bulk/download-all/${JOB_ID}`);

      expect(await response.json()).toEqual({ data: [resultFor('batch-1'), resultFor('batch-3')] });
    });

    it('fails the whole request when one batch cannot be downloaded', async () => {
      bulk.downloadRecords.mockResolvedValueOnce(new Response('"Id"\n"1"\n').body).mockRejectedValueOnce(new Error('Batch is gone'));

      const response = await request(`/api/bulk/download-all/${JOB_ID}`);

      expect(response.status).toBe(400);
    });

    it('reports a job without completed batches', async () => {
      bulk.getJob.mockResolvedValue({ batches: [{ id: 'batch-2', state: 'Failed' }] });

      const response = await request(`/api/bulk/download-all/${JOB_ID}`);

      expect(await response.json()).toMatchObject({ error: true, message: 'No completed batches found in the job' });
    });
  });

  it('accepts a zip batch, whose path has no batch id', async () => {
    bulk.addBatchToJob.mockResolvedValue({ id: 'batch-1' });

    const response = await request(`/api/bulk/zip/${JOB_ID}?closeJob=true`, { method: 'POST', body: new TextEncoder().encode('zip') });

    expect(await response.json()).toEqual({ data: { id: 'batch-1' } });
  });

  describe('bulk query results', () => {
    const path = `/api/bulk-query/${JOB_ID}/results`;

    it('returns every page as one CSV', async () => {
      bulkQuery20.getResultsStream.mockImplementation(async function* () {
        yield 'Id\n1\n';
        yield '2\n';
      });

      const response = await request(path);

      expect(response.headers.get('content-type')).toContain('text/csv');
      expect(await response.text()).toBe('Id\n1\n2\n');
    });

    it('returns an error response when a later page fails', async () => {
      bulkQuery20.getResultsStream.mockImplementation(async function* () {
        yield 'Id\n1\n';
        throw new Error('Failed to fetch data');
      });

      const response = await request(path);

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: true, message: 'Failed to fetch data' });
    });
  });
});
