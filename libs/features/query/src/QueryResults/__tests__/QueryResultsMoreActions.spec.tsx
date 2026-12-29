import { convertId15To18 } from '@jetstream/shared/ui-utils';
import type { SalesforceOrgUi } from '@jetstream/types';
import { dataMigrationHandoffState } from '@jetstream/ui-core';
import { parseQuery } from '@jetstreamapp/soql-parser-js';
import { fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { ComponentProps } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import QueryResultsMoreActions from '../QueryResultsMoreActions';

const access = vi.hoisted(() => ({ flag: true, tool: true, write: true, canvas: false, extension: false }));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  // App state requests the profile as soon as it is imported, which fails in the test environment
  getUserProfile: vi.fn().mockResolvedValue({ id: 'user-1', preferences: {}, entitlements: {}, subscriptions: [] }),
}));
vi.mock('@jetstream/shared/ui-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/ui-utils')>()),
  isCanvasApp: () => access.canvas,
}));
vi.mock('@jetstream/ui/app-state', async (importOriginal) => {
  const { atom } = await import('jotai');
  return {
    ...(await importOriginal<typeof import('@jetstream/ui/app-state')>()),
    isBrowserExtensionState: atom(() => access.extension),
    useFeatureFlag: () => access.flag,
    useCanAccessTool: () => access.tool,
    useCanPerformOperation: () => access.write,
    useOperationAccess: () => (access.write ? { allowed: true } : { allowed: false, deniedReason: 'No write access' }),
  };
});

const ID = convertId15To18('001000000000001');
const OTHER_ID = convertId15To18('001000000000002');
const row = (Id: string) => ({ Id, attributes: { type: 'Account', url: `/services/data/v66.0/sobjects/Account/${Id}` } });
const parsedQuery = parseQuery('SELECT Id, (SELECT Id FROM Contacts) FROM Account');

const Address = () => <div data-testid="address">{useLocation().pathname}</div>;

function setup(props: Partial<ComponentProps<typeof QueryResultsMoreActions>> = {}) {
  const store = createStore();
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={['/query/results']}>
        <Address />
        <QueryResultsMoreActions
          selectedOrg={{ uniqueId: 'query-org' } as SalesforceOrgUi}
          sObject="Account"
          parsedQuery={parsedQuery}
          records={[row(ID), row(OTHER_ID)]}
          filteredRows={[]}
          selectedRows={[row(ID), row(OTHER_ID)]}
          totalRecordCount={2}
          refreshRecords={vi.fn()}
          onCreateNewRecord={vi.fn()}
          {...props}
        />
      </MemoryRouter>
    </Provider>,
  );
  fireEvent.click(screen.getByTitle('Record actions'));
  return { store, item: screen.queryByRole('menuitem', { name: /to another org/ }) };
}

describe('Copy to another org', () => {
  beforeEach(() => {
    Object.assign(access, { flag: true, tool: true, write: true, canvas: false, extension: false });
  });

  it('hands the records and the query over and opens Data Migration', () => {
    const { store, item } = setup();
    expect(item?.textContent).toContain('Copy 2 selected records to another org');
    fireEvent.click(item as HTMLElement);
    expect(store.get(dataMigrationHandoffState)).toEqual({
      orgUniqueId: 'query-org',
      sobject: 'Account',
      recordIds: [ID, OTHER_ID],
      includesDeleted: false,
      parsedQuery,
    });
    expect(screen.getByTestId('address').textContent).toBe('/data-migration');
  });

  it('says that only loaded records can be selected', () => {
    setup({ totalRecordCount: 5000 });
    expect(screen.getByTitle('2 of 5,000 records are loaded. Only selected records are copied.')).toBeTruthy();
  });

  it.each([
    ['the feature is off', { flag: false }],
    ['in the browser extension', { extension: true }],
    ['in the canvas app', { canvas: true }],
  ])('is not listed when %s', (_name, change) => {
    Object.assign(access, change);
    expect(setup().item).toBeNull();
  });

  it.each([
    ['the tool is not allowed', { tool: false }, {}, 'Your Jetstream access does not include Data Migration.'],
    ['writing is not allowed', { write: false }, {}, 'No write access'],
    ['nothing is selected', {}, { selectedRows: [] }, 'Select the records to copy'],
    [
      'a row has no Id',
      {},
      { selectedRows: [row(ID), { attributes: { type: 'AggregateResult' } }] },
      '1 of the 2 selected rows has no record Id and cannot be copied',
    ],
  ])('is listed but disabled with the reason when %s', (_name, change, props, reason) => {
    Object.assign(access, change);
    const { store, item } = setup(props);
    expect(item?.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTitle(reason)).toBeTruthy();
    fireEvent.click(item as HTMLElement);
    expect(store.get(dataMigrationHandoffState)).toBeNull();
    expect(screen.getByTestId('address').textContent).toBe('/query/results');
  });
});
