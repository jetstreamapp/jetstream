/* eslint-disable import/first -- vi.mock calls must be evaluated before the modules they intercept are imported */
import type { SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockQueryAll, mockSaveFile, mockPrepareCsvFile, selectedOrgState } = await vi.hoisted(async () => {
  const { atom } = await import('jotai');
  return {
    mockQueryAll: vi.fn(),
    mockSaveFile: vi.fn(),
    mockPrepareCsvFile: vi.fn(),
    selectedOrgState: atom({ uniqueId: 'org-1', label: 'org-1' } as unknown as SalesforceOrgUi),
  };
});

vi.mock('@jetstream/shared/data', () => ({ queryAll: mockQueryAll }));

vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/ui-utils')>()),
  prepareCsvFile: mockPrepareCsvFile,
  saveFile: mockSaveFile,
}));

// The real atoms load the user profile from the server
vi.mock('@jetstream/ui/app-state', () => ({ selectedOrgState }));

/**
 * The real grid is virtualized and needs layout. This stand-in keeps the parts the page depends on: it reports the rows it
 * shows, and has a column filter of its own that only a remount clears.
 */
vi.mock('../SetupAuditTrailTable', async () => {
  const { useEffect, useMemo, useState } = await import('react');
  function FakeSetupAuditTrailTable({
    rows,
    onSortedAndFilteredRowsChange,
  }: {
    rows: SetupAuditTrailRow[];
    onSortedAndFilteredRowsChange: (rows: readonly SetupAuditTrailRow[]) => void;
  }) {
    const [onlyFirstRow, setOnlyFirstRow] = useState(false);
    const visibleRows = useMemo(() => (onlyFirstRow ? rows.slice(0, 1) : rows), [rows, onlyFirstRow]);
    useEffect(() => {
      onSortedAndFilteredRowsChange(visibleRows);
    }, [visibleRows, onSortedAndFilteredRowsChange]);
    return (
      <div>
        <button type="button" onClick={() => setOnlyFirstRow(true)}>
          Apply column filter
        </button>
        <ul aria-label="rows">
          {visibleRows.map(({ Id, description }) => (
            <li key={Id}>{description}</li>
          ))}
        </ul>
      </div>
    );
  }
  return { default: FakeSetupAuditTrailTable };
});

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { SetupAuditTrailRecord, SetupAuditTrailRow } from '../setup-audit-trail.types';
import { SetupAuditTrail } from '../SetupAuditTrail';

function record(id: string, overrides: Partial<SetupAuditTrailRecord> = {}): SetupAuditTrailRecord {
  return {
    Id: id,
    Action: 'createdCustomField',
    Section: 'Customize Accounts',
    Display: `Change ${id}`,
    CreatedDate: '2026-11-01T00:00:00.000Z',
    CreatedBy: { Name: 'Jane Admin', Username: 'jane@example.com' },
    DelegateUser: null,
    ResponsibleNamespacePrefix: null,
    ...overrides,
  };
}

function respondWith(records: SetupAuditTrailRecord[]) {
  return { queryResults: { done: true, totalSize: records.length, records } };
}

/** A queryAll call that resolves (or rejects) when the test says so, and records whether it was canceled */
function deferredQuery() {
  let resolve: (records: SetupAuditTrailRecord[]) => void = () => undefined;
  let signal: AbortSignal | undefined;
  mockQueryAll.mockImplementationOnce((_org, _soql, _isTooling, _includeDeleted, _onProgress, querySignal: AbortSignal) => {
    signal = querySignal;
    return new Promise((resolvePromise, rejectPromise) => {
      resolve = (records) => resolvePromise(respondWith(records));
      querySignal.addEventListener('abort', () => rejectPromise(new Error('Canceled')));
    });
  });
  return {
    resolve: (records: SetupAuditTrailRecord[]) => act(async () => resolve(records)),
    get signal() {
      return signal;
    },
  };
}

function renderPage() {
  const store = createStore();
  render(
    <Provider store={store}>
      <SetupAuditTrail />
    </Provider>,
  );
  return store;
}

function getRowDescriptions() {
  return within(screen.getByRole('list', { name: 'rows' }))
    .queryAllByRole('listitem')
    .map(({ textContent }) => textContent);
}

function selectComboboxItem(label: string, itemLabel: string) {
  fireEvent.click(screen.getByLabelText(label));
  fireEvent.click(screen.getByRole('option', { name: itemLabel }));
}

