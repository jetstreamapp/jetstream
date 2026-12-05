import { SelectionSetItem, SelectionSetSurface } from '@jetstream/types';
import Dexie from 'dexie';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  getSelectionSignature,
  SELECTION_SET_MAX_ITEMS,
  SELECTION_SET_MAX_RECENTS_PER_TOOL,
  SELECTION_SET_MAX_SAVED,
  selectionSetDb,
  SelectionSetLimitError,
  SelectionSetNameConflictError,
} from '../selection-set.db';
import { createDexieInstance, getDexieDb, setDexieDbInstance } from '../ui-db';

function toItems(...keys: string[]): SelectionSetItem[] {
  return keys.map((key) => ({ key, label: `${key} label` }));
}

function saveInput(name: string, items: SelectionSetItem[], overrides: Partial<Parameters<typeof selectionSetDb.saveSet>[0]> = {}) {
  return {
    itemType: 'sobject' as const,
    surface: null,
    name,
    items,
    sourceOrgId: 'org-a',
    sourceOrgLabel: 'Org A',
    ...overrides,
  };
}

function captureInput(
  sessionKey: ReturnType<typeof selectionSetDb.generateRecentKey>,
  items: SelectionSetItem[],
  org = 'org-a',
  surface: SelectionSetSurface = 'permission-manager',
) {
  return { sessionKey, itemType: 'sobject' as const, surface, org, items };
}

