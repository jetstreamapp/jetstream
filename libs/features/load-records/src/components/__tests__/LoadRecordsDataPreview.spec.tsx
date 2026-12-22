import { query } from '@jetstream/shared/data';
import { DescribeGlobalSObjectResult, SalesforceOrgUi } from '@jetstream/types';
import { act, render } from '@testing-library/react';
import { createStore, PrimitiveAtom, Provider } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LoadRecordsDataPreview } from '../LoadRecordsDataPreview';

const { countAtomRef } = vi.hoisted(() => ({ countAtomRef: {} as { current: PrimitiveAtom<number | null> } }));

vi.mock('@jetstream/shared/data', () => ({ query: vi.fn() }));
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { fromAppState: {}, applicationCookieState: atom({ serverUrl: '' }), selectSkipFrontdoorAuth: atom(false) };
});
vi.mock('@jetstream/ui-core', async () => {
  const { atom } = await import('jotai');
  countAtomRef.current = atom<number | null>(null);
  return { ErrorBoundaryFallback: () => null, fromLoadRecordsState: { loadExistingRecordCount: countAtomRef.current } };
});

const account = { name: 'Account' } as DescribeGlobalSObjectResult;
const orgA = { uniqueId: 'org-a' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b' } as SalesforceOrgUi;

describe('LoadRecordsDataPreview', () => {
  let pendingRequests: { orgId: string; resolve: (totalSize: number) => void }[];

  beforeEach(() => {
    pendingRequests = [];
    vi.mocked(query).mockImplementation(
      (org) =>
        new Promise((resolve) => {
          pendingRequests.push({
            orgId: org.uniqueId,
            resolve: (totalSize) => resolve({ queryResults: { totalSize } } as Awaited<ReturnType<typeof query>>),
          });
        }),
    );
  });

  it('ignores the record count of the prior org when the same object is selected', async () => {
    const store = createStore();
    const getElement = (org: SalesforceOrgUi) => (
      <Provider store={store}>
        <LoadRecordsDataPreview selectedOrg={org} selectedSObject={account} loadType="UPDATE" data={null} header={null} />
      </Provider>
    );
    const { rerender } = render(getElement(orgA));
    rerender(getElement(orgB));
    expect(pendingRequests.map(({ orgId }) => orgId)).toEqual(['org-a', 'org-b']);

    await act(async () => pendingRequests[0].resolve(100));
    expect(store.get(countAtomRef.current)).toBeNull();

    await act(async () => pendingRequests[1].resolve(5));
    expect(store.get(countAtomRef.current)).toBe(5);
  });
});
