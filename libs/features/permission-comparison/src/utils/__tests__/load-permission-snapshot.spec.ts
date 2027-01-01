import type { SalesforceOrgUi } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTabScopeObjectName, groupParentsByRowCount, loadPermissionSnapshot } from '../load-permission-snapshot';

const { assertPermissionSetsUnchanged, getPermissionAllowList, queryAll, queryWithRecordBudget } = vi.hoisted(() => ({
  assertPermissionSetsUnchanged: vi.fn(),
  getPermissionAllowList: vi.fn(),
  queryAll: vi.fn(),
  queryWithRecordBudget: vi.fn(),
}));

// The builders return a readable stand-in for the query, which is what the assertions are about
vi.mock('@jetstream/feature/analysis-shared', () => ({
  buildObjectPermissionsByParentSoql: () => 'object',
  buildFieldPermissionCountsByParentSoql: () => 'field-counts',
  buildFieldPermissionsByParentSoql: (parentIds: string[]) => `field:${parentIds.join(',')}`,
  buildTabSettingsByParentSoql: (_parentIds: string[], tabNames?: string[]) => `tab:${(tabNames || []).join(',')}`,
  buildSetupEntityAccessByParentSoql: (_parentIds: string[], types: string[]) => `setup:${types.join(',')}`,
  getPermissionAllowList,
}));
vi.mock('@jetstream/feature/manage-permissions', () => ({
  getQualifiedApiName: (name: string, namespacePrefix: string | null) => (namespacePrefix ? `${namespacePrefix}__${name}` : name),
  getQuerySystemPermissions: () => [],
}));
vi.mock('@jetstream/shared/client-logger', () => ({ logger: { warn: vi.fn() } }));
vi.mock('@jetstream/shared/data', () => ({ describeSObject: vi.fn(), queryAll, queryWithRecordBudget }));
vi.mock('../permission-set-identity', () => ({ assertPermissionSetsUnchanged }));

const org = { uniqueId: 'org', label: 'UAT' } as SalesforceOrgUi;
const permissionSets = [{ id: '0PS1', key: 'key', label: 'Sales Ops' }];

type OnPage = (records: Record<string, unknown>[]) => void;
type OnTotalSize = (totalSize: number) => void;

describe('getTabScopeObjectName', () => {
  it.each([
    ['standard-Account', 'Account'],
    ['My_Object__c', 'My_Object__c'],
    ['My_Web_Tab', null],
  ])('%s => %s', (tabName, expected) => {
    expect(getTabScopeObjectName(tabName)).toBe(expected);
  });
});

describe('groupParentsByRowCount', () => {
  it('packs small parents together and gives a large one its own group', () => {
    const rowCounts = new Map([
      ['a', 30],
      ['b', 60],
      ['c', 500],
      ['d', 10],
    ]);
    expect(groupParentsByRowCount(['a', 'b', 'c', 'd'], rowCounts, 100)).toEqual([['a', 'b'], ['c'], ['d']]);
  });

  it('keeps parents that were not counted', () => {
    expect(groupParentsByRowCount(['a', 'b', 'c'], new Map([['b', 100]]), 100)).toEqual([['a', 'b', 'c']]);
  });
});

