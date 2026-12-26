import { describeMetadata } from '@jetstream/shared/data';
import { SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDescribeMetadata } from '../useDescribeMetadata';

vi.mock('@jetstream/shared/data', () => ({ describeMetadata: vi.fn(), invalidateMetadataDescribeCache: vi.fn() }));

type DescribeMetadataResponse = Awaited<ReturnType<typeof describeMetadata>>;

const orgA = { uniqueId: 'org-a' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b' } as SalesforceOrgUi;

describe('useDescribeMetadata', () => {
  let pendingRequests: { orgId: string; resolve: (xmlName: string) => void; reject: (error: Error) => void }[];

  beforeEach(() => {
    pendingRequests = [];
    vi.mocked(describeMetadata).mockImplementation(
      (org) =>
        new Promise((resolve, reject) => {
          pendingRequests.push({
            orgId: org.uniqueId,
            resolve: (xmlName) => resolve({ data: { metadataObjects: [{ xmlName }] } } as unknown as DescribeMetadataResponse),
            reject,
          });
        }),
    );
  });

  it.each([
    { outcome: 'a response', settle: () => pendingRequests[0].resolve('OrgAType') },
    { outcome: 'an error', settle: () => pendingRequests[0].reject(new Error('Expired session')) },
  ])('ignores $outcome for the prior org', async ({ settle }) => {
    const { result, rerender } = renderHook(({ org }) => useDescribeMetadata(org), { initialProps: { org: orgA } });
    rerender({ org: orgB });
    expect(pendingRequests.map(({ orgId }) => orgId)).toEqual(['org-a', 'org-b']);

    await act(async () => settle());
    expect(result.current.loading).toBe(true);
    expect(result.current.hasError).toBe(false);
    expect(result.current.metadataItems).toBeUndefined();

    await act(async () => pendingRequests[1].resolve('OrgBType'));
    expect(result.current.loading).toBe(false);
    expect(result.current.metadataItems).toEqual(['OrgBType']);
  });
});
