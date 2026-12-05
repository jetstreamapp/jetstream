import { axeScan } from '@jetstream/test-utils';
import { SalesforceOrgUi, SelectionSetItem } from '@jetstream/types';
import { createDexieInstance, getDexieDb, SaveSelectionSetInput, selectionSetDb, setDexieDbInstance } from '@jetstream/ui/db';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Dexie from 'dexie';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { FormEvent, useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireToast } from '../../toast/AppToast';
import { SelectionSetConfig, SelectionSetsPopover } from '../SelectionSetsPopover';

// The real app-state module calls fetchUserProfile() at init time, which fails in the test environment
vi.mock('@jetstream/ui/app-state', async () => {
  const { atom } = await import('jotai');
  return {
    salesforceOrgsById: atom({ 'org-prod': { uniqueId: 'org-prod', label: 'Production (renamed)' } }),
  };
});

vi.mock('../../toast/AppToast', () => ({
  fireToast: vi.fn(),
}));

interface TestItem {
  id: string;
  label: string;
  apiName: string;
}

const mockFireToast = vi.mocked(fireToast);
const OBJECTS = { singular: 'object', plural: 'objects' };
const ORG = { uniqueId: 'org-sandbox', label: 'Sandbox' } as SalesforceOrgUi;
// Ids differ from keys, as they do for profiles and permission sets
const ITEMS: TestItem[] = [
  { id: 'id-account', label: 'Account', apiName: 'Account' },
  { id: 'id-contact', label: 'Contact', apiName: 'Contact' },
  { id: 'id-lead', label: 'Lead', apiName: 'Lead' },
  { id: 'id-invoice', label: 'Invoice', apiName: 'Invoice__c' },
];

const getItemId = ({ id }: TestItem) => id;
const getPortableItem = ({ apiName, label }: TestItem): SelectionSetItem => ({ key: apiName, label });

function Harness({
  initialSelection = [],
  items = ITEMS,
  getMissingItemHint,
}: {
  initialSelection?: string[];
  items?: TestItem[] | null;
  getMissingItemHint?: SelectionSetConfig<TestItem>['getMissingItemHint'];
}) {
  const [selectedIds, setSelectedIds] = useState(initialSelection);
  return (
    <div>
      <output data-testid="selection">{selectedIds.join(',')}</output>
      {ITEMS.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          onClick={() =>
            setSelectedIds((previous) => (previous.includes(id) ? previous.filter((value) => value !== id) : [...previous, id]))
          }
        >
          Toggle {label}
        </button>
      ))}
      <SelectionSetsPopover
        config={{ itemType: 'sobject', surface: 'permission-manager', org: ORG, getMissingItemHint }}
        noun={OBJECTS}
        items={items}
        getItemId={getItemId}
        defaultGetPortableItem={getPortableItem}
        selectedIds={selectedIds}
        onApply={setSelectedIds}
      />
    </div>
  );
}

function getSelection() {
  return screen.getByTestId('selection').textContent?.split(',').filter(Boolean) ?? [];
}

async function saveSet(name: string, keys: string[], overrides: Partial<SaveSelectionSetInput> = {}) {
  return await selectionSetDb.saveSet({
    itemType: 'sobject',
    surface: null,
    name,
    items: keys.map((key) => ({ key, label: key })),
    sourceOrgId: 'org-prod',
    sourceOrgLabel: 'Production',
    ...overrides,
  });
}

async function openPopover(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Saved selections' }));
  return await screen.findByRole('heading', { name: 'Saved selections' });
}

