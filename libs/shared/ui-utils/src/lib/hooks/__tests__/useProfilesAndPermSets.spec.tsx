import { CachedMetadata, onCachedMetadataChanged, queryAllWithCacheAndRevalidate } from '@jetstream/shared/data';
import { SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProfilesAndPermSets } from '../useProfilesAndPermSets';

vi.mock('@jetstream/shared/data', () => ({
  queryAllWithCacheAndRevalidate: vi.fn(),
  invalidateQueryCache: vi.fn(),
  recheckCachedMetadata: vi.fn(),
  onUserReturned: vi.fn(() => () => undefined),
  onCachedMetadataChanged: vi.fn(() => () => undefined),
}));

const orgA = { uniqueId: 'org-a' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b' } as SalesforceOrgUi;

describe('useProfilesAndPermSets', () => {
  let pendingRequests: { orgId: string; resolve: (id: string) => void; reject: (error: Error) => void }[];

  beforeEach(() => {
    pendingRequests = [];
    vi.mocked(queryAllWithCacheAndRevalidate).mockImplementation(
      (org) =>
        new Promise((resolve, reject) => {
          pendingRequests.push({
            orgId: org.uniqueId,
            resolve: (Id) =>
              resolve({
                data: {
                  queryResults: {
                    records: [
                      Id.includes('profile')
                        ? { Id, Name: Id, Label: Id, IsOwnedByProfile: true, ProfileId: Id, Profile: { Id, Name: Id }, IsCustom: true }
                        : { Id, Name: Id, Label: Id, IsOwnedByProfile: false, IsCustom: true },
                    ],
                  },
                },
              } as unknown as Awaited<ReturnType<typeof queryAllWithCacheAndRevalidate>>),
            reject,
          });
        }),
    );
  });

  function setup() {
    return renderHook(({ org }) => useProfilesAndPermSets(org), { initialProps: { org: orgA } });
  }

  const getIds = (items: { id: string }[] | null) => items?.map(({ id }) => id);

  it('ignores a response for the prior org that arrives last', async () => {
    const { result, rerender } = setup();
    rerender({ org: orgB });
    expect(pendingRequests.map(({ orgId }) => orgId)).toEqual(['org-a', 'org-b']);

    await act(async () => pendingRequests[1].resolve('org-b-perm-set'));
    await act(async () => pendingRequests[0].resolve('org-a-perm-set'));

    expect(getIds(result.current.permissionSets)).toEqual(['org-b-perm-set']);
  });

  it('does not keep the prior org items when the new org fails to load', async () => {
    const { result, rerender } = setup();
    await act(async () => pendingRequests[0].resolve('org-a-perm-set'));
    expect(getIds(result.current.permissionSets)).toEqual(['org-a-perm-set']);

    rerender({ org: orgB });
    await act(async () => pendingRequests[1].reject(new Error('Expired session')));

    expect(result.current.hasError).toBe(true);
    expect(result.current.permissionSets).toBeNull();
    expect(result.current.profiles).toBeNull();
  });

  it('keeps the current items while they are refreshed, and if that fails', async () => {
    const { result } = renderHook(() => useProfilesAndPermSets(orgA));
    await act(async () => pendingRequests[0].resolve('profile'));
    expect(result.current).toMatchObject({ loading: false, isReloading: false });

    await act(async () => void result.current.fetchMetadata(true));
    expect(getIds(result.current.profiles)).toEqual(['profile']);
    expect(result.current).toMatchObject({ loading: false, isReloading: true });

    await act(async () => pendingRequests[1].reject(new Error('Expired session')));
    expect(getIds(result.current.profiles)).toEqual(['profile']);
    expect(result.current).toMatchObject({ isReloading: false, hasError: true });

    await act(async () => void result.current.fetchMetadata());
    await act(async () => pendingRequests[2].resolve('new-profile'));
    expect(getIds(result.current.profiles)).toEqual(['new-profile']);
    expect(result.current).toMatchObject({ isReloading: false, hasError: false });
  });

  describe('when they changed in Salesforce', () => {
    async function setupChanged() {
      vi.mocked(onCachedMetadataChanged).mockClear();
      const view = setup();
      await act(async () => pendingRequests[0].resolve('perm-set'));
      const metadata: CachedMetadata = {
        type: 'query',
        soql: vi.mocked(queryAllWithCacheAndRevalidate).mock.lastCall?.[1] ?? '',
        isTooling: false,
      };
      const [publishChange] = vi.mocked(onCachedMetadataChanged).mock.calls[0];
      act(() => publishChange({ orgUniqueId: 'org-b', metadata }));
      expect(pendingRequests).toHaveLength(1);
      act(() => publishChange({ orgUniqueId: 'org-a', metadata }));
      expect(pendingRequests).toHaveLength(2);
      return view;
    }

    it('keeps showing the current items until the new ones are loaded', async () => {
      const { result } = await setupChanged();
      expect(getIds(result.current.permissionSets)).toEqual(['perm-set']);

      expect(result.current.loading).toBe(false);

      await act(async () => pendingRequests[1].resolve('new-perm-set'));

      expect(getIds(result.current.permissionSets)).toEqual(['new-perm-set']);
    });

    it('keeps the current items when the new ones cannot be loaded', async () => {
      const { result } = await setupChanged();

      await act(async () => pendingRequests[1].reject(new Error('Expired session')));

      expect(getIds(result.current.permissionSets)).toEqual(['perm-set']);
      expect(result.current.hasError).toBe(false);
    });
  });
});
