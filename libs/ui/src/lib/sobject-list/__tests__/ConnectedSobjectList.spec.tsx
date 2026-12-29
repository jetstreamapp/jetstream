import { describeGlobal, getDescribeCacheVersion, invalidateDescribeCache, onCachedMetadataChanged } from '@jetstream/shared/data';
import { useNonInitialEffect } from '@jetstream/shared/ui-utils';
import { axeScan } from '@jetstream/test-utils';
import { DescribeGlobalSObjectResult, SalesforceOrgUi } from '@jetstream/types';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ConnectedSobjectList } from '../ConnectedSobjectList';
import { ConnectedSobjectListMultiSelect } from '../ConnectedSobjectListMultiSelect';

vi.mock('@jetstream/ui/app-state', () => ({ fromAppState: {} }));
vi.mock('@jetstream/ui/db', () => ({ recentHistoryItemsDb: {} }));
vi.mock('@jetstream/shared/data', () => ({
  describeGlobal: vi.fn(),
  getDescribeCacheVersion: vi.fn(),
  invalidateDescribeCache: vi.fn(),
  recheckCachedMetadata: vi.fn(),
  onUserReturned: vi.fn(() => () => undefined),
  onCachedMetadataChanged: vi.fn(() => () => undefined),
}));
vi.mock('../SobjectList', () => ({
  SobjectList: ({ errorMessage }: { errorMessage: string | null }) => <div data-testid="error">{errorMessage}</div>,
}));
vi.mock('../SobjectListMultiSelect', () => ({
  SobjectListMultiSelect: ({ errorMessage }: { errorMessage: string | null }) => <div data-testid="error">{errorMessage}</div>,
}));

type DescribeResponse = Awaited<ReturnType<typeof describeGlobal>>;

