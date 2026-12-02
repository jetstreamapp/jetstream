/* eslint-disable import/first -- vi.mock calls must be evaluated before the modules they intercept are imported */
// The real app-state module calls fetchUserProfile() at init time, which fails in the test environment
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return { salesforceOrgsById: atom({}) };
});

vi.mock('../useDescribeMetadata', () => ({
  useDescribeMetadata: () => ({
    loadDescribeMetadata: vi.fn(),
    loading: false,
    hasError: false,
    metadataItemMap: {},
    metadataItems: ['ApexClass', 'CustomObject', 'Flow'],
    lastRefreshed: '',
  }),
}));

import { SalesforceOrgUi } from '@jetstream/types';
import { createDexieInstance, getDexieDb, selectionSetDb, setDexieDbInstance } from '@jetstream/ui/db';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Dexie from 'dexie';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DescribeMetadataList, DescribeMetadataListProps } from '../DescribeMetadataList';

const ORG = { uniqueId: 'org-1', label: 'Org 1' } as SalesforceOrgUi;

function renderList(props: Partial<DescribeMetadataListProps> = {}) {
  return render(
    <DescribeMetadataList
      inputLabelPlural="Metadata Types"
      org={ORG}
      initialItems={[]}
      initialItemMap={{}}
      selectedItems={new Set(['Flow'])}
      onItems={vi.fn()}
      onItemsMap={vi.fn()}
      onSelected={vi.fn()}
      {...props}
    />,
  );
}

describe('DescribeMetadataList saved selections', () => {
  beforeAll(() => {
    // jsdom has no layout, and List scrolls the active item into view
    Element.prototype.scrollIntoView = vi.fn();
    Dexie.dependencies.indexedDB = new IDBFactory();
    Dexie.dependencies.IDBKeyRange = IDBKeyRange;
    setDexieDbInstance(createDexieInstance('describe-metadata-list-spec'));
  });

  beforeEach(async () => {
    await getDexieDb().selection_set.clear();
  });

  it('renders no saved selections button unless configured', () => {
    renderList();
    expect(screen.queryByRole('button', { name: 'Saved selections' })).toBeNull();
  });

  it('replaces the whole selection when a saved set is applied', async () => {
    const user = userEvent.setup();
    const onReplaceSelection = vi.fn();
    const onSelected = vi.fn();
    await selectionSetDb.saveSet({
      itemType: 'metadataType',
      surface: null,
      name: 'Code',
      items: [
        { key: 'CustomObject', label: 'Custom Object' },
        { key: 'ApexClass', label: 'Apex Class' },
      ],
      sourceOrgId: null,
      sourceOrgLabel: null,
    });
    renderList({ selectionSets: { surface: 'deploy-metadata', onReplaceSelection }, onSelected });

    await user.click(screen.getByRole('button', { name: 'Saved selections' }));
    await user.click(await screen.findByRole('button', { name: /^Code/ }));

    expect(onReplaceSelection).toHaveBeenCalledTimes(1);
    expect([...onReplaceSelection.mock.calls[0][0]].sort()).toEqual(['ApexClass', 'CustomObject']);
    expect(onSelected).not.toHaveBeenCalled();
  });
});
