/** @vitest-environment jsdom */
import { genericRequest } from '@jetstream/shared/data';
import { SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeMultiObjectHistory } from '../data-history-capture';
import { LoadMultiObjectRequestWithResult } from '../load-records-multi-object-types';
import { loadIsRunningState, loadRunsState, resetLoadRecordsMultiObjectState } from '../load-records-multi-object.state';
import { useLoadFile } from '../useLoadFile';

/** Requests are held open so the tests control what happens while a load is running */
const { pendingRequests } = vi.hoisted(() => ({ pendingRequests: [] as { resolve: (value: unknown) => void }[] }));

vi.mock('@jetstream/shared/data', () => ({
  genericRequest: vi.fn(
    () =>
      new Promise((resolve) => {
        pendingRequests.push({ resolve });
      }),
  ),
}));

vi.mock('@jetstream/ui/data-history', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui/data-history')>()),
  startDataHistoryEntry: vi.fn(() => ({
    key: 'history',
    setSubmittedCount: vi.fn(),
    writeRequestJson: vi.fn(),
    abandonIfUnsettled: vi.fn(),
  })),
}));

vi.mock('../data-history-capture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../data-history-capture')>()),
  finalizeMultiObjectHistory: vi.fn(async () => undefined),
}));

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;

function buildRequest(graphId: string): LoadMultiObjectRequestWithResult {
  const compositeRequest = [{ method: 'POST', url: '/', referenceId: graphId, body: {} }];
  return {
    key: graphId,
    loading: false,
    started: null,
    finished: null,
    data: [{ graphId, compositeRequest }],
    results: null,
    dataWithResultsByGraphId: { [graphId]: { graphId, isSuccess: null, compositeRequest, compositeResponse: null } },
    recordWithResponseByRefId: {
      [graphId]: {
        referenceId: graphId,
        graphId,
        sobject: 'Account',
        operation: 'INSERT',
        worksheet: 'Sheet1',
        rowIndex: 0,
        response: null,
      },
    },
  } as unknown as LoadMultiObjectRequestWithResult;
}

function respond(requestIdx: number, graphId: string) {
  return act(async () =>
    pendingRequests[requestIdx].resolve({
      graphs: [
        {
          graphId,
          isSuccessful: true,
          graphResponse: { compositeResponse: [{ referenceId: graphId, httpStatusCode: 201, body: { id: `001-${graphId}` } }] },
        },
      ],
    }),
  );
}

function renderLoad(store = createStore()) {
  const wrapper = ({ children }: PropsWithChildren) => <Provider store={store}>{children}</Provider>;
  return { store, ...renderHook(() => useLoadFile(org, 'http://localhost', 'v62.0'), { wrapper }) };
}

describe('useLoadFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pendingRequests.length = 0;
  });

  it('records the outcome of a load that finishes after the page was closed', async () => {
    const { store, result, unmount } = renderLoad();
    await act(async () => void result.current.loadFile([buildRequest('a')]));
    expect(store.get(loadIsRunningState)).toBe(true);

    unmount();
    await respond(0, 'a');

    expect(store.get(loadIsRunningState)).toBe(false);
    const [run] = store.get(loadRunsState);
    expect(run.finishedAt).toBeTruthy();
    expect(run.requests[0].dataWithResultsByGraphId['a'].isSuccess).toBe(true);
    expect(finalizeMultiObjectHistory).toHaveBeenCalledTimes(1);
  });

  it('allows a running load to be cancelled after returning to the page', async () => {
    const { store, result, unmount } = renderLoad();
    await act(async () => void result.current.loadFile([buildRequest('a'), buildRequest('b')]));
    unmount();

    const { result: returnedResult } = renderLoad(store);
    act(() => returnedResult.current.cancel());
    await respond(0, 'a');

    expect(genericRequest).toHaveBeenCalledTimes(1);
    expect(returnedResult.current.loading).toBe(false);
    expect(returnedResult.current.runs[0]).toEqual(expect.objectContaining({ cancelled: true }));
  });

  it('does not add results to the page after it was reset', async () => {
    const { store, result } = renderLoad();
    await act(async () => void result.current.loadFile([buildRequest('a')]));
    act(() => store.set(resetLoadRecordsMultiObjectState));
    await respond(0, 'a');

    expect(store.get(loadRunsState)).toEqual([]);
    expect(finalizeMultiObjectHistory).toHaveBeenCalledTimes(1);
  });
});