describe('selectionSetDb', () => {
  beforeAll(() => {
    Dexie.dependencies.indexedDB = new IDBFactory();
    Dexie.dependencies.IDBKeyRange = IDBKeyRange;
    setDexieDbInstance(createDexieInstance('selection-set-spec'));
  });

  beforeEach(async () => {
    await getDexieDb().selection_set.clear();
    await getDexieDb().selection_set_recent.clear();
  });

  it('generates prefixed keys', () => {
    expect(selectionSetDb.generateSetKey()).toMatch(/^ss_[0-9a-f-]{36}$/);
    expect(selectionSetDb.generateRecentKey()).toMatch(/^ssr_[0-9a-f-]{36}$/);
  });

  it('ignores order, duplicates and key casing when comparing selections', () => {
    expect(getSelectionSignature(toItems('Account', 'contact'))).toBe(getSelectionSignature(toItems('CONTACT', 'account', 'Account')));
    expect(getSelectionSignature(toItems('Account'))).not.toBe(getSelectionSignature(toItems('Account', 'Contact')));
  });

  describe('saved sets', () => {
    it('saves with Date timestamps and lists shared and tool-only sets for a tool, by name', async () => {
      const shared = await selectionSetDb.saveSet(saveInput('zebra', toItems('Account', 'Contact')));
      const toolOnly = await selectionSetDb.saveSet(saveInput('Apple', toItems('Lead'), { surface: 'permission-manager' }));
      await selectionSetDb.saveSet(saveInput('other tool', toItems('Lead'), { surface: 'automation-control' }));
      await selectionSetDb.saveSet(saveInput('profiles', toItems('Admin'), { itemType: 'profile' }));

      expect(shared.createdAt).toBeInstanceOf(Date);
      expect(shared.updatedAt).toBeInstanceOf(Date);
      const sets = await selectionSetDb.getSets('sobject', 'permission-manager');
      expect(sets.map(({ key }) => key)).toEqual([toolOnly.key, shared.key]);
    });

    it('trims names and rejects an empty name', async () => {
      const saved = await selectionSetDb.saveSet(saveInput('  Billing  ', toItems('Account')));
      expect(saved.name).toBe('Billing');
      await expect(selectionSetDb.saveSet(saveInput('   ', toItems('Account')))).rejects.toThrow('A name is required');
    });

    it('finds a set by name case-insensitively within an item type, across tools', async () => {
      const saved = await selectionSetDb.saveSet(saveInput('Billing', toItems('Account'), { surface: 'automation-control' }));
      expect((await selectionSetDb.findSetByName('sobject', ' billing '))?.key).toBe(saved.key);
      expect(await selectionSetDb.findSetByName('profile', 'Billing')).toBeUndefined();
    });

    it('overwrites an existing set in place, keeping its key and creation time and bumping updatedAt', async () => {
      const original = await selectionSetDb.saveSet(saveInput('Billing', toItems('Account')));
      await new Promise((resolve) => setTimeout(resolve, 5));
      const replaced = await selectionSetDb.saveSet(saveInput('billing', toItems('Invoice__c'), { replaceKey: original.key }));

      expect(replaced.key).toBe(original.key);
      expect(replaced.createdAt).toEqual(original.createdAt);
      expect(replaced.updatedAt.getTime()).toBeGreaterThan(original.updatedAt.getTime());
      expect(await getDexieDb().selection_set.count()).toBe(1);
      expect((await getDexieDb().selection_set.get(original.key))?.items).toEqual(toItems('Invoice__c'));
    });

    it('refuses a new set, or a rename, that takes a name already used for the item type', async () => {
      const billing = await selectionSetDb.saveSet(saveInput('Billing', toItems('Account')));
      const sales = await selectionSetDb.saveSet(saveInput('Sales', toItems('Lead'), { surface: 'automation-control' }));
      await selectionSetDb.saveSet(saveInput('Billing', toItems('Admin'), { itemType: 'profile' }));

      const saveError = await selectionSetDb.saveSet(saveInput(' billing ', toItems('Contact'))).catch((ex) => ex);
      expect(saveError).toBeInstanceOf(SelectionSetNameConflictError);
      expect(saveError.existing.key).toBe(billing.key);

      await expect(selectionSetDb.renameSet(sales.key, 'BILLING')).rejects.toBeInstanceOf(SelectionSetNameConflictError);
      expect((await getDexieDb().selection_set.get(sales.key))?.name).toBe('Sales');

      // Renaming a set to a new casing of its own name is not a conflict
      await selectionSetDb.renameSet(billing.key, 'BILLING');
      expect((await getDexieDb().selection_set.get(billing.key))?.name).toBe('BILLING');
    });

    it('lets only one of two concurrent saves under the same name through', async () => {
      const results = await Promise.allSettled([
        selectionSetDb.saveSet(saveInput('Billing', toItems('Account'))),
        selectionSetDb.saveSet(saveInput('billing', toItems('Contact'))),
      ]);

      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      expect(rejected?.reason).toBeInstanceOf(SelectionSetNameConflictError);
      expect(await getDexieDb().selection_set.count()).toBe(1);
    });

    it('renames, updates items and deletes, bumping updatedAt on every write', async () => {
      const saved = await selectionSetDb.saveSet(saveInput('Billing', toItems('Account')));
      let previousUpdatedAt = saved.updatedAt.getTime();
      const expectBumped = async () => {
        const current = await getDexieDb().selection_set.get(saved.key);
        expect(current?.updatedAt).toBeInstanceOf(Date);
        expect(current?.updatedAt.getTime()).toBeGreaterThan(previousUpdatedAt);
        previousUpdatedAt = current?.updatedAt.getTime() ?? 0;
        return current;
      };

      await new Promise((resolve) => setTimeout(resolve, 5));
      await selectionSetDb.renameSet(saved.key, ' Invoicing ');
      expect((await expectBumped())?.name).toBe('Invoicing');

      await new Promise((resolve) => setTimeout(resolve, 5));
      await selectionSetDb.updateSetItems(saved.key, { items: toItems('Lead'), sourceOrgId: 'org-b', sourceOrgLabel: 'Org B' });
      const updated = await expectBumped();
      expect(updated).toMatchObject({ items: toItems('Lead'), sourceOrgId: 'org-b', sourceOrgLabel: 'Org B' });

      await selectionSetDb.deleteSet(saved.key);
      expect(await getDexieDb().selection_set.count()).toBe(0);
    });

    it('refuses a set over the item cap, on save and on update', async () => {
      const tooMany = Array.from({ length: SELECTION_SET_MAX_ITEMS + 1 }, (_, i) => ({ key: `Object${i}__c`, label: `Object ${i}` }));
      await expect(selectionSetDb.saveSet(saveInput('Too big', tooMany))).rejects.toBeInstanceOf(SelectionSetLimitError);

      const saved = await selectionSetDb.saveSet(saveInput('Small', toItems('Account')));
      await expect(
        selectionSetDb.updateSetItems(saved.key, { items: tooMany, sourceOrgId: null, sourceOrgLabel: null }),
      ).rejects.toBeInstanceOf(SelectionSetLimitError);
      expect((await getDexieDb().selection_set.get(saved.key))?.items).toEqual(toItems('Account'));
    });

    it('refuses a new set beyond the per-user cap but still allows overwriting one', async () => {
      const now = new Date();
      await getDexieDb().selection_set.bulkPut(
        Array.from({ length: SELECTION_SET_MAX_SAVED }, (_, i) => ({
          key: selectionSetDb.generateSetKey(),
          itemType: 'sobject' as const,
          surface: null,
          name: `Set ${i}`,
          items: toItems('Account'),
          sourceOrgId: null,
          sourceOrgLabel: null,
          createdAt: now,
          updatedAt: now,
        })),
      );
      await expect(selectionSetDb.saveSet(saveInput('One more', toItems('Account')))).rejects.toBeInstanceOf(SelectionSetLimitError);

      const existing = await selectionSetDb.findSetByName('sobject', 'Set 0');
      await expect(selectionSetDb.saveSet(saveInput('Set 0', toItems('Lead'), { replaceKey: existing?.key }))).resolves.toBeTruthy();
      expect(await getDexieDb().selection_set.count()).toBe(SELECTION_SET_MAX_SAVED);
    });
  });

  describe('recent selections', () => {
    it('evolves one session row instead of adding a row per change', async () => {
      const sessionKey = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account', 'Contact')));
      const first = await getDexieDb().selection_set_recent.get(sessionKey);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account', 'Contact', 'Lead')));

      const recents = await selectionSetDb.getRecents('sobject', 'org-a');
      expect(recents).toHaveLength(1);
      expect(recents[0].items).toEqual(toItems('Account', 'Contact', 'Lead'));
      expect(recents[0].createdAt).toEqual(first?.createdAt);
      expect(recents[0].updatedAt.getTime()).toBeGreaterThan(first?.updatedAt.getTime() ?? 0);
      expect(recents[0].itemsHash).toMatch(/^[0-9a-f]{40}$/);
    });

    it('does not keep a selection below the minimum size, and removes the session row when it shrinks below it', async () => {
      const sessionKey = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account')));
      expect(await getDexieDb().selection_set_recent.count()).toBe(0);

      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account', 'Contact')));
      expect(await getDexieDb().selection_set_recent.count()).toBe(1);
      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account')));
      expect(await getDexieDb().selection_set_recent.count()).toBe(0);
    });

    it('skips a selection that matches a saved set, whatever the order or casing', async () => {
      await selectionSetDb.saveSet(saveInput('Billing', toItems('Account', 'Invoice__c')));
      const sessionKey = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account', 'Contact')));

      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('INVOICE__C', 'account')));
      expect(await getDexieDb().selection_set_recent.count()).toBe(0);
    });

    it('keeps a selection that only matches a set saved for another tool', async () => {
      await selectionSetDb.saveSet(saveInput('Billing', toItems('Account', 'Invoice__c'), { surface: 'permission-analysis' }));
      const sessionKey = selectionSetDb.generateRecentKey();

      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account', 'Invoice__c')));
      expect(await getDexieDb().selection_set_recent.count()).toBe(1);
    });

    it('moves a matching recent to the top instead of storing the same selection twice', async () => {
      const olderSession = selectionSetDb.generateRecentKey();
      const otherSession = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(olderSession, toItems('Account', 'Contact')));
      await new Promise((resolve) => setTimeout(resolve, 5));
      await selectionSetDb.captureRecent(captureInput(otherSession, toItems('Lead', 'Opportunity')));

      const newSession = selectionSetDb.generateRecentKey();
      await new Promise((resolve) => setTimeout(resolve, 5));
      await selectionSetDb.captureRecent(captureInput(newSession, toItems('Contact', 'Account')));

      const recents = await selectionSetDb.getRecents('sobject', 'org-a');
      expect(recents.map(({ key }) => key)).toEqual([olderSession, otherSession]);
    });

    it('keeps only the newest recents per item type, org and tool', async () => {
      const otherToolSession = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(otherToolSession, toItems('Account', 'Case'), 'org-a', 'automation-control'));
      const keys: string[] = [];
      for (let i = 0; i < SELECTION_SET_MAX_RECENTS_PER_TOOL + 3; i++) {
        const sessionKey = selectionSetDb.generateRecentKey();
        keys.push(sessionKey);
        await new Promise((resolve) => setTimeout(resolve, 2));
        await selectionSetDb.captureRecent(captureInput(sessionKey, toItems(`Object${i}__c`, 'Account')));
      }
      const otherOrgSession = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(otherOrgSession, toItems('Account', 'Contact'), 'org-b'));

      const recents = await selectionSetDb.getRecents('sobject', 'org-a');
      expect(recents.map(({ key }) => key)).toEqual([...keys.slice(-SELECTION_SET_MAX_RECENTS_PER_TOOL).reverse(), otherToolSession]);
      expect(await selectionSetDb.getRecents('sobject', 'org-b')).toHaveLength(1);
    });

    it('keeps the same selection once per tool rather than moving it between tools', async () => {
      const managerSession = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(managerSession, toItems('Account', 'Contact')));
      await new Promise((resolve) => setTimeout(resolve, 5));
      const automationSession = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(automationSession, toItems('Contact', 'Account'), 'org-a', 'automation-control'));

      const recents = await selectionSetDb.getRecents('sobject', 'org-a');
      expect(recents.map(({ key, surface }) => [key, surface])).toEqual([
        [automationSession, 'automation-control'],
        [managerSession, 'permission-manager'],
      ]);
    });

    it('promotes a recent to a saved set and removes the recent', async () => {
      const sessionKey = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account', 'Contact')));

      const saved = await selectionSetDb.saveRecentAsSet('org-a', saveInput('Sales', toItems('Account', 'Contact')));
      expect(await getDexieDb().selection_set_recent.count()).toBe(0);
      expect(await getDexieDb().selection_set.get(saved.key)).toMatchObject({ name: 'Sales' });
    });

    it('removes only the copies of a promoted recent that the new set is listed in', async () => {
      const managerSession = selectionSetDb.generateRecentKey();
      const automationSession = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(managerSession, toItems('Account', 'Contact')));
      await selectionSetDb.captureRecent(captureInput(automationSession, toItems('Account', 'Contact'), 'org-a', 'automation-control'));

      // A set listed only in Permission Manager covers that tool's copy, not Automation Control's
      await selectionSetDb.saveRecentAsSet('org-a', saveInput('Sales', toItems('Account', 'Contact'), { surface: 'permission-manager' }));
      expect((await getDexieDb().selection_set_recent.toArray()).map(({ key }) => key)).toEqual([automationSession]);

      await selectionSetDb.captureRecent(captureInput(managerSession, toItems('Lead', 'Case')));
      const otherSession = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(otherSession, toItems('Case', 'Lead'), 'org-a', 'automation-control'));
      await selectionSetDb.saveRecentAsSet('org-a', saveInput('Cases everywhere', toItems('Lead', 'Case')));
      expect((await getDexieDb().selection_set_recent.toArray()).map(({ key }) => key)).toEqual([automationSession]);
    });

    it('removes copies of the saved selection, not of the selection its session row has moved on to', async () => {
      const sessionKey = selectionSetDb.generateRecentKey();
      const otherSession = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account', 'Contact')));
      await selectionSetDb.captureRecent(captureInput(otherSession, toItems('Account', 'Contact'), 'org-a', 'automation-control'));
      // The save form was opened on Account + Contact, then the list it came from changed its selection
      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Lead', 'Case')));
      const leadCaseSession = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(leadCaseSession, toItems('Lead', 'Case'), 'org-a', 'automation-control'));

      await selectionSetDb.saveRecentAsSet('org-a', saveInput('Sales', toItems('Account', 'Contact')));
      const remainingKeys = (await getDexieDb().selection_set_recent.toArray()).map(({ key }) => key);
      expect(remainingKeys).toHaveLength(2);
      expect(remainingKeys).toEqual(expect.arrayContaining([sessionKey, leadCaseSession]));
    });

    it('removes the covered copies even when the session row it was opened from is gone', async () => {
      const sessionKey = selectionSetDb.generateRecentKey();
      const otherSession = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account', 'Contact')));
      await selectionSetDb.captureRecent(captureInput(otherSession, toItems('Account', 'Contact'), 'org-a', 'automation-control'));
      // The save form was opened on Account + Contact, then the list it came from dropped below the minimum
      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account')));
      const otherOrgSession = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(otherOrgSession, toItems('Account', 'Contact'), 'org-b'));

      await selectionSetDb.saveRecentAsSet('org-a', saveInput('Sales', toItems('Account', 'Contact')));
      expect((await getDexieDb().selection_set_recent.toArray()).map(({ key }) => key)).toEqual([otherOrgSession]);
    });

    it('keeps the recent when promoting it fails', async () => {
      const sessionKey = selectionSetDb.generateRecentKey();
      await selectionSetDb.captureRecent(captureInput(sessionKey, toItems('Account', 'Contact')));

      await expect(selectionSetDb.saveRecentAsSet('org-a', saveInput(' ', toItems('Account', 'Contact')))).rejects.toThrow();
      expect(await getDexieDb().selection_set_recent.count()).toBe(1);
    });
  });
});
