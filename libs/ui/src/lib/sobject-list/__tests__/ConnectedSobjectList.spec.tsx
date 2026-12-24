import { describeGlobal } from '@jetstream/shared/data';
import { DescribeGlobalSObjectResult, SalesforceOrgUi } from '@jetstream/types';
import { act, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ConnectedSobjectList } from '../ConnectedSobjectList';
import { ConnectedSobjectListMultiSelect } from '../ConnectedSobjectListMultiSelect';

vi.mock('@jetstream/ui/app-state', () => ({ fromAppState: {} }));
vi.mock('@jetstream/ui/db', () => ({ recentHistoryItemsDb: {} }));
vi.mock('@jetstream/shared/data', () => ({ describeGlobal: vi.fn(), clearCacheForOrg: vi.fn() }));
vi.mock('../SobjectList', () => ({ SobjectList: () => null }));
vi.mock('../SobjectListMultiSelect', () => ({ SobjectListMultiSelect: () => null }));

type DescribeResponse = Awaited<ReturnType<typeof describeGlobal>>;

const orgA = { uniqueId: 'org-a' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b' } as SalesforceOrgUi;

let pendingRequests: { org: SalesforceOrgUi; isTooling?: boolean; resolve: (names: string[]) => void; reject: (error: Error) => void }[];

/** Clears the list on an org or api change, like every page that renders these components */
function Harness({ org, isTooling = false, multiSelect }: { org: SalesforceOrgUi; isTooling?: boolean; multiSelect: boolean }) {
  const [sobjects, setSobjects] = useState<DescribeGlobalSObjectResult[] | null>(null);
  useEffect(() => {
    setSobjects(null);
  }, [org, isTooling]);
  const list = multiSelect ? (
    <ConnectedSobjectListMultiSelect
      selectedOrg={org}
      sobjects={sobjects}
      selectedSObjects={[]}
      filterFn={() => true}
      onSobjects={setSobjects}
      onSelectedSObjects={vi.fn()}
    />
  ) : (
    <ConnectedSobjectList
      selectedOrg={org}
      isTooling={isTooling}
      sobjects={sobjects}
      selectedSObject={null}
      filterFn={() => true}
      onSobjects={setSobjects}
      onSelectedSObject={vi.fn()}
    />
  );
  return (
    <>
      <output>{sobjects?.map(({ name }) => name).join(', ') ?? 'Not loaded'}</output>
      {list}
    </>
  );
}

const getLoadedNames = () => screen.getByRole('status').textContent;

beforeEach(() => {
  pendingRequests = [];
  vi.mocked(describeGlobal).mockImplementation(
    (org, isTooling) =>
      new Promise((resolve, reject) => {
        pendingRequests.push({
          org,
          isTooling,
          resolve: (names) => resolve({ data: { sobjects: names.map((name) => ({ name, label: name })) } } as DescribeResponse),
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
});

test('ConnectedSobjectList ignores the standard objects when the query type changes during a describe', async () => {
  const { rerender } = render(<Harness org={orgA} multiSelect={false} />);
  rerender(<Harness org={orgA} isTooling multiSelect={false} />);
  expect(pendingRequests.map(({ isTooling }) => isTooling)).toEqual([false, true]);

  await act(async () => pendingRequests[1].resolve(['ApexClass']));
  await act(async () => pendingRequests[0].resolve(['Account']));

  expect(getLoadedNames()).toBe('ApexClass');
});
