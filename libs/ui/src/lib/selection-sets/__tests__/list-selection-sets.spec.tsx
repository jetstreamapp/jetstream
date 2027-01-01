import { axeScan } from '@jetstream/test-utils';
import { DescribeGlobalSObjectResult, ListItem, SalesforceOrgUi } from '@jetstream/types';
import { createDexieInstance, getDexieDb, selectionSetDb, setDexieDbInstance } from '@jetstream/ui/db';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Dexie from 'dexie';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import ListWithFilterMultiSelect from '../../list/ListWithFilterMultiSelect';
import SobjectListMultiSelect from '../../sobject-list/SobjectListMultiSelect';

// The real app-state module calls fetchUserProfile() at init time, which fails in the test environment
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { salesforceOrgsById: atom({}) };
});

vi.mock('../../toast/AppToast', () => ({
  fireToast: vi.fn(),
}));

const ORG = { uniqueId: 'org-1', label: 'Org 1' } as SalesforceOrgUi;
const LABELS = { filter: 'Filter Items', descriptorSingular: 'item', descriptorPlural: 'items' };
const LIST_ITEMS: ListItem[] = [
  { id: 'Account', label: 'Account', value: 'Account' },
  { id: 'Contact', label: 'Contact', value: 'Contact' },
];
const SOBJECTS = [
  { name: 'Account', label: 'Account' } as DescribeGlobalSObjectResult,
  { name: 'Contact', label: 'Contact' } as DescribeGlobalSObjectResult,
];

describe('list components with saved selections', () => {
  beforeAll(() => {
    Dexie.dependencies.indexedDB = new IDBFactory();
    Dexie.dependencies.IDBKeyRange = IDBKeyRange;
    setDexieDbInstance(createDexieInstance('list-selection-sets-spec'));
  });

  beforeEach(async () => {
    await getDexieDb().selection_set.clear();
  });

  it('render no saved selections button unless configured', () => {
    render(
      <>
        <ListWithFilterMultiSelect labels={LABELS} items={LIST_ITEMS} selectedItems={[]} onSelected={vi.fn()} />
        <SobjectListMultiSelect sobjects={SOBJECTS} selectedSObjects={[]} loading={false} onSelected={vi.fn()} errorReattempt={vi.fn()} />
      </>,
    );
    expect(screen.getAllByText(/selected/)).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Saved selections' })).toBeNull();
  });

  it('applies a set to ListWithFilterMultiSelect against the full list, ignoring the active search', async () => {
    const user = userEvent.setup();
    const onSelected = vi.fn();
    await selectionSetDb.saveSet({
      itemType: 'profile',
      surface: null,
      name: 'Both',
      items: [
        { key: 'Contact', label: 'Contact' },
        { key: 'Account', label: 'Account' },
      ],
      sourceOrgId: null,
      sourceOrgLabel: null,
    });
    render(
      <ListWithFilterMultiSelect
        labels={LABELS}
        items={LIST_ITEMS}
        selectedItems={[]}
        selectionSets={{ itemType: 'profile', surface: 'permission-manager', org: ORG }}
        onSelected={onSelected}
      />,
    );

    await user.type(screen.getByPlaceholderText('Filter Items'), 'Acc');
    await user.click(screen.getByRole('button', { name: 'Saved selections' }));
    const applyButton = await screen.findByRole('button', { name: /^Both/ });
    expect((await axeScan(document.body)).violations).toEqual([]);
    await user.click(applyButton);

    expect(onSelected).toHaveBeenCalledWith(['Account', 'Contact']);
  });

  it('applies a set to SobjectListMultiSelect', async () => {
    const user = userEvent.setup();
    const onSelected = vi.fn();
    await selectionSetDb.saveSet({
      itemType: 'sobject',
      surface: null,
      name: 'Contacts',
      items: [{ key: 'contact', label: 'contact' }],
      sourceOrgId: null,
      sourceOrgLabel: null,
    });
    render(
      <SobjectListMultiSelect
        sobjects={SOBJECTS}
        selectedSObjects={['Account']}
        loading={false}
        selectionSets={{ itemType: 'sobject', surface: 'permission-manager', org: ORG }}
        onSelected={onSelected}
        errorReattempt={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Saved selections' }));
    await user.click(await screen.findByRole('button', { name: 'Add "Contacts" to the selection' }));

    expect(onSelected).toHaveBeenCalledWith(['Account', 'Contact']);
  });
});
