import type { SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockedHandleRequest } = vi.hoisted(() => ({ mockedHandleRequest: vi.fn() }));

vi.mock('../client-data-data-helper', () => ({
  handleRequest: mockedHandleRequest,
  handleExternalRequest: vi.fn(),
  transformListMetadataResponse: vi.fn(),
}));

import { queryAll, queryAllFromList } from '../client-data';
import { REQUEST_CANCELED_MESSAGE } from '../client-data-errors';

const ORG = { uniqueId: 'org-1' } as unknown as SalesforceOrgUi;

interface Page {
  ids: string[];
  nextRecordsUrl?: string;
  totalSize?: number;
}

/**
 * Responds to the initial query (keyed by its SOQL) and to each queryMore (keyed by its locator) the way the API does.
 * Non-web adapters ignore `signal`, so these responses resolve even after an abort, which is what the paging loops must handle.
 */
function respondWith(pagesByKey: Record<string, Page>, onRequest?: (key: string) => void) {
  mockedHandleRequest.mockImplementation((request: { data?: { query?: string }; params?: { nextRecordsUrl?: string } }) => {
    const key = request.data?.query ?? request.params?.nextRecordsUrl ?? '';
    const page = pagesByKey[key];
    if (!page) {
      throw new Error(`Unexpected request: ${key}`);
    }
    onRequest?.(key);
    const records = page.ids.map((Id) => ({ Id }));
    return Promise.resolve({
      data: {
        queryResults: {
          done: !page.nextRecordsUrl,
          totalSize: page.totalSize ?? records.length,
          records,
          ...(page.nextRecordsUrl ? { nextRecordsUrl: page.nextRecordsUrl } : {}),
        },
      },
    });
  });
}

describe('queryAll', () => {
  beforeEach(() => {
    mockedHandleRequest.mockReset();
  });

  it('pages through every locator', async () => {
    respondWith({
      'SELECT Id FROM Account': { ids: ['1'], nextRecordsUrl: '/next/2', totalSize: 3 },
      '/next/2': { ids: ['2'], nextRecordsUrl: '/next/3', totalSize: 3 },
      '/next/3': { ids: ['3'], totalSize: 3 },
    });

    const { queryResults } = await queryAll(ORG, 'SELECT Id FROM Account');

    expect(queryResults.records.map(({ Id }) => Id)).toEqual(['1', '2', '3']);
    expect(queryResults.done).toBe(true);
  });

  it('rejects without requesting when already canceled', async () => {
    respondWith({ 'SELECT Id FROM Account': { ids: ['1'] } });
    const controller = new AbortController();
    controller.abort();

    await expect(queryAll(ORG, 'SELECT Id FROM Account', false, false, undefined, controller.signal)).rejects.toThrow(
      REQUEST_CANCELED_MESSAGE,
    );
    expect(mockedHandleRequest).not.toHaveBeenCalled();
  });

  it('rejects when canceled during a single page query', async () => {
    const controller = new AbortController();
    respondWith({ 'SELECT Id FROM Account': { ids: ['1'] } }, () => controller.abort());

    await expect(queryAll(ORG, 'SELECT Id FROM Account', false, false, undefined, controller.signal)).rejects.toThrow(
      REQUEST_CANCELED_MESSAGE,
    );
  });

  it('stops paging and skips progress when canceled during the first page', async () => {
    const controller = new AbortController();
    const onProgress = vi.fn();
    respondWith({ 'SELECT Id FROM Account': { ids: ['1'], nextRecordsUrl: '/next/2', totalSize: 2 }, '/next/2': { ids: ['2'] } }, (key) => {
      if (key === 'SELECT Id FROM Account') {
        controller.abort();
      }
    });

    await expect(queryAll(ORG, 'SELECT Id FROM Account', false, false, onProgress, controller.signal)).rejects.toThrow(
      REQUEST_CANCELED_MESSAGE,
    );
    expect(mockedHandleRequest).toHaveBeenCalledTimes(1);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('stops paging when canceled between pages', async () => {
    const controller = new AbortController();
    respondWith(
      {
        'SELECT Id FROM Account': { ids: ['1'], nextRecordsUrl: '/next/2', totalSize: 3 },
        '/next/2': { ids: ['2'], nextRecordsUrl: '/next/3', totalSize: 3 },
        '/next/3': { ids: ['3'], totalSize: 3 },
      },
      (key) => {
        if (key === '/next/2') {
          controller.abort();
        }
      },
    );

    await expect(queryAll(ORG, 'SELECT Id FROM Account', false, false, undefined, controller.signal)).rejects.toThrow(
      REQUEST_CANCELED_MESSAGE,
    );
    expect(mockedHandleRequest).toHaveBeenCalledTimes(2);
  });

  it('rejects when canceled during the last page', async () => {
    const controller = new AbortController();
    respondWith(
      {
        'SELECT Id FROM Account': { ids: ['1'], nextRecordsUrl: '/next/2', totalSize: 2 },
        '/next/2': { ids: ['2'], totalSize: 2 },
      },
      (key) => {
        if (key === '/next/2') {
          controller.abort();
        }
      },
    );

    await expect(queryAll(ORG, 'SELECT Id FROM Account', false, false, undefined, controller.signal)).rejects.toThrow(
      REQUEST_CANCELED_MESSAGE,
    );
  });
});

describe('queryAllFromList', () => {
  beforeEach(() => {
    mockedHandleRequest.mockReset();
  });

  it('does not run the remaining queries once canceled', async () => {
    const controller = new AbortController();
    respondWith({ 'SELECT Id FROM Account WHERE A': { ids: ['1'] }, 'SELECT Id FROM Account WHERE B': { ids: ['2'] } }, () =>
      controller.abort(),
    );

    await expect(
      queryAllFromList(
        ORG,
        ['SELECT Id FROM Account WHERE A', 'SELECT Id FROM Account WHERE B'],
        false,
        false,
        undefined,
        controller.signal,
      ),
    ).rejects.toThrow(REQUEST_CANCELED_MESSAGE);
    expect(mockedHandleRequest).toHaveBeenCalledTimes(1);
  });
});
