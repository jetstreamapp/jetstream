import { queryAllWithCache } from '@jetstream/shared/data';
import { SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProfilesAndPermSets } from '../useProfilesAndPermSets';

vi.mock('@jetstream/shared/data', () => ({ queryAllWithCache: vi.fn(), invalidateQueryCache: vi.fn() }));

const orgA = { uniqueId: 'org-a' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b' } as SalesforceOrgUi;

describe('useProfilesAndPermSets', () => {
  let pendingRequests: { orgId: string; resolve: (id: string) => void; reject: (error: Error) => void }[];

  beforeEach(() => {
    pendingRequests = [];
    vi.mocked(queryAllWithCache).mockImplementation(
      (org) =>
        new Promise((resolve, reject) => {
          pendingRequests.push({
            orgId: org.uniqueId,
            resolve: (Id) =>
              resolve({
                data: { queryResults: { records: [{ Id, Name: Id, Label: Id, IsOwnedByProfile: false, IsCustom: true }] } },
              } as unknown as Awaited<ReturnType<typeof queryAllWithCache>>),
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
});
