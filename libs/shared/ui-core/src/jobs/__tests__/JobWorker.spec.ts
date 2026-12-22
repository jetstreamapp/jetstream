import { sobjectOperation } from '@jetstream/shared/data';
import { AsyncJobWorkerMessagePayload } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JobWorker } from '../JobWorker';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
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
});