describe('loadPermissionSnapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    assertPermissionSetsUnchanged.mockResolvedValue(undefined);
    queryAll.mockResolvedValue({ queryResults: { records: [] } });
    queryWithRecordBudget.mockResolvedValue({ truncated: false });
  });

  function getQueries(): string[] {
    return queryWithRecordBudget.mock.calls.map(([, soql]) => soql);
  }

  it('only reads the categories that were asked for', async () => {
    getPermissionAllowList.mockResolvedValue(new Set(['Account']));

    await loadPermissionSnapshot(org, permissionSets, { categories: ['object'], sobjects: [] });

    expect(getQueries()).toEqual(['object']);
    expect(getPermissionAllowList).toHaveBeenCalledTimes(1);
  });

  it('asks only for the tabs of the chosen objects', async () => {
    queryAll.mockResolvedValue({
      queryResults: { records: [{ Name: 'Renamed_Tab', Label: 'Renamed', SobjectName: 'Account' }] },
    });

    await loadPermissionSnapshot(org, permissionSets, { categories: ['tab'], sobjects: ['Account'] });

    expect(getQueries()).toEqual(['tab:standard-Account,Account,Renamed_Tab']);
  });

  it('fails before reading any rows when there are more than the budget allows', async () => {
    const onPage = vi.fn();
    queryWithRecordBudget.mockImplementation(async (_org, _soql, _isTooling, _budget, _onPage: OnPage, onTotalSize: OnTotalSize) => {
      onTotalSize(10_000_000);
      onPage();
      return { truncated: false };
    });

    await expect(loadPermissionSnapshot(org, permissionSets, { categories: ['field'], sobjects: [] })).rejects.toThrow(
      /UAT has more than 500,000 field permissions/,
    );
    expect(onPage).not.toHaveBeenCalled();
  });

  describe('field permissions', () => {
    const manyPermissionSets = Array.from({ length: 12 }, (_, i) => ({ id: `0PS${i}`, key: `key${i}`, label: `Set ${i}` }));

    function mockCounts(rowCount: number) {
      queryAll.mockResolvedValue({ queryResults: { records: manyPermissionSets.map(({ id }) => ({ ParentId: id, rowCount })) } });
    }

    it('uses the counts to fail before any rows are requested', async () => {
      mockCounts(50_000);

      await expect(loadPermissionSnapshot(org, manyPermissionSets, { categories: ['field'], sobjects: [] })).rejects.toThrow(
        /UAT has more than 500,000 field permissions/,
      );
      expect(queryWithRecordBudget).not.toHaveBeenCalled();
    });

    it('reads everything with a limited number of queries at a time', async () => {
      mockCounts(8_000);
      let running = 0;
      let maxRunning = 0;
      queryWithRecordBudget.mockImplementation(async (_org, soql: string, _isTooling, _budget, onPage: OnPage) => {
        maxRunning = Math.max(maxRunning, ++running);
        await Promise.resolve();
        onPage([{ Id: soql, ParentId: soql.replace('field:', ''), SobjectType: 'Account', Field: 'Account.Name' }]);
        running--;
        return { truncated: false };
      });

      const { snapshot } = await loadPermissionSnapshot(org, manyPermissionSets, { categories: ['field'], sobjects: [] });

      expect(maxRunning).toBe(5);
      expect(snapshot.fieldPermissions.map(({ parentId }) => parentId).sort()).toEqual(manyPermissionSets.map(({ id }) => id).sort());
    });

    it('stops sending queries after one fails', async () => {
      mockCounts(8_000);
      queryWithRecordBudget.mockRejectedValue(new Error('Salesforce is unavailable'));

      await expect(loadPermissionSnapshot(org, manyPermissionSets, { categories: ['field'], sobjects: [] })).rejects.toThrow(
        'Salesforce is unavailable',
      );
      await new Promise((resolve) => setTimeout(resolve));
      expect(queryWithRecordBudget).toHaveBeenCalledTimes(5);
    });

    it('reads everything with one query when the rows cannot be counted', async () => {
      queryAll.mockRejectedValue(new Error('Timeout'));

      await loadPermissionSnapshot(org, manyPermissionSets, { categories: ['field'], sobjects: [] });

      expect(getQueries()).toEqual([`field:${manyPermissionSets.map(({ id }) => id).join(',')}`]);
    });
  });

  it('fails when a profile or permission set is no longer what it was matched on', async () => {
    assertPermissionSetsUnchanged.mockRejectedValue(new Error('No longer exists'));

    await expect(loadPermissionSnapshot(org, permissionSets, { categories: ['object'], sobjects: [] })).rejects.toThrow('No longer exists');
    expect(queryWithRecordBudget).not.toHaveBeenCalled();
  });

  it('translates class ids to names and reports access it cannot translate', async () => {
    queryAll.mockImplementation(async (_org, soql: string) => {
      if (soql.includes('FROM ApexPage')) {
        throw new Error('No access');
      }
      return { queryResults: { records: soql.includes('FROM ApexClass') ? [{ Id: '01p1', Name: 'Util', NamespacePrefix: 'pkg' }] : [] } };
    });
    queryWithRecordBudget.mockImplementation(async (_org, _soql, _isTooling, _budget, onPage: OnPage) => {
      onPage([
        { Id: '0J1', ParentId: '0PS1', SetupEntityId: '01p1', SetupEntityType: 'ApexClass' },
        { Id: '0J2', ParentId: '0PS1', SetupEntityId: '01p2', SetupEntityType: 'ApexClass' },
      ]);
      return { truncated: false };
    });

    const { snapshot } = await loadPermissionSnapshot(org, permissionSets, { categories: ['setup'], sobjects: [] });

    expect(getQueries()).toEqual(['setup:ApexClass,CustomPermission']);
    expect(snapshot.setupEntityAccess).toEqual([{ id: '0J1', parentId: '0PS1', entityType: 'ApexClass', name: 'pkg__Util' }]);
    expect(snapshot.warnings).toHaveLength(2);
  });
});
