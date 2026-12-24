import { queryRemaining } from '@jetstream/shared/data';
import { Field, QueryResults, SalesforceOrgUi, SobjectCollectionResponse } from '@jetstream/types';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { RowSalesforceRecordWithKey } from '../data-table-types';
import { SalesforceRecordDataTable, SalesforceRecordDataTableProps } from '../SalesforceRecordDataTable';

const { grid, preview } = vi.hoisted(() => ({ grid: {} as any, preview: {} as any }));

vi.mock('@jetstream/shared/data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/shared/data')>()),
  queryRemaining: vi.fn(),
}));
vi.mock('../../modal/ConfirmationModalPromise', () => ({ ConfirmationModalPromise: vi.fn().mockResolvedValue(true) }));
/** The grid and the preview modal are only used for the props they are given */
vi.mock('../DataTable', () => ({
  DataTable: (props: unknown) => {
    grid.props = props;
    return null;
  },
}));
vi.mock('../PreviewChangesModal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../PreviewChangesModal')>()),
  PreviewChangesModal: (props: unknown) => {
    preview.props = props;
    return null;
  },
}));

function buildRecord(id: string, name: string) {
  return { attributes: { type: 'Account', url: `/services/data/v66.0/sobjects/Account/${id}` }, Id: id, Name: name, Site: null };
}

function buildQueryResults(records: any[], done = true): QueryResults<any> {
  const columnProperties = ['Id', 'Name', 'Site'].map((name) => ({
    columnFullPath: name,
    aggregate: false,
    apexType: name === 'Id' ? 'Id' : 'String',
    booleanType: false,
    columnName: name,
    custom: false,
    displayName: name,
    foreignKeyName: null,
    insertable: true,
    numberType: false,
    textType: true,
    updatable: name !== 'Id',
  }));
  return {
    queryResults: { done, totalSize: 2, nextRecordsUrl: done ? undefined : '/next', records },
    columns: {
      entityName: 'Account',
      groupBy: false,
      idSelected: true,
      keyPrefix: '001',
      columns: columnProperties,
      properties: columnProperties,
    },
    parsedQuery: { fields: ['Id', 'Name', 'Site'].map((field) => ({ type: 'Field', field })), sObject: 'Account' },
  } as unknown as QueryResults<any>;
}

function setup(queryResults: QueryResults<any>) {
  let finishSave: (results: SobjectCollectionResponse) => void = () => undefined;
  const props = {
    org: { uniqueId: 'org-1' } as SalesforceOrgUi,
    queryResults,
    fieldMetadata: null,
    fieldMetadataSubquery: null,
    onUpdateRecords: vi.fn(() => new Promise<SobjectCollectionResponse>((resolve) => (finishSave = resolve))),
    onSelectionChanged: vi.fn(),
    onFilteredRowsChanged: vi.fn(),
    onFields: vi.fn(),
    onLoadMoreRecords: vi.fn(),
  } as unknown as SalesforceRecordDataTableProps;
  const { rerender } = render(<SalesforceRecordDataTable {...props} />);

  return {
    props,
    rerender: (newProps: Partial<SalesforceRecordDataTableProps>) => rerender(<SalesforceRecordDataTable {...props} {...newProps} />),
    startSave: async () => {
      if (!preview.props) {
        fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
      }
      await act(async () => {
        preview.props.onSave();
      });
    },
    finishSave: (results: SobjectCollectionResponse) => act(async () => finishSave(results)),
  };
}

const getRows = (): RowSalesforceRecordWithKey[] => grid.props.data;
const getValues = (column: string) => getRows().map((row) => row[column]);
const getDirtyIds = () =>
  getRows()
    .filter((row) => Array.from(row._touchedColumns).some((column) => row[column] !== row._record[column]))
    .map(({ Id }) => Id);

function editCell(id: string, column: string, value: string) {
  const rows = getRows();
  const index = rows.findIndex(({ Id }) => Id === id);
  const changedRows = rows.map((row, i) =>
    i === index ? { ...row, [column]: value, _touchedColumns: new Set([...row._touchedColumns, column]) } : row,
  );
  act(() => grid.props.onRowsChange(changedRows, { indexes: [index], column: { key: column } }));
}