describe('SetupAuditTrail', () => {
  beforeEach(() => {
    mockQueryAll.mockReset();
    mockSaveFile.mockReset();
    mockPrepareCsvFile.mockReset();
  });

  it('shows the loaded changes with a singular count', async () => {
    mockQueryAll.mockResolvedValueOnce(respondWith([record('1')]));
    renderPage();

    expect(await screen.findByText('Showing 1 of 1 change')).toBeTruthy();
    expect(getRowDescriptions()).toEqual(['Change 1']);
  });

  it('shows an empty state when nothing was recorded', async () => {
    mockQueryAll.mockResolvedValueOnce(respondWith([]));
    renderPage();

    expect(await screen.findByText('No setup changes were recorded in this date range.')).toBeTruthy();
  });

  it('shows the error instead of the empty state when the load fails', async () => {
    mockQueryAll.mockRejectedValueOnce(new Error('INVALID_TYPE'));
    renderPage();

    expect(await screen.findByText(/There was a problem loading the audit trail: INVALID_TYPE/)).toBeTruthy();
    expect(screen.queryByText('No setup changes were recorded in this date range.')).toBeNull();
  });

  it('cancels the load a new date range supersedes and ignores its late results', async () => {
    const firstLoad = deferredQuery();
    const secondLoad = deferredQuery();
    renderPage();
    await waitFor(() => expect(mockQueryAll).toHaveBeenCalledTimes(1));

    selectComboboxItem('Date Range', 'Last 7 days');

    await waitFor(() => expect(mockQueryAll).toHaveBeenCalledTimes(2));
    expect(firstLoad.signal?.aborted).toBe(true);
    expect(mockQueryAll.mock.calls[1][1]).toContain('WHERE CreatedDate >=');

    await secondLoad.resolve([record('new')]);
    expect(getRowDescriptions()).toEqual(['Change new']);
    expect(screen.queryByText(/There was a problem/)).toBeNull();
  });

  it('keeps the rows when the current date range is selected again', async () => {
    mockQueryAll.mockResolvedValueOnce(respondWith([record('1')]));
    renderPage();
    await screen.findByText('Showing 1 of 1 change');

    selectComboboxItem('Date Range', 'Last 30 days');

    expect(getRowDescriptions()).toEqual(['Change 1']);
    expect(mockQueryAll).toHaveBeenCalledTimes(1);
  });

  it('does not reload when the selected org object is replaced for the same org', async () => {
    const load = deferredQuery();
    const store = renderPage();
    await waitFor(() => expect(mockQueryAll).toHaveBeenCalledTimes(1));

    act(() => store.set(selectedOrgState, { uniqueId: 'org-1', label: 'Renamed' } as unknown as SalesforceOrgUi));
    await load.resolve([record('1')]);

    expect(load.signal?.aborted).toBe(false);
    expect(mockQueryAll).toHaveBeenCalledTimes(1);
    expect(getRowDescriptions()).toEqual(['Change 1']);
  });

  it('resets toolbar and column filters when switching orgs', async () => {
    mockQueryAll.mockResolvedValueOnce(
      respondWith([record('1'), record('2', { CreatedBy: { Name: 'Sam', Username: 'sam@example.com' } })]),
    );
    const store = renderPage();
    await screen.findByText('Showing 2 of 2 changes');

    fireEvent.change(screen.getByPlaceholderText('Search changes'), { target: { value: 'Change' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply column filter' }));
    await screen.findByText('Showing 1 of 2 changes');

    mockQueryAll.mockResolvedValueOnce(respondWith([record('a'), record('b')]));
    act(() => store.set(selectedOrgState, { uniqueId: 'org-2', label: 'org-2' } as unknown as SalesforceOrgUi));

    expect(await screen.findByText('Showing 2 of 2 changes')).toBeTruthy();
    expect(getRowDescriptions()).toEqual(['Change a', 'Change b']);
    expect((screen.getByPlaceholderText('Search changes') as HTMLInputElement).value).toBe('');
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });

  it('clears column filters along with the toolbar filters', async () => {
    mockQueryAll.mockResolvedValueOnce(respondWith([record('1'), record('2')]));
    renderPage();
    await screen.findByText('Showing 2 of 2 changes');

    // A column filter alone offers the reset too
    fireEvent.click(screen.getByRole('button', { name: 'Apply column filter' }));
    await screen.findByText('Showing 1 of 2 changes');

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

    expect(await screen.findByText('Showing 2 of 2 changes')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull());
  });

  it('downloads only the rows the table shows', async () => {
    mockQueryAll.mockResolvedValueOnce(respondWith([record('1'), record('2')]));
    mockPrepareCsvFile.mockReturnValue('csv');
    renderPage();
    await screen.findByText('Showing 2 of 2 changes');

    fireEvent.click(screen.getByRole('button', { name: 'Apply column filter' }));
    await screen.findByText('Showing 1 of 2 changes');
    fireEvent.click(screen.getByRole('button', { name: /Download CSV/ }));

    expect(mockPrepareCsvFile).toHaveBeenCalledTimes(1);
    expect(mockPrepareCsvFile.mock.calls[0][0]).toEqual([expect.objectContaining({ Description: 'Change 1' })]);
    expect(mockSaveFile).toHaveBeenCalledWith('csv', expect.stringMatching(/setup-audit-trail.*\.csv$/), expect.anything());
  });
});
