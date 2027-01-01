import { describeSObject, query } from '@jetstream/shared/data';
import { ListItem, SalesforceOrgUi } from '@jetstream/types';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { ComboboxWithItemsTypeAheadProps } from '../ComboboxWithItemsTypeAhead';
import { RecordLookupCombobox } from '../RecordLookupCombobox';

vi.mock('@jetstream/shared/data', () => ({ describeGlobal: vi.fn(), describeSObject: vi.fn(), query: vi.fn() }));

let typeaheadProps: ComboboxWithItemsTypeAheadProps;
vi.mock('../ComboboxWithItemsTypeAhead', () => ({
  default: (props: ComboboxWithItemsTypeAheadProps) => {
    typeaheadProps = props;
    return null;
  },
}));

const org = { uniqueId: 'org-a' } as SalesforceOrgUi;

let pendingQueries: { resolve: (recordName: string) => void; reject: (error: Error) => void }[];

const getLabels = () => typeaheadProps.items.filter(({ id }: ListItem) => id).map(({ label }: ListItem) => label);

async function searchTwice() {
  render(<RecordLookupCombobox org={org} sobjects={['Account']} value={null} comboboxProps={{ label: 'Account' }} onChange={vi.fn()} />);
  await act(async () => {
    typeaheadProps.onSearch('Ac');
  });
  await act(async () => {
    typeaheadProps.onSearch('Acme');
  });
  await act(async () => pendingQueries[1].resolve('Acme'));
}

describe('RecordLookupCombobox', () => {
  beforeEach(() => {
    pendingQueries = [];
    vi.mocked(describeSObject).mockResolvedValue({ data: { fields: [{ name: 'Name', nameField: true }] } } as Awaited<
      ReturnType<typeof describeSObject>
    >);
    vi.mocked(query).mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          pendingQueries.push({
            resolve: (Name) =>
              resolve({ queryResults: { records: [{ Id: `001-${Name}`, Name }] } } as unknown as Awaited<ReturnType<typeof query>>),
            reject,
          });
        }),
    );
  });

  test('ignores results for an earlier search term that arrive last', async () => {
    await searchTwice();
    await act(async () => pendingQueries[0].resolve('Accident'));

    expect(getLabels()).toEqual(['Acme']);
  });

  test('passes the selected record along with its Id', async () => {
    const onChange = vi.fn();
    render(<RecordLookupCombobox org={org} sobjects={['Account']} value={null} comboboxProps={{ label: 'Account' }} onChange={onChange} />);
    await act(async () => typeaheadProps.onSelected({ id: '001-Acme', label: 'Acme', value: '001-Acme' }));
    expect(onChange).toHaveBeenCalledWith('001-Acme', expect.objectContaining({ label: 'Acme' }));
    await act(async () => typeaheadProps.onSelected({ id: '', label: '--None--', value: '' }));
    expect(onChange).toHaveBeenLastCalledWith(null, null);
  });

  test('keeps the current results when an earlier search fails last', async () => {
    await searchTwice();
    await act(async () => pendingQueries[0].reject(new Error('Timeout')));

    expect(getLabels()).toEqual(['Acme']);
  });
});
