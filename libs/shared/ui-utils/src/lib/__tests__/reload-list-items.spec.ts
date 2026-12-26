import type { ListItem } from '@jetstream/types';
import { describe, expect, it, vi } from 'vitest';
import { reloadListItems } from '../shared-ui-utils';

function item(id: string, childItems?: ListItem[]): ListItem {
  return { id, label: id, value: id, ...(childItems ? { childItems } : {}) };
}

describe('reloadListItems', () => {
  it('loads children again only for items that had them', async () => {
    const loadChildItems = vi.fn(async ({ id }: ListItem) =>
      id === 'Account' ? [item('Account.Owner'), item('Account.New__c')] : [item(`${id}.Name`)],
    );

    const results = await reloadListItems(
      [item('Name'), item('Account', [item('Account.Owner', [item('Account.Owner.Name')])]), item('Removed__c')],
      [item('Name'), item('Account'), item('Owner')],
      loadChildItems,
    );

    expect(results).toEqual([
      item('Name'),
      item('Account', [item('Account.Owner', [item('Account.Owner.Name')]), item('Account.New__c')]),
      item('Owner'),
    ]);
    expect(loadChildItems.mock.calls.map(([{ id }]) => id)).toEqual(['Account', 'Account.Owner']);
  });

  it('keeps the prior children when they cannot be loaded', async () => {
    const priorItems = [item('Account', [item('Account.Name')])];
    await expect(reloadListItems(priorItems, [item('Account')], async () => Promise.reject(new Error('No access')))).resolves.toEqual(
      priorItems,
    );
  });
});
