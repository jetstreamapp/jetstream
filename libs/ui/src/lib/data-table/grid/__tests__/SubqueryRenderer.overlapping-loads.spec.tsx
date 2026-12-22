/* eslint-disable @typescript-eslint/no-explicit-any */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { GridSubqueryContext } from '../grid-context';
import { SubqueryContext } from '../grid-types';
import { SubqueryRenderer } from '../renderers/SubqueryRenderer';

const { pendingLoads } = vi.hoisted(() => ({ pendingLoads: [] as ((queryResults: unknown) => void)[] }));

/** Loads are held open so the tests control the order they resolve in */
vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  queryRemainingSubqueryResults: () => new Promise((resolve) => pendingLoads.push(resolve)),
}));

/** The real grid virtualizes its rows, which renders none of them without a layout */
vi.mock('../DataTableV2', () => ({
  DataTableV2: ({ data, columns }: any) =>
    data.flatMap((row: any) =>
      columns
        .filter(({ renderCell }: any) => !!renderCell)
        .map(({ renderCell: RenderCell, ...column }: any) => <RenderCell key={`${row._key}-${column.key}`} row={row} column={column} />),
    ),
}));

function makeRecords(type: string, count: number, extra: Record<string, unknown> = {}) {
  return Array.from({ length: count }, (_, index) => ({
    Id: `${type}${index}`,
    attributes: { type, url: `/sobjects/${type}/${type}${index}` },
    ...extra,
  }));
}

const loadedCases = { done: true, totalSize: 3, records: makeRecords('Case', 3) };
const truncatedCases = { done: false, nextRecordsUrl: '/next', totalSize: 3, records: makeRecords('Case', 1) };

async function setup() {
  const onSubqueryRecordsLoaded = vi.fn();
  const row = { _key: '001A', Contacts: { done: true, totalSize: 2, records: makeRecords('Contact', 2, { Cases: truncatedCases }) } };
  const context = {
    org: {},
    columnDefinitions: {
      contacts: [
        { key: 'Id', name: 'Id' },
        { key: 'Cases', name: 'Cases', renderCell: SubqueryRenderer },
      ],
      'contacts.cases': [{ key: 'Id', name: 'Id' }],
    },
    onSubqueryRecordsLoaded,
  } as unknown as SubqueryContext;
  render(
    <GridSubqueryContext.Provider value={context}>
      <SubqueryRenderer column={{ key: 'Contacts' } as any} row={row} {...({} as any)} />
    </GridSubqueryContext.Provider>,
  );
  await userEvent.click(screen.getByRole('button', { name: /2 Records/ }));

  /** Starts loading the truncated Cases of one Contact, then closes the popover it was started from */
  async function startLoadingCases(contactIndex: number) {
    const trigger = screen.getAllByRole('button', { name: /Some related records were not loaded/ })[contactIndex];
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole('button', { name: 'Load remaining records' }));
    await userEvent.click(trigger);
  }

  const getLoadedCaseCounts = () => onSubqueryRecordsLoaded.mock.lastCall?.[2].records.map((contact: any) => contact.Cases.records.length);

  return { startLoadingCases, getLoadedCaseCounts };
}

describe('SubqueryRenderer overlapping loads', () => {
  beforeEach(() => {
    pendingLoads.length = 0;
  });

  test('keeps the records of every load when they overlap', async () => {
    const { startLoadingCases, getLoadedCaseCounts } = await setup();
    await startLoadingCases(0);
    await startLoadingCases(1);
    expect(pendingLoads).toHaveLength(2);

    await act(async () => pendingLoads[0](loadedCases));
    await act(async () => pendingLoads[1](loadedCases));

    expect(getLoadedCaseCounts()).toEqual([3, 3]);
    expect(screen.getAllByRole('button', { name: /3 Records/ })).toHaveLength(2);
  });

  test('applies a load to the records it belongs to after the user drilled into another level', async () => {
    const { startLoadingCases, getLoadedCaseCounts } = await setup();
    await startLoadingCases(0);
    await userEvent.click(screen.getAllByRole('button', { name: /1 Records/ })[1]);

    await act(async () => pendingLoads[0](loadedCases));
    expect(getLoadedCaseCounts()).toEqual([3, 1]);

    await userEvent.click(screen.getByRole('link', { name: 'Contacts' }));
    expect(screen.getByRole('button', { name: /3 Records/ })).toBeTruthy();
  });
});
