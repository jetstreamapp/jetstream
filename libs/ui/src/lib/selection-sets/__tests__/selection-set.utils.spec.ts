import { SelectionSetItem, SelectionSetRecent } from '@jetstream/types';
import { describe, expect, it } from 'vitest';
import {
  formatMissingItemLabels,
  getApplySelectionMessage,
  getHiddenProfileMissingHint,
  getManagedPermissionSetMissingHint,
  getRecentsForScope,
  getSurfaceLabel,
  PortableItemIndex,
} from '../selection-set.utils';

interface TestItem {
  id: string;
  label: string;
  apiName: string;
}

const OBJECTS = { singular: 'object', plural: 'objects' };

function toItems(...keys: string[]): SelectionSetItem[] {
  return keys.map((key) => ({ key, label: key }));
}

// Ids differ from the portable key, as they do for profiles and permission sets
const available: TestItem[] = [
  { id: '0PS1', label: 'Account', apiName: 'Account' },
  { id: '0PS2', label: 'Contact', apiName: 'Contact' },
  { id: '0PS3', label: 'Invoice', apiName: 'Invoice__c' },
];

function createIndex(items = available) {
  return new PortableItemIndex(
    items,
    ({ id }) => id,
    ({ apiName, label }) => ({ key: apiName, label }),
  );
}

describe('PortableItemIndex', () => {
  it('converts the selected ids to portable items, in list order', () => {
    expect(createIndex().toPortableItems(['0PS3', '0PS1', 'not-listed'])).toEqual([
      { key: 'Account', label: 'Account' },
      { key: 'Invoice__c', label: 'Invoice' },
    ]);
  });

  it('resolves portable keys to this list ids and reports what is missing', () => {
    const { matchedIds, missing } = createIndex().resolve(toItems('Invoice__c', 'Subscription__c', 'Account'));
    expect(matchedIds).toEqual(['0PS3', '0PS1']);
    expect(missing).toEqual(toItems('Subscription__c'));
  });

  it('matches API names case-insensitively, as Salesforce does', () => {
    const { matchedIds, missing } = createIndex().resolve(toItems('INVOICE__C', 'account'));
    expect(matchedIds).toEqual(['0PS3', '0PS1']);
    expect(missing).toEqual([]);
  });

  it('does not repeat an id when a set lists the same item twice', () => {
    expect(createIndex().resolve(toItems('Account', 'ACCOUNT')).matchedIds).toEqual(['0PS1']);
  });

  it('counts matches for the "N of M in this org" summary', () => {
    expect(createIndex().countMatches(toItems('Account', 'Lead', 'contact'))).toBe(2);
    expect(createIndex([]).countMatches(toItems('Account'))).toBe(0);
  });
});

describe('getApplySelectionMessage', () => {
  it('says nothing visible when every item was applied', () => {
    expect(getApplySelectionMessage({ setName: 'Billing', noun: OBJECTS, totalCount: 2, matchedCount: 2, missing: [] })).toBeNull();
  });

  it('names what was skipped on a partial apply', () => {
    expect(
      getApplySelectionMessage({
        setName: 'Billing',
        noun: OBJECTS,
        totalCount: 6,
        matchedCount: 4,
        missing: toItems('Invoice__c', 'Subscription__c'),
      }),
    ).toBe('Applied 4 of 6 objects from "Billing". 2 not found in this org: Invoice__c, Subscription__c.');
  });

  it('says the selection was left alone when nothing matched, and appends a hint', () => {
    expect(
      getApplySelectionMessage({
        setName: 'Billing',
        noun: OBJECTS,
        totalCount: 1,
        matchedCount: 0,
        missing: toItems('Invoice__c'),
        hint: 'A hint.',
      }),
    ).toBe('None of the 1 object in "Billing" were found in this org, so your selection was not changed: Invoice__c. A hint.');
  });

  it('names up to five missing items, then summarizes the rest', () => {
    expect(formatMissingItemLabels(toItems('A', 'B', 'C', 'D', 'E'))).toBe('A, B, C, D, E');
    expect(formatMissingItemLabels(toItems('A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'))).toBe('A, B, C, D, E and 3 more');
  });
});

describe('missing item hints', () => {
  it('points at the managed permission set toggle only when a missing item is a managed permission set', () => {
    const managedKeys = ['acme__Admin', 'acme__Viewer'];
    expect(getManagedPermissionSetMissingHint(toItems('Billing_Admin'), managedKeys)).toBeNull();
    expect(getManagedPermissionSetMissingHint(toItems('ACME__admin', 'Billing_Admin'), managedKeys)).toBe(
      '1 of these is a managed permission set. Turn on "Show managed permission sets" and apply the selection again to include it.',
    );
    expect(getManagedPermissionSetMissingHint(toItems('acme__Admin', 'acme__Viewer'), managedKeys)).toBe(
      '2 of these are managed permission sets. Turn on "Show managed permission sets" and apply the selection again to include them.',
    );
  });

  it('mentions profile filtering only when profiles are hidden and something is missing', () => {
    expect(getHiddenProfileMissingHint(toItems('Sales'), 0)).toBeNull();
    expect(getHiddenProfileMissingHint([], 3)).toBeNull();
    expect(getHiddenProfileMissingHint(toItems('Sales'), 3)).toBe(
      '3 profiles in this org are hidden because your Salesforce user does not have the View All Profiles permission, so some of these may exist.',
    );
  });
});

describe('getRecentsForScope', () => {
  function recent(key: string, surface: string, itemsHash: string): SelectionSetRecent {
    const date = new Date(0);
    return { key: `ssr_${key}`, itemType: 'sobject', surface, org: 'org', items: [], itemsHash, createdAt: date, updatedAt: date };
  }
  // Newest first, as getRecents returns them
  const recents = [
    recent('automation-sales', 'automation-control', 'sales'),
    recent('manager-billing', 'permission-manager', 'billing'),
    recent('manager-sales', 'permission-manager', 'sales'),
  ];

  it("lists only the current tool's recents for the tool scope", () => {
    expect(getRecentsForScope(recents, 'permission-manager', 'tool')).toEqual([
      { recent: recents[1], copyKeys: ['ssr_manager-billing'] },
      { recent: recents[2], copyKeys: ['ssr_manager-sales'] },
    ]);
  });

  it('lists the newest copy of each selection for the all-tools scope, standing in for the older copies', () => {
    expect(getRecentsForScope(recents, 'permission-manager', 'all')).toEqual([
      { recent: recents[0], copyKeys: ['ssr_automation-sales', 'ssr_manager-sales'] },
      { recent: recents[1], copyKeys: ['ssr_manager-billing'] },
    ]);
  });
});

describe('getSurfaceLabel', () => {
  it('names a surface by its tool, telling apart surfaces that share a tool', () => {
    expect(getSurfaceLabel('permission-manager')).toBe('Manage Permissions');
    expect(getSurfaceLabel('create-object')).toBe('Create Object');
    expect(getSurfaceLabel('create-fields')).toBe('Create Fields');
  });

  it('returns null for a surface this version does not know', () => {
    expect(getSurfaceLabel('some-future-tool')).toBeNull();
    expect(getSurfaceLabel('toString')).toBeNull();
  });
});