const orgA = { uniqueId: 'org-a' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b' } as SalesforceOrgUi;

let pendingRequests: { org: SalesforceOrgUi; isTooling?: boolean; resolve: (names: string[]) => void; reject: (error: Error) => void }[];

const toSobjects = (names: string[]) => names.map((name) => ({ name, label: name })) as DescribeGlobalSObjectResult[];

interface HarnessProps {
  org: SalesforceOrgUi;
  isTooling?: boolean;
  multiSelect: boolean;
  initialSobjects?: DescribeGlobalSObjectResult[] | null;
  initialSelected?: string[];
  filterReady?: boolean;
  onRefresh?: () => void;
}

/** Clears the list on an org or api change, like every page that renders these components */
function Harness({
  org,
  isTooling = false,
  multiSelect,
  initialSobjects = null,
  initialSelected = [],
  filterReady,
  onRefresh,
}: HarnessProps) {
  const [sobjects, setSobjects] = useState<DescribeGlobalSObjectResult[] | null>(initialSobjects);
  const [selected, setSelected] = useState(initialSelected);
  useNonInitialEffect(() => {
    setSobjects(null);
  }, [org, isTooling]);
  const list = multiSelect ? (
    <ConnectedSobjectListMultiSelect
      selectedOrg={org}
      sobjects={sobjects}
      selectedSObjects={selected}
      filterFn={() => true}
      filterReady={filterReady}
      onSobjects={setSobjects}
      onSelectedSObjects={setSelected}
      onRefresh={onRefresh}
    />
  ) : (
    <ConnectedSobjectList
      selectedOrg={org}
      isTooling={isTooling}
      sobjects={sobjects}
      selectedSObject={toSobjects(selected)[0]}
      filterFn={() => true}
      onSobjects={setSobjects}
      onSelectedSObject={(sobject) => setSelected(sobject ? [sobject.name] : [])}
      onRefreshSelected={onRefresh}
    />
  );
  return (
    <>
      <div data-testid="loaded">{sobjects?.map(({ name }) => name).join(', ') ?? 'Not loaded'}</div>
      <div data-testid="selected">{selected.join(', ')}</div>
      {list}
    </>
  );
}

const getLoadedNames = () => screen.getByTestId('loaded').textContent;
const getSelected = () => screen.getByTestId('selected').textContent;
const getError = () => screen.getByTestId('error').textContent;
const clickRefresh = () => act(async () => fireEvent.click(screen.getByTestId('sobject-list-refresh')));

beforeEach(() => {
  vi.clearAllMocks();
  pendingRequests = [];
  vi.mocked(getDescribeCacheVersion).mockReturnValue(0);
  vi.mocked(describeGlobal).mockImplementation(
    (org, isTooling) =>
      new Promise((resolve, reject) => {
        pendingRequests.push({
          org,
          isTooling,
          resolve: (names) => resolve({ data: { sobjects: toSobjects(names) } } as DescribeResponse),
          reject,
        });
      }),
  );
});

describe.each([
  { component: 'ConnectedSobjectList', multiSelect: false },
  { component: 'ConnectedSobjectListMultiSelect', multiSelect: true },
])('$component', ({ multiSelect }) => {
  test('loads the new org and ignores the prior org when the org changes during a describe', async () => {
    const { rerender } = render(<Harness org={orgA} multiSelect={multiSelect} />);
    rerender(<Harness org={orgB} multiSelect={multiSelect} />);

    expect(pendingRequests.map(({ org }) => org.uniqueId)).toEqual(['org-a', 'org-b']);

    await act(async () => pendingRequests[0].resolve(['OrgA__c']));
    expect(getLoadedNames()).toBe('Not loaded');

    await act(async () => pendingRequests[1].resolve(['OrgB__c']));
    expect(getLoadedNames()).toBe('OrgB__c');
    expect(pendingRequests).toHaveLength(2);
  });

  test('loads the new org after the prior org failed to load', async () => {
    const { rerender } = render(<Harness org={orgA} multiSelect={multiSelect} />);
    await act(async () => pendingRequests[0].reject(new Error('Expired session')));

    rerender(<Harness org={orgB} multiSelect={multiSelect} />);

    expect(pendingRequests.map(({ org }) => org.uniqueId)).toEqual(['org-a', 'org-b']);
  });

  describe('refresh', () => {
    async function renderLoaded(props: Partial<HarnessProps> = {}) {
      const onRefresh = vi.fn();
      const allProps = { org: orgA, multiSelect, initialSelected: ['Account'], onRefresh, ...props };
      const { rerender } = render(<Harness {...allProps} />);
      await act(async () => pendingRequests[0].resolve(['Account', 'Contact']));
      return { onRefresh, rerender: (changedProps: Partial<HarnessProps>) => rerender(<Harness {...allProps} {...changedProps} />) };
    }

    test('keeps the objects and the selection while they are reloaded', async () => {
      const { onRefresh } = await renderLoaded();
      await clickRefresh();

      expect(invalidateDescribeCache).toHaveBeenCalledWith(orgA);
      expect(getLoadedNames()).toBe('Account, Contact');
      expect(screen.getByText('Updating…')).toBeTruthy();
      expect((await axeScan(document.body)).violations).toEqual([]);
      expect(onRefresh).not.toHaveBeenCalled();

      await act(async () => pendingRequests[1].resolve(['Account', 'New__c']));
      expect(getLoadedNames()).toBe('Account, New__c');
      expect(getSelected()).toBe('Account');
      expect(screen.queryByText('Updating…')).toBeNull();
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(pendingRequests).toHaveLength(2);
    });

    test('unselects an object that no longer exists', async () => {
      await renderLoaded();
      await clickRefresh();
      await act(async () => pendingRequests[1].resolve(['Contact']));

      expect(getSelected()).toBe('');
    });

    test('keeps the objects and shows the error when they cannot be reloaded', async () => {
      const { onRefresh } = await renderLoaded();
      await clickRefresh();
      await act(async () => pendingRequests[1].reject(new Error('Expired session')));

      expect(getLoadedNames()).toBe('Account, Contact');
      expect(getSelected()).toBe('Account');
      expect(getError()).toBe('Expired session');
      expect(onRefresh).not.toHaveBeenCalled();
      expect(pendingRequests).toHaveLength(2);
    });

    test('ignores the prior org when the org changes', async () => {
      const { rerender, onRefresh } = await renderLoaded();
      await clickRefresh();
      rerender({ org: orgB });
      await act(async () => pendingRequests[1].resolve(['OrgA__c']));
      expect(getLoadedNames()).toBe('Not loaded');
      expect(getSelected()).toBe('Account');

      await act(async () => pendingRequests[2].resolve(['OrgB__c']));
      expect(getLoadedNames()).toBe('OrgB__c');
      expect(onRefresh).not.toHaveBeenCalled();
    });

    test('does not describe the prior org when the org changes before its cache is dropped', async () => {
      const { rerender } = await renderLoaded();
      let finishInvalidate: () => void = () => undefined;
      vi.mocked(invalidateDescribeCache).mockReturnValueOnce(new Promise((resolve) => (finishInvalidate = resolve)));
      await clickRefresh();
      rerender({ org: orgB });
      await act(async () => finishInvalidate());

      expect(pendingRequests.map(({ org }) => org.uniqueId)).toEqual(['org-a', 'org-b']);
    });
  });

  test('reloads objects from an earlier visit if the org changed since', async () => {
    vi.mocked(getDescribeCacheVersion).mockReturnValue(1);
    render(<Harness org={orgA} multiSelect={multiSelect} initialSobjects={toSobjects(['Account'])} />);
    expect(getLoadedNames()).toBe('Account');

    await act(async () => pendingRequests[0].resolve(['Account', 'New__c']));
    expect(getLoadedNames()).toBe('Account, New__c');
    expect(pendingRequests).toHaveLength(1);
  });

  test('keeps objects from an earlier visit if nothing changed', async () => {
    render(<Harness org={orgA} multiSelect={multiSelect} initialSobjects={toSobjects(['Account'])} />);
    expect(pendingRequests).toHaveLength(0);
  });
});

test('ConnectedSobjectListMultiSelect keeps the selection when the objects changed in Salesforce', async () => {
  vi.mocked(onCachedMetadataChanged).mockClear();
  render(<Harness org={orgA} multiSelect initialSelected={['Account']} />);
  await act(async () => pendingRequests[0].resolve(['Account', 'Contact']));

  const [publishChange] = vi.mocked(onCachedMetadataChanged).mock.calls[0];
  act(() => publishChange({ orgUniqueId: orgA.uniqueId, metadata: { type: 'describeGlobal', isTooling: false } }));
  await act(async () => pendingRequests[1].resolve(['Contact']));

  expect(getLoadedNames()).toBe('Contact');
  expect(getSelected()).toBe('Account');
});

test('ConnectedSobjectListMultiSelect reloads the objects each time the filter was reloaded', async () => {
  const { rerender } = render(<Harness org={orgA} multiSelect filterReady={false} />);
  expect(pendingRequests).toHaveLength(0);
  rerender(<Harness org={orgA} multiSelect filterReady />);
  await act(async () => pendingRequests[0].resolve(['Account']));

  rerender(<Harness org={orgA} multiSelect filterReady={false} />);
  expect(getLoadedNames()).toBe('Account');
  rerender(<Harness org={orgA} multiSelect filterReady />);
  await act(async () => pendingRequests[1].resolve(['Account', 'New__c']));

  expect(getLoadedNames()).toBe('Account, New__c');
  expect(pendingRequests).toHaveLength(2);
});

test('ConnectedSobjectList ignores the standard objects when the query type changes during a describe', async () => {
  const { rerender } = render(<Harness org={orgA} multiSelect={false} />);
  rerender(<Harness org={orgA} isTooling multiSelect={false} />);
  expect(pendingRequests.map(({ isTooling }) => isTooling)).toEqual([false, true]);

  await act(async () => pendingRequests[1].resolve(['ApexClass']));
  await act(async () => pendingRequests[0].resolve(['Account']));

  expect(getLoadedNames()).toBe('ApexClass');
});
