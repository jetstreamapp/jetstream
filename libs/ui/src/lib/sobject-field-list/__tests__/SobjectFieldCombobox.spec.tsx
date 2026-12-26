import { describeSObject } from '@jetstream/shared/data';
import { ListItem, SalesforceOrgUi } from '@jetstream/types';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import SobjectFieldCombobox from '../SobjectFieldCombobox';

vi.mock('@jetstream/shared/data', () => ({
  describeSObject: vi.fn(),
  onCachedMetadataChanged: vi.fn(() => () => undefined),
  onUserReturned: vi.fn(() => () => undefined),
  recheckCachedMetadata: vi.fn(),
}));

let renderedItems: string[] = [];
vi.mock('../../form/combobox/ComboboxWithItemsVirtual', () => ({
  default: ({ items }: { items: ListItem[] }) => {
    renderedItems = items.map(({ id }) => id);
    return null;
  },
}));

type DescribeResponse = Awaited<ReturnType<typeof describeSObject>>;

const orgA = { uniqueId: 'org-a' } as SalesforceOrgUi;
const orgB = { uniqueId: 'org-b' } as SalesforceOrgUi;

let pendingRequests: { key: string; resolve: (fieldName: string) => void; reject: (error: Error) => void }[];

function renderCombobox() {
  const getElement = (org: SalesforceOrgUi, sobject: string) => (
    <SobjectFieldCombobox selectedOrg={org} selectedSObject={sobject} selectedField={null} onSelectField={vi.fn()} />
  );
  const { rerender } = render(getElement(orgA, 'Account'));
  return { change: (org: SalesforceOrgUi, sobject: string) => rerender(getElement(org, sobject)) };
}

describe('SobjectFieldCombobox', () => {
  beforeEach(() => {
    pendingRequests = [];
    vi.mocked(describeSObject).mockImplementation(
      (org, sobject) =>
        new Promise((resolve, reject) => {
          pendingRequests.push({
            key: `${org.uniqueId}:${sobject}`,
            resolve: (fieldName) => resolve({ data: { fields: [{ name: fieldName, label: fieldName }] } } as DescribeResponse),
            reject,
          });
        }),
    );
  });

  test.each([
    { changed: 'object', org: orgA, sobject: 'Contact', expectedKey: 'org-a:Contact' },
    { changed: 'org', org: orgB, sobject: 'Account', expectedKey: 'org-b:Account' },
  ])('loads the new $changed and ignores the response for the prior one', async ({ org, sobject, expectedKey }) => {
    const { change } = renderCombobox();
    change(org, sobject);
    expect(pendingRequests.map(({ key }) => key)).toEqual(['org-a:Account', expectedKey]);

    await act(async () => pendingRequests[0].resolve('Stale__c'));
    expect(renderedItems).toEqual([]);

    await act(async () => pendingRequests[1].resolve('Current__c'));
    expect(renderedItems).toEqual(['Current__c']);
  });

  test('replaces fields that already loaded when only the org changes', async () => {
    const { change } = renderCombobox();
    await act(async () => pendingRequests[0].resolve('OrgA__c'));

    change(orgB, 'Account');
    expect(renderedItems).toEqual([]);
    await act(async () => pendingRequests[1].resolve('OrgB__c'));

    expect(renderedItems).toEqual(['OrgB__c']);
  });
});
