import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiBulkQuery20 } from '../api-bulk-query-2.0';
import { ApiConnection } from '../connection';

describe('ApiBulkQuery20 id validation', () => {
  const apiRequest = vi.fn();
  const bulkQuery = new ApiBulkQuery20({ apiRequest, sessionInfo: { apiVersion: '65.0' } } as unknown as ApiConnection);

  it.each(['../../sobjects/Account', '750Kf00000R1wzR?x=', '750Kf00000R1wzR#', '750Kf00000R1wz%2F', '..', ''])(
    'never sends a request when the job id is "%s"',
    async (invalidId) => {
      await expect(bulkQuery.getJob(invalidId)).rejects.toThrow('Invalid jobId');
      await expect(bulkQuery.getResults(invalidId, {})).rejects.toThrow('Invalid jobId');
      await expect(bulkQuery.getResultsStream(invalidId).next()).rejects.toThrow('Invalid jobId');
      await expect(bulkQuery.abortJob(invalidId)).rejects.toThrow('Invalid jobId');
      await expect(bulkQuery.deleteJob(invalidId)).rejects.toThrow('Invalid jobId');
      expect(apiRequest).not.toHaveBeenCalled();
    },
  );

  it('requests the job path for a valid id', async () => {
    apiRequest.mockResolvedValueOnce({ id: '750Kf00000R1wzRIAR' });

    await bulkQuery.getJob('750Kf00000R1wzRIAR');

    expect(apiRequest).toHaveBeenCalledWith(expect.objectContaining({ url: '/services/data/v65.0/jobs/query/750Kf00000R1wzRIAR' }));
  });
});

describe('ApiBulkQuery20 results stream', () => {
  const JOB_ID = '750Kf00000R1wzRIAR';
  const apiRequest = vi.fn();
  const bulkQuery = new ApiBulkQuery20({ apiRequest, sessionInfo: { apiVersion: '65.0' } } as unknown as ApiConnection);

  /** A page of results that delivers its body in chunks of `chunkSize` bytes */
  function createPage(csv: string, { locator = 'null', chunkSize = 1000 }: { locator?: string; chunkSize?: number } = {}) {
    const bytes = new TextEncoder().encode(csv);
    let offset = 0;
    const onCancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, (offset += chunkSize)));
      },
      cancel: onCancel,
    });
    return { response: new Response(body, { headers: { 'Sforce-Locator': locator } }), onCancel };
  }

  async function readAll(maxRecords?: number) {
    let csv = '';
    for await (const chunk of bulkQuery.getResultsStream(JOB_ID, maxRecords)) {
      csv += chunk;
    }
    return csv;
  }

  beforeEach(() => {
    apiRequest.mockReset();
  });

  it.each([1, 3, 1000])('joins the pages under one header row when chunks are %s bytes', async (chunkSize) => {
    apiRequest
      .mockResolvedValueOnce(createPage('"Id","Name"\n"1","Zoë"\n"2","two\nlines"\n', { locator: 'page2', chunkSize }).response)
      .mockResolvedValueOnce(createPage('"Id","Name"\n"3","日本 🚀"\n', { locator: 'page3', chunkSize }).response)
      .mockResolvedValueOnce(createPage('"Id","Name"\n', { chunkSize }).response);

    expect(await readAll(2)).toBe('"Id","Name"\n"1","Zoë"\n"2","two\nlines"\n"3","日本 🚀"\n');
    expect(apiRequest.mock.calls.map(([{ url }]) => url.split('?')[1])).toEqual([
      'maxRecords=2',
      'locator=page2&maxRecords=2',
      'locator=page3&maxRecords=2',
    ]);
  });

  it('cancels the page being read and requests no further pages when the caller stops early', async () => {
    const { response, onCancel } = createPage('"Id"\n"1"\n"2"\n', { locator: 'page2', chunkSize: 5 });
    apiRequest.mockResolvedValueOnce(response);

    const results = bulkQuery.getResultsStream(JOB_ID);
    await results.next();
    await results.return();

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });

  it('fails when a page cannot be fetched', async () => {
    apiRequest.mockResolvedValueOnce(new Response(null, { status: 404, statusText: 'Not Found' }));

    await expect(readAll()).rejects.toThrow('Failed to fetch data: Not Found');
  });
});