describe('SalesforceRecordDataTable unsaved edits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete preview.props;
  });

  test('keeps edits made while a save is in progress', async () => {
    const { startSave, finishSave } = setup(buildQueryResults([buildRecord('1', 'A'), buildRecord('2', 'B')]));
    editCell('1', 'Name', 'A saved');
    await startSave();
    editCell('1', 'Site', 'A site');
    editCell('2', 'Name', 'B edited');

    await finishSave([{ id: '1', success: true, errors: [] }] as any);

    expect(getValues('Name')).toEqual(['A saved', 'B edited']);
    expect(getValues('Site')).toEqual(['A site', null]);
    expect(getRows()[0]._record.Name).toBe('A saved');
    expect(getRows()[0]._record.Site).toBeNull();
    expect(getDirtyIds()).toEqual(['1', '2']);
  });

  test('keeps edits and saved values when the remaining records finish loading', async () => {
    let finishLoading: (results: unknown) => void = () => undefined;
    vi.mocked(queryRemaining).mockReturnValue(new Promise((resolve) => (finishLoading = resolve)) as any);
    const { props, startSave, finishSave } = setup(buildQueryResults([buildRecord('1', 'A')], false));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Load All/ })));
    editCell('1', 'Name', 'A saved');
    await startSave();
    await finishSave([{ id: '1', success: true, errors: [] }] as any);
    editCell('1', 'Site', 'A site');

    await act(async () => finishLoading({ queryResults: { done: true, totalSize: 2, records: [buildRecord('2', 'B')] } }));

    expect(getValues('Name')).toEqual(['A saved', 'B']);
    expect(getValues('Site')).toEqual(['A site', null]);
    expect(getDirtyIds()).toEqual(['1']);
    expect(vi.mocked(props.onLoadMoreRecords!).mock.lastCall?.[0].queryResults.records[0].Name).toBe('A saved');
  });

  test('only applies the edited cell when a cell editor was open while a save finished', async () => {
    const { startSave, finishSave } = setup(buildQueryResults([buildRecord('1', 'A')]));
    editCell('1', 'Name', 'A rejected');
    await startSave();
    const [rowWhenEditorOpened] = getRows();
    await finishSave([{ id: '1', success: false, errors: [{ message: 'Not allowed', statusCode: 'X', fields: [] }] }] as any);
    const { _record: record } = getRows()[0];

    const draftRow = { ...rowWhenEditorOpened, _record: { ...record }, Site: 'A site', _touchedColumns: new Set(['Name', 'Site']) };
    act(() => grid.props.onRowsChange([draftRow], { indexes: [0], column: { key: 'Site' } }));

    const [row] = getRows();
    expect(row).toMatchObject({ Name: 'A rejected', Site: 'A site', _recordErrors: ['Not allowed'] });
    expect(row._record).toBe(record);
  });

  test('keeps edits when the field metadata arrives', () => {
    const { rerender } = setup(buildQueryResults([buildRecord('1', 'A')]));
    editCell('1', 'Name', 'A edited');

    rerender({ fieldMetadata: { name: { name: 'Name', label: 'Account Name', type: 'string', length: 255, updateable: true } as Field } });

    expect(getValues('Name')).toEqual(['A edited']);
    expect(getDirtyIds()).toEqual(['1']);
  });

  test('discards edits when another query is run or the user discards them', async () => {
    const { rerender } = setup(buildQueryResults([buildRecord('1', 'A')]));
    editCell('1', 'Name', 'A edited');
    rerender({ queryResults: buildQueryResults([buildRecord('1', 'A requeried')]) });
    expect(getValues('Name')).toEqual(['A requeried']);

    editCell('1', 'Name', 'A edited');
    fireEvent.click(screen.getByRole('button', { name: /Preview/ }));
    act(() => preview.props.onDiscard());
    expect(getValues('Name')).toEqual(['A requeried']);
    expect(getDirtyIds()).toEqual([]);
  });
});
