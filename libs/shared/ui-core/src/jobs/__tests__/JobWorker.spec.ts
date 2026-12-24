import { JOB_CANCELED_ERROR_MESSAGE } from '@jetstream/shared/constants';
import { bulkApiAddBatchToJob, sobjectOperation } from '@jetstream/shared/data';
import { AsyncJobWorkerMessagePayload } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JobWorker } from '../JobWorker';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  bulkApiAddBatchToJob: vi.fn(),
  bulkApiCreateJob: vi.fn().mockResolvedValue({ id: 'bulk-1' }),
  sobjectOperation: vi.fn(),
}));

function buildPayload(job: Record<string, unknown>) {
  return { org: { uniqueId: 'org-1' }, job: { id: 'job-1', ...job }, apiVersion: 'v66.0' } as unknown as AsyncJobWorkerMessagePayload;
}

function buildRecords(ids: string[]) {
  return ids.map((id) => ({ attributes: { type: 'Account', url: `/services/data/v66.0/sobjects/Account/${id}` } }));
}

describe('JobWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe.each(['BulkDelete', 'BulkUndelete'] as const)('%s', (type) => {
    it('reports every record of a batch that threw as failed', async () => {
      vi.mocked(sobjectOperation)
        .mockResolvedValueOnce([{ id: '001A', success: true, errors: [] }] as any)
        .mockRejectedValueOnce(new Error('Session expired'));
      const replyToMessage = vi.fn();

      await new JobWorker(replyToMessage).handleMessage(
        type,
        buildPayload({ type, meta: { records: buildRecords(['001A', '001B']), batchSize: 1 } }),
      );

      expect(replyToMessage).toHaveBeenCalledTimes(1);
      expect(replyToMessage.mock.calls[0][1].results).toEqual([
        { id: '001A', success: true, errors: [] },
        { id: '001B', success: false, errors: [expect.objectContaining({ message: 'Session expired' })] },
      ]);
    });
  });

  it('stops a Bulk API download that was canceled before its results were ready', async () => {
    const replyToMessage = vi.fn();
    const worker = new JobWorker(replyToMessage);
    vi.mocked(bulkApiAddBatchToJob).mockImplementation(async () => {
      await worker.handleMessage('CancelJob', buildPayload({ type: 'BulkDownload' }));
      return { id: 'batch-1' } as any;
    });

    await worker.handleMessage('BulkDownload', buildPayload({ type: 'BulkDownload', meta: { useBulkApi: true, records: [], soql: '' } }));

    // Any other reply would put the job back to in progress, or start the download
    expect(replyToMessage).toHaveBeenCalledTimes(1);
    expect(replyToMessage).toHaveBeenCalledWith('BulkDownload', expect.anything(), JOB_CANCELED_ERROR_MESSAGE);
  });
});
