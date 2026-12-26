import type { DeployResult, SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pollMetadataResultsUntilDone } from '../shared-ui-utils';

const { checkMetadataResults, invalidateDescribeCache, invalidateListMetadataCache } = vi.hoisted(() => ({
  checkMetadataResults: vi.fn(),
  invalidateDescribeCache: vi.fn(),
  invalidateListMetadataCache: vi.fn(),
}));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkMetadataResults,
  invalidateDescribeCache,
  invalidateListMetadataCache,
}));

const org = { uniqueId: 'org' } as SalesforceOrgUi;

describe('pollMetadataResultsUntilDone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateDescribeCache.mockResolvedValue(undefined);
    invalidateListMetadataCache.mockResolvedValue(undefined);
  });

  it.each<{ status: DeployResult['status']; checkOnly: boolean; invalidations: number }>([
    { status: 'Succeeded', checkOnly: false, invalidations: 1 },
    { status: 'SucceededPartial', checkOnly: false, invalidations: 1 },
    { status: 'Succeeded', checkOnly: true, invalidations: 0 },
    { status: 'Failed', checkOnly: false, invalidations: 0 },
  ])('drops cached metadata $invalidations times when status is $status and checkOnly is $checkOnly', async (testCase) => {
    const { status, checkOnly, invalidations } = testCase;
    checkMetadataResults.mockResolvedValue({ done: true, status, checkOnly });

    await pollMetadataResultsUntilDone(org, 'id', { interval: 1 });

    expect(invalidateDescribeCache).toHaveBeenCalledTimes(invalidations);
    expect(invalidateListMetadataCache).toHaveBeenCalledTimes(invalidations);
  });

  it('drops cached metadata before the results are published', async () => {
    checkMetadataResults
      .mockResolvedValueOnce({ done: false, status: 'InProgress' })
      .mockResolvedValueOnce({ done: true, status: 'Succeeded' });
    const events: string[] = [];
    invalidateDescribeCache.mockImplementation(async (invalidatedOrg) => events.push(`describes ${invalidatedOrg.uniqueId}`));
    // Each one rewrites the org's whole cache, so they would undo each other if they were not run one at a time
    invalidateListMetadataCache.mockImplementation(async (invalidatedOrg) => {
      events.push('lists started');
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`lists ${invalidatedOrg.uniqueId}`);
    });

    await pollMetadataResultsUntilDone(org, 'id', { interval: 1, onChecked: ({ status }) => events.push(status) });

    expect(events).toEqual(['InProgress', 'lists started', 'lists org', 'describes org', 'Succeeded']);
  });
});
