import { normalizeRecipe } from '@jetstream/data-migration-engine';
import 'fake-indexeddb/auto';
import {
  clearIdMap,
  countIdMap,
  createRun,
  deleteRun,
  getRunSummary,
  idMapStore,
  listIdMapPairs,
  listRecipes,
} from '../migration-registry';
import { withRunLock } from '../run-lock';

let scopeName = 'registry-test';

vi.mock('@jetstream/ui/db', () => ({
  getDexieDb: () => ({ name: scopeName }),
  onLocalStorageScopeCleared: () => undefined,
}));

vi.mock('../run-lock', () => ({ withRunLock: vi.fn() }));

const RECIPE = normalizeRecipe({
  schemaVersion: 1,
  id: 'recipe',
  name: 'Recipe',
  roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
});
const ORGS = { sourceOrgUniqueId: 'source', sourceOrgLabel: 'Source', targetOrgUniqueId: 'target', targetOrgLabel: 'Target' };

describe('migration registry', () => {
  it('forgets remembered records of one pair of orgs only', async () => {
    await idMapStore.put('A', 'B', [
      { sourceId: '1', targetId: 'x', sobject: 'Account' },
      { sourceId: '2', targetId: 'y', sobject: 'Account' },
    ]);
    await idMapStore.put('A', 'C', [{ sourceId: '1', targetId: 'z', sobject: 'Account' }]);
    expect(await listIdMapPairs()).toEqual([
      { sourceOrgId: 'A', targetOrgId: 'B', count: 2 },
      { sourceOrgId: 'A', targetOrgId: 'C', count: 1 },
    ]);

    await clearIdMap('A', 'B');
    expect(await countIdMap('A', 'B')).toBe(0);
    expect(await idMapStore.get('A', 'C', ['1'])).toEqual(['z']);
  });

  it('finds a record whichever form of the Ids is used', async () => {
    const [sourceOrg, targetOrg] = ['00D000000000001', '00D000000000002'];
    await idMapStore.put(sourceOrg, `${targetOrg}EAA`, [
      { sourceId: '001000000000001', targetId: '001000000000009AAA', sobject: 'Account' },
    ]);
    expect(await idMapStore.get(`${sourceOrg}EAA`, targetOrg, ['001000000000001AAA', 'NEW-ACCOUNT'])).toEqual([
      '001000000000009AAA',
      undefined,
    ]);
    expect(await countIdMap(sourceOrg, targetOrg)).toBe(1);
    await clearIdMap(sourceOrg, targetOrg);
  });

  it('forgets an entry only while it still points at the given record', async () => {
    const rows = [
      { sourceId: '1', targetId: '001000000000001AAA', sobject: 'Account' },
      { sourceId: '2', targetId: '001000000000002AAA', sobject: 'Account' },
    ];
    await idMapStore.put('A', 'D', rows);
    // A second migration writes the first record again
    await idMapStore.put('A', 'D', [{ ...rows[0], targetId: '001000000000003AAA' }]);
    await idMapStore.remove('A', 'D', rows);
    expect(await idMapStore.get('A', 'D', ['1', '2'])).toEqual(['001000000000003AAA', undefined]);
    await clearIdMap('A', 'D');
  });

  it('puts back what an entry was before, unless it was replaced since', async () => {
    const rows = [
      { sourceId: '1', targetId: '001000000000001AAA', sobject: 'Account' },
      { sourceId: '2', targetId: '001000000000002AAA', sobject: 'Account' },
    ];
    await idMapStore.put('A', 'E', rows);
    await idMapStore.remove('A', 'E', [
      { sourceId: '1', targetId: '001000000000001', previousTargetId: '001000000000008AAA' },
      { sourceId: '2', targetId: '001000000000003AAA', previousTargetId: '001000000000009AAA' },
    ]);
    expect(await idMapStore.get('A', 'E', ['1', '2'])).toEqual(['001000000000008AAA', '001000000000002AAA']);
    await clearIdMap('A', 'E');
  });

  it('still reads what was remembered before Ids were stored in one form', async () => {
    // Imported here because Dexie looks for IndexedDB as it loads, which has to come after the stand-in for it
    const { default: Dexie } = await import('dexie');
    const legacy = new Dexie('legacy-test-mig-index');
    legacy.version(1).stores({ runs: 'id, updatedAt', recipes: 'id, updatedAt', idmap: 'key, pair' });
    const shortPair = '00D000000000001|00D000000000002EAA';
    const fullPair = '00D000000000001EAA|00D000000000002EAA';
    await legacy.table('idmap').bulkPut([
      { key: `${shortPair}|001000000000001`, pair: shortPair, targetId: 'old', sobject: 'Account' },
      { key: `${shortPair}|001000000000002`, pair: shortPair, targetId: 'kept', sobject: 'Account' },
      { key: `${fullPair}|001000000000001AAA`, pair: fullPair, targetId: 'current', sobject: 'Account' },
      { key: `${fullPair}|NEW-ACCOUNT`, pair: fullPair, targetId: 'added', sobject: 'Account' },
    ]);
    await legacy.table('recipes').put({ id: 'r', updatedAt: 1, name: 'Saved' });
    legacy.close();

    scopeName = 'legacy-test';
    try {
      expect(await listIdMapPairs()).toEqual([{ sourceOrgId: '00D000000000001EAA', targetOrgId: '00D000000000002EAA', count: 3 }]);
      expect(
        await idMapStore.get('00D000000000001EAA', '00D000000000002EAA', ['001000000000001AAA', '001000000000002AAA', 'NEW-ACCOUNT']),
      ).toEqual(['current', 'kept', 'added']);
      expect(await listRecipes()).toHaveLength(1);
    } finally {
      scopeName = 'registry-test';
    }
  });

  it('keeps a migration that is running in another tab', async () => {
    const { runId, db } = await createRun(RECIPE, ORGS);
    db.close();

    vi.mocked(withRunLock).mockResolvedValueOnce({ acquired: false });
    await expect(deleteRun(runId)).rejects.toThrow('running in another tab');
    expect(await getRunSummary(runId)).toBeDefined();

    vi.mocked(withRunLock).mockImplementationOnce(async (_runId, work) => ({ acquired: true, result: await work() }));
    await deleteRun(runId);
    expect(await getRunSummary(runId)).toBeUndefined();
  });
});