describe('SelectionSetsPopover', () => {
  beforeAll(() => {
    Dexie.dependencies.indexedDB = new IDBFactory();
    Dexie.dependencies.IDBKeyRange = IDBKeyRange;
    setDexieDbInstance(createDexieInstance('selection-sets-popover-spec'));
  });

  beforeEach(async () => {
    mockFireToast.mockClear();
    await getDexieDb().selection_set.clear();
    await getDexieDb().selection_set_recent.clear();
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('saves the current selection under a name, with the source org', async () => {
    const user = userEvent.setup();
    render(<Harness initialSelection={['id-account', 'id-invoice']} />);
    await openPopover(user);

    await user.click(screen.getByRole('button', { name: /Save current selection/ }));
    await user.type(screen.getByLabelText(/Name/), 'Billing');
    await user.click(screen.getByRole('checkbox', { name: 'Only show in this tool' }));
    await user.click(screen.getByRole('button', { name: 'Save 2 objects' }));

    await waitFor(async () => expect(await getDexieDb().selection_set.count()).toBe(1));
    const [saved] = await getDexieDb().selection_set.toArray();
    expect(saved).toMatchObject({
      name: 'Billing',
      itemType: 'sobject',
      surface: 'permission-manager',
      sourceOrgId: 'org-sandbox',
      sourceOrgLabel: 'Sandbox',
      items: [
        { key: 'Account', label: 'Account' },
        { key: 'Invoice__c', label: 'Invoice' },
      ],
    });
    expect(await screen.findByRole('button', { name: /^Billing/ })).toBeTruthy();
  });

  it('does not submit a form the list sits in when saving', async () => {
    const user = userEvent.setup();
    const handleOuterSubmit = vi.fn((event: FormEvent) => event.preventDefault());
    render(
      <form onSubmit={handleOuterSubmit}>
        <Harness initialSelection={['id-account']} />
      </form>,
    );
    await openPopover(user);

    await user.click(screen.getByRole('button', { name: /Save current selection/ }));
    await user.type(screen.getByLabelText(/Name/), 'Billing{Enter}');

    await waitFor(async () => expect(await getDexieDb().selection_set.count()).toBe(1));
    expect(handleOuterSubmit).not.toHaveBeenCalled();
  });

  it('cannot save an empty selection', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await openPopover(user);
    expect(screen.getByRole('button', { name: /Save current selection/ })).toHaveProperty('disabled', true);
  });

  it('asks before overwriting a set with the same name, and keeps its key', async () => {
    const user = userEvent.setup();
    const existing = await saveSet('Billing', ['Lead']);
    render(<Harness initialSelection={['id-account']} />);
    await openPopover(user);

    await user.click(screen.getByRole('button', { name: /Save current selection/ }));
    await user.type(screen.getByLabelText(/Name/), 'billing');
    await user.click(screen.getByRole('button', { name: 'Save 1 object' }));
    expect(await screen.findByText(/already exists. Overwrite it\?/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Overwrite' }));

    await waitFor(async () => expect((await getDexieDb().selection_set.get(existing.key))?.items[0].key).toBe('Account'));
    expect(await getDexieDb().selection_set.count()).toBe(1);
  });

  it('replaces the selection with a set and shows the live org label and match count', async () => {
    const user = userEvent.setup();
    await saveSet('Sales', ['account', 'CONTACT']);
    render(<Harness initialSelection={['id-lead']} />);
    await openPopover(user);

    const row = await screen.findByRole('button', { name: /^Sales/ });
    // The source org is connected, so its current label is shown rather than the one saved
    expect(row.textContent).toContain('2 objects');
    expect(row.textContent).toContain('From Production (renamed)');
    await user.click(row);

    expect(getSelection()).toEqual(['id-account', 'id-contact']);
    expect(mockFireToast).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'Saved selections' })).toBeNull();
  });

  it('adds a set to the current selection', async () => {
    const user = userEvent.setup();
    await saveSet('Sales', ['Account', 'Contact']);
    render(<Harness initialSelection={['id-lead', 'id-account']} />);
    await openPopover(user);

    await user.click(await screen.findByRole('button', { name: 'Add "Sales" to the selection' }));
    expect(getSelection()).toEqual(['id-lead', 'id-account', 'id-contact']);
  });

  it('applies what matches and names what was skipped, with the hint', async () => {
    const user = userEvent.setup();
    const getMissingItemHint = vi.fn(() => 'Some hint.');
    await saveSet('Billing', ['Account', 'Invoice__c', 'Subscription__c']);
    render(<Harness getMissingItemHint={getMissingItemHint} />);
    await openPopover(user);

    const row = await screen.findByRole('button', { name: /^Billing/ });
    expect(row.textContent).toContain('2 of 3 found in this org');
    await user.click(row);

    expect(getSelection()).toEqual(['id-account', 'id-invoice']);
    expect(getMissingItemHint).toHaveBeenCalledWith([{ key: 'Subscription__c', label: 'Subscription__c' }]);
    expect(mockFireToast).toHaveBeenCalledWith({
      type: 'warning',
      message: 'Applied 2 of 3 objects from "Billing". 1 not found in this org: Subscription__c. Some hint.',
    });
  });

  it('explains in the tooltip of an unavailable set why its items may be hidden', async () => {
    const user = userEvent.setup();
    await saveSet('Hidden only', ['Subscription__c']);
    render(<Harness getMissingItemHint={() => 'Turn on the toggle to include them.'} />);
    await openPopover(user);

    await user.hover(screen.getByRole('button', { name: /^Hidden only/ }));
    expect(await screen.findByRole('tooltip')).toHaveProperty(
      'textContent',
      expect.stringContaining('Turn on the toggle to include them.'),
    );
  });

  it('leaves the selection alone when nothing in a set exists in this org, and lists such sets last', async () => {
    const user = userEvent.setup();
    await saveSet('Aaa other org', ['Subscription__c']);
    await saveSet('Zzz this org', ['Account']);
    render(<Harness initialSelection={['id-lead']} />);
    await openPopover(user);

    const savedSection = screen.getByRole('region', { name: 'Saved' });
    const rowNames = within(savedSection)
      .getAllByRole('button', { name: /^(Aaa|Zzz)/ })
      .map((button) => button.textContent);
    expect(rowNames[0]).toContain('Zzz this org');

    // Unavailable rather than disabled, so the tooltip explaining why can still be reached
    const unavailableRow = within(savedSection).getByRole('button', { name: /^Aaa other org/ });
    expect(unavailableRow.getAttribute('aria-disabled')).toBe('true');
    await user.click(unavailableRow);
    expect(getSelection()).toEqual(['id-lead']);
    expect(mockFireToast).not.toHaveBeenCalled();
    expect(await screen.findByRole('tooltip')).toHaveProperty(
      'textContent',
      expect.stringContaining('None of these objects are in this org'),
    );
  });

  it('disables applying while the list is loading', async () => {
    const user = userEvent.setup();
    await saveSet('Sales', ['Account']);
    render(<Harness items={null} />);
    await openPopover(user);
    expect((await screen.findByRole('button', { name: /^Sales/ })).getAttribute('aria-disabled')).toBe('true');
  });

  it('renames, updates with the current selection and deletes from the row menu', async () => {
    const user = userEvent.setup();
    const saved = await saveSet('Sales', ['Account']);
    render(<Harness initialSelection={['id-contact', 'id-lead']} />);
    await openPopover(user);

    await user.click(await screen.findByRole('button', { name: 'Actions for Sales' }));
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }));
    const renameInput = screen.getByLabelText('Rename Sales');
    await user.clear(renameInput);
    await user.type(renameInput, 'Sales objects{Enter}');
    await waitFor(async () => expect((await getDexieDb().selection_set.get(saved.key))?.name).toBe('Sales objects'));

    await user.click(await screen.findByRole('button', { name: 'Actions for Sales objects' }));
    await user.click(screen.getByRole('menuitem', { name: 'Update with current selection' }));
    await waitFor(async () =>
      expect((await getDexieDb().selection_set.get(saved.key))?.items.map(({ key }) => key)).toEqual(['Contact', 'Lead']),
    );

    await user.click(screen.getByRole('button', { name: 'Actions for Sales objects' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(async () => expect(await getDexieDb().selection_set.count()).toBe(0));
  });

  it('closes on Escape and can be operated from the keyboard', async () => {
    const user = userEvent.setup();
    await saveSet('Sales', ['Account']);
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Saved selections' });
    trigger.focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('heading', { name: 'Saved selections' });

    const row = await screen.findByRole('button', { name: /^Sales/ });
    row.focus();
    await user.keyboard('{Enter}');
    expect(getSelection()).toEqual(['id-account']);

    trigger.focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('heading', { name: 'Saved selections' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Saved selections' })).toBeNull());
  });

  it('has no accessibility violations while open', async () => {
    const user = userEvent.setup();
    await saveSet('Sales', ['Account', 'Contact']);
    render(<Harness initialSelection={['id-lead']} />);
    await openPopover(user);
    await screen.findByRole('button', { name: /^Sales/ });
    await axeScan(document.body);
  });

  describe('recent selections', () => {
    async function getRecentKeys() {
      const recents = await getDexieDb().selection_set_recent.toArray();
      return recents.map(({ items }) => items.map(({ key }) => key));
    }

    it('records a selection the user makes when the list unmounts, but not while it is still on screen', async () => {
      const user = userEvent.setup();
      const { unmount } = render(<Harness initialSelection={['id-account', 'id-contact']} />);
      await user.click(screen.getByRole('button', { name: 'Toggle Lead' }));
      // Give any stray write a chance to land
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await getDexieDb().selection_set_recent.count()).toBe(0);

      unmount();
      await waitFor(async () => expect(await getRecentKeys()).toEqual([['Account', 'Contact', 'Lead']]));
      const [recent] = await getDexieDb().selection_set_recent.toArray();
      expect(recent).toMatchObject({ org: 'org-sandbox', surface: 'permission-manager', itemType: 'sobject' });
    });

    it('does not record the selection the list started with', async () => {
      const { unmount } = render(<Harness initialSelection={['id-account', 'id-contact']} />);
      unmount();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await getDexieDb().selection_set_recent.count()).toBe(0);
    });

    it('records the selection as it was when it changed, even if the list is reloading when the capture runs', async () => {
      const user = userEvent.setup();
      const { rerender, unmount } = render(<Harness initialSelection={['id-account']} />);
      await user.click(screen.getByRole('button', { name: 'Toggle Contact' }));
      rerender(<Harness initialSelection={['id-account']} items={null} />);
      unmount();
      await waitFor(async () => expect(await getRecentKeys()).toEqual([['Account', 'Contact']]));
    });

    it('records the selection when the tab is hidden, since a refresh never unmounts the list', async () => {
      const user = userEvent.setup();
      render(<Harness />);
      await user.click(screen.getByRole('button', { name: 'Toggle Account' }));
      await user.click(screen.getByRole('button', { name: 'Toggle Contact' }));

      const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      visibilitySpy.mockRestore();
      await waitFor(async () => expect(await getRecentKeys()).toEqual([['Account', 'Contact']]));
    });

    it('lists recents under "Recent" and promotes one with "Save as"', async () => {
      const user = userEvent.setup();
      await selectionSetDb.captureRecent({
        sessionKey: selectionSetDb.generateRecentKey(),
        itemType: 'sobject',
        surface: 'permission-manager',
        org: 'org-sandbox',
        items: ITEMS.map(getPortableItem),
      });
      render(<Harness />);
      await openPopover(user);

      const recentSection = screen.getByRole('region', { name: 'Recent' });
      const recentRow = await within(recentSection).findByRole('button', { name: /^Account, Contact, Lead \+1 more/ });
      await user.click(within(recentSection).getByRole('button', { name: /Save Account, Contact, Lead \+1 more as a named selection/ }));
      await user.type(screen.getByLabelText(/Name/), 'Everything');
      await user.click(screen.getByRole('button', { name: 'Save 4 objects' }));

      await waitFor(async () => expect(await getDexieDb().selection_set_recent.count()).toBe(0));
      expect((await getDexieDb().selection_set.toArray()).map(({ name }) => name)).toEqual(['Everything']);
      expect(recentRow.isConnected).toBe(false);
    });

    it('lists only this tool\'s recents until "All tools" is chosen, which names the other tool and is remembered', async () => {
      const user = userEvent.setup();
      const capture = (surface: 'permission-manager' | 'automation-control', keys: string[]) =>
        selectionSetDb.captureRecent({
          sessionKey: selectionSetDb.generateRecentKey(),
          itemType: 'sobject',
          surface,
          org: 'org-sandbox',
          items: keys.map((key) => ({ key, label: key })),
        });
      await capture('automation-control', ['Lead', 'Invoice__c']);
      await capture('permission-manager', ['Account', 'Contact']);
      const { unmount } = render(<Harness />);
      await openPopover(user);

      const recentSection = screen.getByRole('region', { name: 'Recent' });
      await within(recentSection).findByRole('button', { name: /^Account, Contact/ });
      expect(within(recentSection).queryByRole('button', { name: /^Lead, Invoice__c/ })).toBeNull();

      await user.click(within(recentSection).getByRole('radio', { name: 'All tools' }));
      const otherToolRow = await within(recentSection).findByRole('button', { name: /^Lead, Invoice__c/ });
      expect(otherToolRow.textContent).toContain('in Automation Control');
      expect(within(recentSection).getByRole('button', { name: /^Account, Contact/ }).textContent).not.toContain(' in ');

      unmount();
      render(<Harness />);
      await openPopover(user);
      expect((screen.getByRole('radio', { name: 'All tools' }) as HTMLInputElement).checked).toBe(true);
    });

    it('points to "All tools" when only other tools have recents', async () => {
      const user = userEvent.setup();
      await selectionSetDb.captureRecent({
        sessionKey: selectionSetDb.generateRecentKey(),
        itemType: 'sobject',
        surface: 'automation-control',
        org: 'org-sandbox',
        items: [
          { key: 'Lead', label: 'Lead' },
          { key: 'Account', label: 'Account' },
        ],
      });
      render(<Harness />);
      await openPopover(user);

      const recentSection = screen.getByRole('region', { name: 'Recent' });
      await within(recentSection).findByText(/No recent selections in this tool yet/);
      expect((within(recentSection).getByRole('radio', { name: 'This tool' }) as HTMLInputElement).checked).toBe(true);
    });

    it('leaves out the tool switch while only this tool has recents, even if "All tools" was chosen before', async () => {
      const user = userEvent.setup();
      localStorage.setItem('SelectionSets.recentScope', 'all');
      await selectionSetDb.captureRecent({
        sessionKey: selectionSetDb.generateRecentKey(),
        itemType: 'sobject',
        surface: 'permission-manager',
        org: 'org-sandbox',
        items: [
          { key: 'Lead', label: 'Lead' },
          { key: 'Account', label: 'Account' },
        ],
      });
      render(<Harness />);
      await openPopover(user);

      const recentSection = screen.getByRole('region', { name: 'Recent' });
      await within(recentSection).findByRole('button', { name: /^Lead, Account/ });
      expect(within(recentSection).queryByRole('radio')).toBeNull();
    });

    it('removes every tool\'s copy of a selection when its row is removed in "All tools"', async () => {
      const user = userEvent.setup();
      for (const surface of ['automation-control', 'permission-manager'] as const) {
        await selectionSetDb.captureRecent({
          sessionKey: selectionSetDb.generateRecentKey(),
          itemType: 'sobject',
          surface,
          org: 'org-sandbox',
          items: [
            { key: 'Lead', label: 'Lead' },
            { key: 'Account', label: 'Account' },
          ],
        });
      }
      render(<Harness />);
      await openPopover(user);

      const recentSection = screen.getByRole('region', { name: 'Recent' });
      await user.click(within(recentSection).getByRole('radio', { name: 'All tools' }));
      await user.click(await within(recentSection).findByRole('button', { name: 'Remove recent selection Lead, Account' }));

      await waitFor(async () => expect(await getDexieDb().selection_set_recent.count()).toBe(0));
      await within(recentSection).findByText(/show up here after you leave the page/);
    });
  });
});
