import type { DeployResult, SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pollMetadataResultsUntilDone } from '../shared-ui-utils';

const { checkMetadataResults, invalidateDescribeCache } = vi.hoisted(() => ({
  checkMetadataResults: vi.fn(),
  invalidateDescribeCache: vi.fn(),
}));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkMetadataResults,
  invalidateDescribeCache,
}));

const org = { uniqueId: 'org' } as SalesforceOrgUi;

describe('pollMetadataResultsUntilDone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateDescribeCache.mockResolvedValue(undefined);
  });

  it.each<{ status: DeployResult['status']; checkOnly: boolean; invalidations: number }>([
    { status: 'Succeeded', checkOnly: false, invalidations: 1 },
    { status: 'SucceededPartial', checkOnly: false, invalidations: 1 },
    { status: 'Succeeded', checkOnly: true, invalidations: 0 },
    { status: 'Failed', checkOnly: false, invalidations: 0 },
  ])('invalidates describes $invalidations times when status is $status and checkOnly is $checkOnly', async (testCase) => {
    const { status, checkOnly, invalidations } = testCase;
    checkMetadataResults.mockResolvedValue({ done: true, status, checkOnly });

    await pollMetadataResultsUntilDone(org, 'id', { interval: 1 });

    expect(invalidateDescribeCache).toHaveBeenCalledTimes(invalidations);
  });

  it('invalidates describes before the results are published', async () => {
    checkMetadataResults
      .mockResolvedValueOnce({ done: false, status: 'InProgress' })
      .mockResolvedValueOnce({ done: true, status: 'Succeeded' });
    const events: string[] = [];
    invalidateDescribeCache.mockImplementation(async (invalidatedOrg) => events.push(`invalidated ${invalidatedOrg.uniqueId}`));

    await pollMetadataResultsUntilDone(org, 'id', { interval: 1, onChecked: ({ status }) => events.push(status) });

    expect(events).toEqual(['InProgress', 'invalidated org', 'Succeeded']);
  });
});
