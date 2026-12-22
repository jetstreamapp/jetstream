import type { SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryAllRecordsWithCache } from '../query-all-with-cache';

const mocks = vi.hoisted(() => ({ queryAll: vi.fn(), queryWithCache: vi.fn() }));

vi.mock('@jetstream/shared/data', () => mocks);

const org = { uniqueId: 'org-1' } as SalesforceOrgUi;

describe('queryAllRecordsWithCache', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.queryAll.mockResolvedValue({ queryResults: { done: true, records: ['first', 'second'] } });
  });

  it('uses the cached result when it is complete', async () => {
    mocks.queryWithCache.mockResolvedValue({ data: { queryResults: { done: true, records: ['first'] } } });
    expect(await queryAllRecordsWithCache(org, 'SELECT Id FROM User')).toEqual(['first']);
    expect(mocks.queryAll).not.toHaveBeenCalled();
  });

  it('loads every page when the first page is not the full result', async () => {
    mocks.queryWithCache.mockResolvedValue({ data: { queryResults: { done: false, nextRecordsUrl: '/next', records: ['first'] } } });
    expect(await queryAllRecordsWithCache(org, 'SELECT Id FROM User')).toEqual(['first', 'second']);
  });
});
