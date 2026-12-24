import { listMetadata, queryAll, queryWithCache } from '@jetstream/shared/data';
import { SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getFullFolderPathByFolderDeveloperName, useListMetadata } from '../useListMetadata';

vi.mock('@jetstream/shared/data', () => ({ listMetadata: vi.fn(), queryAll: vi.fn(), queryWithCache: vi.fn() }));

type ListMetadataResponse = Awaited<ReturnType<typeof listMetadata>>;

const orgA = { uniqueId: 'org-a' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b' } as SalesforceOrgUi;

function buildResponse(type: string, fullName: string) {
  return { data: [{ type, fullName, id: fullName }] } as unknown as ListMetadataResponse;
}

let pendingRequests: { key: string; resolve: (fullName: string) => void; reject: (error: Error) => void }[];

const getNames = (items?: { items: { fullName: string }[] }) => items?.items.map(({ fullName }) => fullName);

describe('useListMetadata', () => {
  beforeEach(() => {
    pendingRequests = [];
    vi.mocked(queryWithCache).mockResolvedValue({ data: { queryResults: { records: [] } } } as unknown as Awaited<
      ReturnType<typeof queryWithCache>
    >);
    vi.mocked(listMetadata).mockImplementation(
      (org, [{ type }]) =>
        new Promise((resolve, reject) => {
          pendingRequests.push({
            key: `${org.uniqueId}:${type}`,
            resolve: (fullName) => resolve(buildResponse(type, fullName)),
            reject,
          });
        }),
    );
  });

  function renderAutoLoad() {
    return renderHook(
      ({ org }) => {
        const value = useListMetadata(org);
        const { loadListMetadata } = value;
        useEffect(() => {
          loadListMetadata([{ type: 'RecordType' }]);
        }, [loadListMetadata]);
        return value;
      },
      { initialProps: { org: orgA } },
    );
  }

  it('drops the prior org and ignores its response when the org changes', async () => {
    const { result, rerender } = renderAutoLoad();
    await act(async () => pendingRequests[0].resolve('Account.OrgA'));
    expect(getNames(result.current.listMetadataItems?.RecordType)).toEqual(['Account.OrgA']);

    act(() => {
      result.current.loadListMetadata([{ type: 'RecordType' }]);
    });
    rerender({ org: orgB });
    expect(pendingRequests.map(({ key }) => key)).toEqual(['org-a:RecordType', 'org-a:RecordType', 'org-b:RecordType']);
    expect(getNames(result.current.listMetadataItems?.RecordType)).toEqual([]);

    await act(async () => pendingRequests[2].resolve('Account.OrgB'));
    await act(async () => pendingRequests[1].resolve('Account.OrgA'));

    expect(getNames(result.current.listMetadataItems?.RecordType)).toEqual(['Account.OrgB']);
    expect(result.current.loading).toBe(false);
  });

  it('ignores a single item refresh for the prior org', async () => {
    const { result, rerender } = renderAutoLoad();
    await act(async () => pendingRequests[0].resolve('Account.OrgA'));
    act(() => {
      result.current.loadListMetadataItem(result.current.listMetadataItems!.RecordType);
    });

    rerender({ org: orgB });
    await act(async () => pendingRequests[2].resolve('Account.OrgB'));
    await act(async () => pendingRequests[1].resolve('Account.OrgA'));

    expect(getNames(result.current.listMetadataItems?.RecordType)).toEqual(['Account.OrgB']);
  });

  it('fetches a retained item again if it was still loading', async () => {
    const { result } = renderHook(() => useListMetadata(orgA));
    act(() => {
      result.current.loadListMetadata([{ type: 'ApexClass' }]);
    });
    act(() => {
      result.current.loadListMetadata([{ type: 'ApexClass' }], { metadataToRetain: result.current.listMetadataItems });
    });

    await act(async () => pendingRequests[1].resolve('MyClass'));

    expect(getNames(result.current.listMetadataItems?.ApexClass)).toEqual(['MyClass']);
    expect(result.current.listMetadataItems?.ApexClass.loading).toBe(false);
  });

  it('flags the item that failed to load', async () => {
    const { result } = renderAutoLoad();
    await act(async () => pendingRequests[0].reject(new Error('Expired session')));

    expect(result.current.listMetadataItems?.RecordType.error).toBe(true);
    expect(result.current.loading).toBe(false);
  });

  it('reports an error if the load as a whole fails', async () => {
    const { result } = renderHook(() => useListMetadata(orgA));
    // Throws before any item is requested
    const types = [null] as unknown as Parameters<typeof result.current.loadListMetadata>[0];
    await act(async () => result.current.loadListMetadata(types));

    expect(result.current.hasError).toBe(true);
    expect(result.current.loading).toBe(false);
  });
});

describe('getFullFolderPathByFolderDeveloperName', () => {
  function mockFolders(folders: { Id: string; DeveloperName: string; ParentId: string | null }[]) {
    vi.mocked(queryAll).mockResolvedValue({ queryResults: { records: folders } } as unknown as Awaited<ReturnType<typeof queryAll>>);
  }

  it('builds the full path when children are returned before their parents', async () => {
    mockFolders([
      { Id: '3', DeveloperName: 'Grandchild', ParentId: '2' },
      { Id: '2', DeveloperName: 'Child', ParentId: '1' },
      { Id: '1', DeveloperName: 'Root', ParentId: null },
    ]);

    expect(await getFullFolderPathByFolderDeveloperName(orgA, 'Report')).toEqual({
      Root: 'Root',
      Child: 'Root/Child',
      Grandchild: 'Root/Child/Grandchild',
    });
  });

  it('omits folders without a complete path to the root', async () => {
    mockFolders([
      { Id: '1', DeveloperName: 'Root', ParentId: null },
      { Id: '3', DeveloperName: 'Grandchild', ParentId: '2' },
      { Id: '2', DeveloperName: 'Orphan', ParentId: 'missing' },
      { Id: '4', DeveloperName: 'CycleA', ParentId: '5' },
      { Id: '5', DeveloperName: 'CycleB', ParentId: '4' },
    ]);

    expect(await getFullFolderPathByFolderDeveloperName(orgA, 'Report')).toEqual({ Root: 'Root' });
  });
});
