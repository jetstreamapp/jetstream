import { query } from '@jetstream/shared/data';
import type { ApexLog, SalesforceOrgUi } from '@jetstream/types';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDebugLogs } from '../useDebugLogs';

vi.mock('@jetstream/shared/data', () => ({ query: vi.fn() }));

const mockQuery = vi.mocked(query);

const org = { uniqueId: 'org-1', userId: '005000000000001' } as SalesforceOrgUi;
const log = { Id: '07L000000000001', LastModifiedDate: '2026-11-29T12:00:00.000Z' } as ApexLog;

describe('useDebugLogs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({ queryResults: { records: [log] } } as Awaited<ReturnType<typeof query>>);
  });

  it('fetches logs when the page first opens', async () => {
    const { result } = renderHook(() => useDebugLogs(org, { limit: 100, userId: org.userId }));

    await waitFor(() => expect(result.current.logs).toEqual([log]));
    expect(result.current.lastChecked).toBeInstanceOf(Date);
  });

  it.each([
    { nextOrg: 'another org', getNextOrg: () => ({ uniqueId: 'org-2', userId: org.userId }) as SalesforceOrgUi },
    { nextOrg: 'no org', getNextOrg: () => null },
  ])('ignores logs for the prior org once $nextOrg is selected', async ({ getNextOrg }) => {
    let resolvePriorOrg: (value: Awaited<ReturnType<typeof query>>) => void = () => undefined;
    mockQuery.mockImplementation((queriedOrg) =>
      queriedOrg.uniqueId === org.uniqueId
        ? new Promise((resolve) => (resolvePriorOrg = resolve))
        : Promise.resolve({ queryResults: { records: [] } } as unknown as Awaited<ReturnType<typeof query>>),
    );
    const { result, rerender } = renderHook(({ selectedOrg }) => useDebugLogs(selectedOrg, { limit: 100 }), {
      initialProps: { selectedOrg: org as SalesforceOrgUi | null },
    });
    await act(async () => rerender({ selectedOrg: getNextOrg() }));
    await act(async () => resolvePriorOrg({ queryResults: { records: [log] } } as Awaited<ReturnType<typeof query>>));

    expect(result.current.logs).toEqual([]);
    expect(result.current.loading).toBe(false);
  });

  describe('polling', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Advances in steps that are shorter than a request, so the hook renders while requests are running */
    async function advance(milliseconds: number) {
      for (let elapsed = 0; elapsed < milliseconds; elapsed += 50) {
        await act(async () => vi.advanceTimersByTimeAsync(50));
      }
    }

    function mockResponse(getResponse: () => Awaited<ReturnType<typeof query>>) {
      mockQuery.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return getResponse();
      });
    }

    const respondWithLog = () => ({ queryResults: { records: [log] } }) as Awaited<ReturnType<typeof query>>;
    const respondWithError = () => {
      throw new Error('Timeout');
    };

    it('polls even if the first request failed', async () => {
      mockResponse(respondWithError);
      const { result } = renderHook(() => useDebugLogs(org, { limit: 100, pollInterval: 1000 }));
      await advance(500);
      expect(result.current.errorMessage).toBe('Timeout');

      mockResponse(respondWithLog);
      await advance(1000);

      expect(result.current.logs).toEqual([log]);
      expect(result.current.errorMessage).toBeNull();
    });

    it('only stops polling after consecutive failures', async () => {
      mockResponse(respondWithError);
      const { result } = renderHook(() => useDebugLogs(org, { limit: 100, pollInterval: 1000 }));
      await advance(20_500);
      mockResponse(respondWithLog);
      await advance(1000);
      mockResponse(respondWithError);
      mockQuery.mockClear();

      await advance(20_000);
      expect(mockQuery).toHaveBeenCalledTimes(20);

      await advance(20_000);
      expect(mockQuery).toHaveBeenCalledTimes(26);

      // A manual refresh that succeeds resumes polling
      mockResponse(respondWithLog);
      act(() => {
        result.current.fetchLogs();
      });
      await advance(500);
      mockQuery.mockClear();
      await advance(2000);
      expect(mockQuery).toHaveBeenCalledTimes(2);
    });
  });

  it('fetches nothing without an org', async () => {
    const { result } = renderHook(() => useDebugLogs(null, { limit: 100 }));

    expect(mockQuery).not.toHaveBeenCalled();
    expect(result.current.lastChecked).toBeUndefined();
  });
});
