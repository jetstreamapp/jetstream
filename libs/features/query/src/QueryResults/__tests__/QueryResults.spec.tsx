import { AsyncJob, SalesforceOrgUi, SalesforceRecord } from '@jetstream/types';
import { fromJetstreamEvents, fromQueryState } from '@jetstream/ui-core';
import { fromAppState } from '@jetstream/ui/app-state';
import { act, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { useEffect } from 'react';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import QueryResults from '../QueryResults';

interface DeferredQuery {
  orgId: string;
  isTooling: boolean;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** Queries are held open so the tests control the order they resolve in */
const { deferredQueries } = vi.hoisted(() => ({ deferredQueries: [] as DeferredQuery[] }));

vi.mock('@jetstream/ui/app-state', async (importOriginal) => {
  const { atom } = await import('jotai');
  const original = await importOriginal<typeof import('@jetstream/ui/app-state')>();
  const selectedOrgState = atom({ uniqueId: 'org-a' });
  return { ...original, selectedOrgState, fromAppState: { ...original.fromAppState, selectedOrgState } };
});

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
  query: vi.fn(
    (org: { uniqueId: string }, _soql: string, isTooling: boolean) =>
      new Promise((resolve, reject) => {
        deferredQueries.push({ orgId: org.uniqueId, isTooling, resolve, reject });
      }),
  ),
}));

vi.mock('@jetstream/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui')>()),
  AutoFullHeightContainer: ({ children }: any) => <div>{children}</div>,
  /** Selects every record, which is only reported while the table is rendered - just like the real one */
  SalesforceRecordDataTable: function MockTable({ org, queryResults, onSelectionChanged }: any) {
    const records: SalesforceRecord[] = queryResults.queryResults.records;
    useEffect(() => onSelectionChanged(records), [onSelectionChanged, records]);
    return (
      <div data-testid="table" data-org={org.uniqueId}>
        {records.map(({ Id }) => Id).join(',')}
      </div>
    );
  },
}));

vi.mock('@jetstream/ui-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui-core')>()),
  QueryHistory: () => null,
  useQueryRestore: () => [vi.fn()],
}));
vi.mock('@jetstream/ui/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/ui/db')>()),
  queryHistoryDb: { saveQueryHistoryItem: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('../useQueryResultsFetchMetadata', () => ({ useQueryResultsFetchMetadata: () => ({}) }));
vi.mock('../QueryResultsSoqlPanel', () => ({ default: () => null }));
vi.mock('../QueryResultsAttachmentDownload', () => ({ default: () => null, binaryCompatibleObjects: new Set() }));
vi.mock('../QueryResultsCopyToClipboard', () => ({ default: () => null }));
vi.mock('../QueryResultsDownloadButton', () => ({ default: () => null }));
vi.mock('../../QueryOptions/IncludeDeletedRecords', () => ({ default: () => null }));
vi.mock('../QueryResultsMoreActions', () => ({
  default: ({ selectedRows, disabled }: any) => (
    <div data-testid="actions" data-selected={selectedRows.length} data-disabled={String(disabled)} />
  ),
}));

const SOQL = 'SELECT Id FROM Account';

function buildResults(ids: string[]) {
  return {
    queryResults: { done: true, totalSize: ids.length, records: ids.map((Id) => ({ Id, attributes: { type: 'Account' } })) },
    parsedQuery: { sObject: 'Account', fields: [{ type: 'Field', field: 'Id' }] },
    columns: { entityName: 'Account', columns: [] },
  };
}

function setup({ isTooling = false } = {}) {
  const store = createStore();
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[{ pathname: '/query/results', state: { soql: SOQL, isTooling } }]}>
        <QueryResults />
      </MemoryRouter>
    </Provider>,
  );
  const selectOrg = (uniqueId: string) =>
    act(async () => store.set(fromAppState.selectedOrgState as any, { uniqueId } as SalesforceOrgUi as any));
  return { store, selectOrg };
}

describe('QueryResults', () => {
  beforeEach(() => {
    deferredQueries.length = 0;
  });

  it('ignores a query for the previous org that finishes after the query for the current org', async () => {
    const { selectOrg } = setup();
    await waitFor(() => expect(deferredQueries).toHaveLength(1));
    await selectOrg('org-b');
    expect(deferredQueries.map(({ orgId }) => orgId)).toEqual(['org-a', 'org-b']);

    await act(async () => deferredQueries[1].resolve(buildResults(['from-org-b'])));
    await act(async () => deferredQueries[0].resolve(buildResults(['from-org-a'])));

    expect(screen.getByTestId('table').textContent).toBe('from-org-b');
  });

  it('keeps loading when a superseded query finishes or fails first', async () => {
    const { selectOrg } = setup();
    await waitFor(() => expect(deferredQueries).toHaveLength(1));
    await selectOrg('org-b');

    await act(async () => deferredQueries[0].reject(new Error('org-a failed')));

    expect(screen.queryByText('org-a failed')).toBeNull();
    expect(screen.getByTestId('actions').getAttribute('data-disabled')).toBe('true');
  });

  it.each([
    ['returns no records', (deferred: DeferredQuery) => deferred.resolve(buildResults([]))],
    ['fails', (deferred: DeferredQuery) => deferred.reject(new Error('failed'))],
  ])('clears the selected rows when the next query %s', async (_label, settle) => {
    const { selectOrg } = setup();
    await waitFor(() => expect(deferredQueries).toHaveLength(1));
    await act(async () => deferredQueries[0].resolve(buildResults(['001', '002'])));
    expect(screen.getByTestId('actions').getAttribute('data-selected')).toBe('2');

    await selectOrg('org-b');
    await act(async () => settle(deferredQueries[1]));

    expect(screen.getByTestId('actions').getAttribute('data-disabled')).toBe('false');
    expect(screen.getByTestId('actions').getAttribute('data-selected')).toBe('0');
  });

  it('refreshes with the same API after a delete job finishes', async () => {
    const { store } = setup({ isTooling: true });
    await waitFor(() => expect(deferredQueries).toHaveLength(1));
    await act(async () => deferredQueries[0].resolve(buildResults(['001'])));

    await act(async () => fromJetstreamEvents.emit({ type: 'jobFinished', payload: { type: 'BulkDelete' } as AsyncJob }));

    expect(deferredQueries.map(({ isTooling }) => isTooling)).toEqual([true, true]);
    expect(store.get(fromQueryState.isTooling)).toBe(true);
  });
});
