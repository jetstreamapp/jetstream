import { describeGlobal, invalidateDescribeCache, onCachedMetadataChanged } from '@jetstream/shared/data';
import { DescribeGlobalSObjectResult, SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import { atom, createStore, PrimitiveAtom, Provider, useAtom } from 'jotai';
import { PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useConnectedSobjects } from '../useConnectedSobjects';

// Only the request is mocked, so that the version of the describe cache is the real one
vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  describeGlobal: vi.fn(),
  onCachedMetadataChanged: vi.fn(() => () => undefined),
}));

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;
const otherOrg = { uniqueId: 'org-2' } as SalesforceOrgUi;
const filterFn = () => true;

function mockSobjects(names: string[]) {
  vi.mocked(describeGlobal).mockResolvedValue({ data: { sobjects: names.map((name) => ({ name, label: name })) } } as Awaited<
    ReturnType<typeof describeGlobal>
  >);
}

/** Keeps the list in state that outlives the page, like most pages do */
function usePage(sobjectsState: PrimitiveAtom<DescribeGlobalSObjectResult[] | null>, onReloaded: () => void) {
  const [sobjects, setSobjects] = useAtom(sobjectsState);
  const list = useConnectedSobjects({
    selectedOrg: org,
    sobjects,
    shouldLoad: !sobjects,
    filterFn,
    onSobjects: setSobjects,
    onReloaded,
  });
  return { ...list, names: sobjects?.map(({ name }) => name) ?? null };
}

function setup() {
  const store = createStore();
  const sobjectsState = atom<DescribeGlobalSObjectResult[] | null>(null);
  const onReloaded = vi.fn();
  const wrapper = ({ children }: PropsWithChildren) => <Provider store={store}>{children}</Provider>;
  /** Every request is answered when this returns */
  const visitPage = async () => {
    const page = renderHook(() => usePage(sobjectsState, onReloaded), { wrapper });
    await act(async () => undefined);
    return page;
  };
  return { visitPage, onReloaded };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSobjects(['Account']);
});

describe('returning to a page', () => {
  it('reloads the objects when the org changed since the last visit', async () => {
    const { visitPage, onReloaded } = setup();
    const firstVisit = await visitPage();
    expect(firstVisit.result.current.names).toEqual(['Account']);
    firstVisit.unmount();

    mockSobjects(['Account', 'New__c']);
    await invalidateDescribeCache(org);
    const secondVisit = await visitPage();

    expect(secondVisit.result.current.names).toEqual(['Account', 'New__c']);
    expect(describeGlobal).toHaveBeenCalledTimes(2);
    expect(onReloaded).toHaveBeenCalledTimes(1);

    // The new list is up to date
    secondVisit.unmount();
    await visitPage();
    expect(describeGlobal).toHaveBeenCalledTimes(2);
  });

  it('keeps the objects when only another org changed', async () => {
    const { visitPage } = setup();
    const firstVisit = await visitPage();
    firstVisit.unmount();

    await invalidateDescribeCache(otherOrg);
    const { result } = await visitPage();

    expect(result.current.names).toEqual(['Account']);
    expect(describeGlobal).toHaveBeenCalledTimes(1);
  });
});

it('loads the objects when the user tries again after the first load failed', async () => {
  vi.mocked(describeGlobal).mockRejectedValueOnce(new Error('Expired session'));
  const { visitPage, onReloaded } = setup();
  const { result } = await visitPage();
  expect(result.current).toMatchObject({ names: null, loading: false, errorMessage: 'Expired session' });
  // It is up to the user to try again
  expect(describeGlobal).toHaveBeenCalledTimes(1);

  await act(async () => result.current.refresh());

  expect(result.current).toMatchObject({ names: ['Account'], loading: false, errorMessage: null });
  expect(result.current.updatedAt).toBeTruthy();
  expect(describeGlobal).toHaveBeenCalledTimes(2);
  expect(onReloaded).not.toHaveBeenCalled();
});

describe('when the objects changed in Salesforce', () => {
  async function setupOpenPage() {
    const { visitPage, onReloaded } = setup();
    const page = await visitPage();
    const [publishChange] = vi.mocked(onCachedMetadataChanged).mock.calls[0];
    const change = (isTooling = false) =>
      act(async () => publishChange({ orgUniqueId: org.uniqueId, metadata: { type: 'describeGlobal', isTooling } }));
    return { ...page, change, onReloaded };
  }

  it('updates the list of an open page without a loading state', async () => {
    const { result, change, onReloaded } = await setupOpenPage();
    let answer: () => void = () => undefined;
    vi.mocked(describeGlobal).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = () => resolve({ data: { sobjects: [{ name: 'New__c', label: 'New__c' }] } } as Awaited<ReturnType<typeof describeGlobal>>);
      }),
    );

    await change();
    expect(result.current).toMatchObject({ names: ['Account'], loading: false });
    await act(async () => answer());

    expect(result.current).toMatchObject({ names: ['New__c'], loading: false });
    expect(onReloaded).toHaveBeenCalledExactlyOnceWith(expect.anything(), { isBackground: true });
  });

  it('keeps the list without an error when it cannot be updated', async () => {
    const { result, change } = await setupOpenPage();
    vi.mocked(describeGlobal).mockRejectedValueOnce(new Error('Expired session'));

    await change();

    expect(result.current).toMatchObject({ names: ['Account'], loading: false, errorMessage: null });
  });

  it('ignores changes to the tooling objects', async () => {
    const { change } = await setupOpenPage();

    await change(true);

    expect(describeGlobal).toHaveBeenCalledTimes(1);
  });
});
