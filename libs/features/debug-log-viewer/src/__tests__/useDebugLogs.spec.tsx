import { query } from '@jetstream/shared/data';
import type { ApexLog, SalesforceOrgUi } from '@jetstream/types';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('fetches nothing without an org', async () => {
    const { result } = renderHook(() => useDebugLogs(null, { limit: 100 }));

    expect(mockQuery).not.toHaveBeenCalled();
    expect(result.current.lastChecked).toBeUndefined();
  });
});
