import { describe, expect, it, vi } from 'vitest';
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
