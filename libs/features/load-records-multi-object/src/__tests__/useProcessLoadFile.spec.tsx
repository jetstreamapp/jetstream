/** @vitest-environment jsdom */
import { SalesforceOrgUi } from '@jetstream/types';
import { fireToast } from '@jetstream/ui';
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { PropsWithChildren } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { datasetsState, fileParsingState, resetLoadRecordsMultiObjectState } from '../load-records-multi-object.state';
import { useProcessLoadFile } from '../useProcessLoadFile';

/** Parses are held open so the tests control the order they finish in */
const { pendingParses } = vi.hoisted(() => ({
  pendingParses: [] as { resolve: (value: unknown) => void; reject: (error: Error) => void }[],
}));

vi.mock('@jetstream/ui', () => ({ fireToast: vi.fn() }));

vi.mock('../load-records-multi-object-utils', () => ({
  getRecordCount: () => 0,
  buildDataGraph: () => ({ requests: [], errors: [], groupsByRefId: {} }),
  parseWorkbook: vi.fn(
    () =>
      new Promise((resolve, reject) => {
        pendingParses.push({ resolve, reject });
      }),
  ),
}));

const buildResult = (worksheet: string) => ({ datasets: [{ worksheet, errors: [] }], workbookErrors: [] });

function renderParse() {
  const store = createStore();
  const wrapper = ({ children }: PropsWithChildren) => <Provider store={store}>{children}</Provider>;
  const { result, unmount } = renderHook(() => useProcessLoadFile({ uniqueId: 'org-1' } as SalesforceOrgUi, 'v62.0'), { wrapper });
  return {
    store,
    unmount,
    startParse: () => act(async () => void result.current.processFile(new ArrayBuffer(1))),
    getWorksheets: () => store.get(datasetsState)?.map(({ worksheet }) => worksheet),
  };
}

describe('useProcessLoadFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pendingParses.length = 0;
  });

  it('stops loading when the page is closed while a file is parsing', async () => {
    const { store, startParse, unmount, getWorksheets } = renderParse();
    await startParse();
    unmount();
    await act(async () => pendingParses[0].resolve(buildResult('Sheet1')));

    expect(store.get(fileParsingState)).toBe(false);
    expect(getWorksheets()).toEqual(['Sheet1']);
  });

  it('discards a parse that finishes after the page was reset', async () => {
    const { store, startParse } = renderParse();
    await startParse();
    act(() => store.set(resetLoadRecordsMultiObjectState));
    await act(async () => pendingParses[0].resolve(buildResult('Sheet1')));

    expect(store.get(datasetsState)).toBeNull();
  });

  it('keeps the newest file when an earlier parse finishes last', async () => {
    const { store, startParse, getWorksheets } = renderParse();
    await startParse();
    await startParse();
    await act(async () => pendingParses[1].resolve(buildResult('Newest')));
    await act(async () => pendingParses[0].reject(new Error('failed')));

    expect(getWorksheets()).toEqual(['Newest']);
    expect(store.get(fileParsingState)).toBe(false);
    expect(fireToast).not.toHaveBeenCalled();
  });
});
