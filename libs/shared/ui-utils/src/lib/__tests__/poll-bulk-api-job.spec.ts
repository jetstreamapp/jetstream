import { JOB_CANCELED_ERROR_MESSAGE } from '@jetstream/shared/constants';
import { bulkApiGetJob } from '@jetstream/shared/data';
import { BulkJobWithBatches, SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pollBulkApiJobUntilDone } from '../shared-ui-utils';

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  bulkApiGetJob: vi.fn(),
}));

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;
const completedJob = { id: 'bulk-1', batches: [{ id: 'batch-1', state: 'Completed' }] } as BulkJobWithBatches;

describe('pollBulkApiJobUntilDone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(bulkApiGetJob).mockResolvedValue(completedJob);
  });

  it('stops without checking the job when it is already canceled', async () => {
    await expect(pollBulkApiJobUntilDone(org, completedJob, 1, { interval: 1, isCanceled: () => true })).rejects.toThrow(
      JOB_CANCELED_ERROR_MESSAGE,
    );
    expect(bulkApiGetJob).not.toHaveBeenCalled();
  });

  it('does not report or return a job that was canceled while it was being checked', async () => {
    const onChecked = vi.fn();
    const isCanceled = () => vi.mocked(bulkApiGetJob).mock.calls.length > 0;

    await expect(pollBulkApiJobUntilDone(org, completedJob, 1, { interval: 1, onChecked, isCanceled })).rejects.toThrow(
      JOB_CANCELED_ERROR_MESSAGE,
    );
    expect(onChecked).not.toHaveBeenCalled();
  });

  it('returns the finished job when it is not canceled', async () => {
    await expect(pollBulkApiJobUntilDone(org, completedJob, 1, { interval: 1 })).resolves.toEqual(completedJob);
  });
});
