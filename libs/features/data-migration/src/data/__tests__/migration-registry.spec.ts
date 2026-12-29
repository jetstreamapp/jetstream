import type { LedgerBatch, LedgerRecord, LedgerRun, RecordState } from '@jetstream/data-migration-engine';
import { normalizeRecipe } from '@jetstream/data-migration-engine';
import 'fake-indexeddb/auto';
import {
  clearIdMap,
  countIdMap,
  createRun,
  deleteRun,
  findBlockingMigration,
  getRunSummary,
  getStoredRunStatus,
  idMapStore,
  listIdMapPairs,
  listRecipes,
  listRuns,
  openRun,
} from '../migration-registry';
import { listWritingRunIds, withRunLock } from '../run-lock';

let scopeName = 'registry-test';

vi.mock('@jetstream/ui/db', () => ({
  getDexieDb: () => ({ name: scopeName }),
  onLocalStorageScopeCleared: () => undefined,
}));

vi.mock('../run-lock', () => ({ withRunLock: vi.fn(), listWritingRunIds: vi.fn(async () => new Set()) }));

const RECIPE = normalizeRecipe({
  schemaVersion: 1,
  id: 'recipe',
  name: 'Recipe',
  roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
});
const ORGS = { sourceOrgUniqueId: 'source', sourceOrgLabel: 'Source', targetOrgUniqueId: 'target', targetOrgLabel: 'Target' };

describe('migration registry', () => {
  it('reads how far a migration got from the migration itself, because a crash leaves the list behind', async () => {
    const { runId, db } = await createRun(RECIPE, ORGS);
    await db.patchRun({ phase: 'loading', status: 'paused', lookupFailures: 1 });
    await db.putRecords(
      ['s1', 's2', 's3'].map((sourceId) => ({
        ...({ sobject: 'Account', chunk: 0, row: 0, name: '', action: 'insert', targetId: null, attempts: 0 } as const),
        sourceId,
        state: sourceId === 's3' ? 'created' : 'pending',
      })),
    );
    await db.putBatch({
      ...({ id: 'b1', sobject: 'Account', api: 'bulk', op: 'insert', purpose: 'load', state: 'sent', sentAt: 1 } as const),
      sourceIds: ['s1', 's2'],
    });
    db.close();
    expect((await getRunSummary(runId))?.phase).toBe('new');
    expect(await getStoredRunStatus(runId)).toEqual({
      phase: 'loading',
      status: 'paused',
      counts: { pending: 2, created: 1 },
      lookupFailures: 1,
      inFlight: 2,
    });
  });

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

  it('knows which records were written, and puts back what they were', async () => {
    const [first, second] = ['001000000000001AAA', '001000000000002AAA'];
    await idMapStore.put('A', 'F', [{ sourceId: '1', targetId: first, sobject: 'Account', isWritten: true }]);
    await idMapStore.put('A', 'F', [{ sourceId: '2', targetId: second, sobject: 'Account' }]);
    expect(await idMapStore.getEntries('A', 'F', ['1', '2', '3'])).toEqual([
      { targetId: first, isWritten: true },
      { targetId: second, isWritten: false },
      undefined,
    ]);
    await idMapStore.put('A', 'F', [{ sourceId: '1', targetId: second, sobject: 'Account', isWritten: false }]);
    await idMapStore.remove('A', 'F', [{ sourceId: '1', targetId: second, previousTargetId: first, previousIsWritten: true }]);
    expect(await idMapStore.getEntries('A', 'F', ['1'])).toEqual([{ targetId: first, isWritten: true }]);
    await clearIdMap('A', 'F');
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
      expect(await idMapStore.getSources('00D000000000001EAA', '00D000000000002EAA', ['current', 'old'])).toMatchObject([
        { sourceId: '001000000000001AAA', targetId: 'current', isWritten: false },
      ]);
    } finally {
      scopeName = 'registry-test';
    }
  });

  it('finds the source records that became a target record, of the same two orgs only', async () => {
    const [short, full] = ['001000000000001', '001000000000001AAA'];
    await idMapStore.put('A', 'G', [
      { sourceId: '1', targetId: full, sobject: 'Account', isWritten: true },
      { sourceId: '2', targetId: short, sobject: 'Account', isLinked: true },
      { sourceId: '3', targetId: '001000000000002AAA', sobject: 'Account', isWritten: true },
    ]);
    await idMapStore.put('A', 'H', [{ sourceId: '4', targetId: full, sobject: 'Account', isWritten: true }]);
    const expected = [
      { sourceId: '1', targetId: full, isWritten: true },
      { sourceId: '2', targetId: short, isWritten: false, isLinked: true },
    ];
    for (const targetId of [short, full]) {
      const sources = await idMapStore.getSources('A', 'G', [targetId]);
      expect(sources.sort((first, second) => first.sourceId.localeCompare(second.sourceId))).toEqual(expected);
    }
    expect(await idMapStore.getSources('A', 'G', [])).toEqual([]);
    await idMapStore.remove('A', 'G', [{ sourceId: '1', targetId: full }]);
    expect(await idMapStore.getSources('A', 'G', [full])).toHaveLength(1);
    await Promise.all([clearIdMap('A', 'G'), clearIdMap('A', 'H')]);
  });

  it('finds them among 100,000 remembered records without reading all of those', async () => {
    const getId = (i: number) => `001${String(i).padStart(12, '0')}`;
    await idMapStore.put(
      'A',
      'I',
      Array.from({ length: 100_000 }, (_, i) => ({ sourceId: `s${i}`, targetId: getId(i), sobject: 'Account', isWritten: true })),
    );
    const read = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    const targetIds = Array.from({ length: 200 }, (_, i) => getId(i * 500));
    expect(await idMapStore.getSources('A', 'I', targetIds)).toHaveLength(200);
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    await clearIdMap('A', 'I');
  }, 60_000);

  it('finds them after an upgrade from the version before', async () => {
    const { default: Dexie } = await import('dexie');
    const previous = new Dexie('previous-test-mig-index');
    previous.version(1).stores({ runs: 'id, updatedAt', recipes: 'id, updatedAt', idmap: 'key, pair' });
    previous.version(2).upgrade(() => undefined);
    const pair = '00D000000000001EAA|00D000000000002EAA';
    await previous
      .table('idmap')
      .put({ key: `${pair}|001000000000001AAA`, pair, targetId: '001000000000009', sobject: 'Account', isWritten: true });
    previous.close();
    scopeName = 'previous-test';
    try {
      expect(await idMapStore.getSources('00D000000000001', '00D000000000002', ['001000000000009AAA'])).toMatchObject([
        { sourceId: '001000000000001AAA', isWritten: true },
      ]);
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

  describe('another migration between the same orgs', () => {
    const PAIR = { sourceOrgId: '00D000000000005', targetOrgId: '00D000000000006' };
    const NEW_RUN = { ...PAIR, sourceOrgId: '00D000000000005EAA', id: 'new', phase: 'resolved', recipe: RECIPE, stats: {} } as const;
    const CONTINUED_RUN = { ...NEW_RUN, phase: 'loading' } as const;

    async function addRun(patch: Partial<LedgerRun>, { state, hasSentBatch }: { state?: RecordState; hasSentBatch?: boolean } = {}) {
      const { runId, db } = await createRun(RECIPE, ORGS);
      await db.patchRun({ ...PAIR, ...patch });
      if (state) {
        await db.putRecords([{ sourceId: 's1', sobject: 'Account', name: 'Acme', state } as LedgerRecord]);
      }
      if (hasSentBatch) {
        await db.putBatch({ id: 'b1', state: 'sent', sobject: 'Account', sourceIds: ['s1'] } as LedgerBatch);
      }
      db.close();
      return runId;
    }

    beforeEach(() => {
      vi.mocked(withRunLock).mockImplementation(async (_runId, work) => ({ acquired: true, result: await work() }));
    });
    afterEach(async () => {
      for (const { id } of await listRuns()) {
        await deleteRun(id);
      }
    });

    it('blocks a start until it is finished, settled, undone or deleted', async () => {
      const id = await addRun({ phase: 'loading', status: 'paused' });
      expect(await findBlockingMigration(NEW_RUN)).toMatchObject({ id, name: 'Recipe', reason: 'stopped' });
      const db = openRun(id);
      await db.patchRun({ phase: 'loaded', status: 'done' });
      expect(await findBlockingMigration(NEW_RUN)).toBeNull();
      await db.putRecords([{ sourceId: 's1', sobject: 'Account', name: 'Acme', state: 'unknown' } as LedgerRecord]);
      expect(await findBlockingMigration(NEW_RUN)).toMatchObject({ id, reason: 'unknown' });
      await db.patchRun({ phase: 'undone' });
      expect(await findBlockingMigration(NEW_RUN)).toBeNull();
      await db.patchRun({ phase: 'loading' });
      db.close();
      await deleteRun(id);
      expect(await findBlockingMigration(NEW_RUN)).toBeNull();
    });

    it('is seen from what it stored, although a crash left the list out of date', async () => {
      const id = await addRun({ phase: 'loading', status: 'running' }, { hasSentBatch: true });
      expect((await getRunSummary(id))?.phase).toBe('new');
      expect(await findBlockingMigration(NEW_RUN)).toMatchObject({ id, reason: 'unknown' });
    });

    it('lets one of two stopped migrations go on, unless the other is running or has an unknown outcome', async () => {
      const id = await addRun({ phase: 'loading', status: 'paused' });
      expect(await findBlockingMigration(CONTINUED_RUN)).toBeNull();
      vi.mocked(listWritingRunIds).mockResolvedValueOnce(new Set([id]));
      expect(await findBlockingMigration(CONTINUED_RUN)).toMatchObject({ id, reason: 'running' });
    });

    it('is running from the moment it may write, also before it has stored that', async () => {
      const id = await addRun({ phase: 'resolved' });
      vi.mocked(listWritingRunIds).mockResolvedValueOnce(new Set([id]));
      expect(await findBlockingMigration(NEW_RUN)).toMatchObject({ id, reason: 'running' });
    });

    it('only matters when both migrate one of the same objects', async () => {
      const getRecipe = (sobject: string, change: object = {}) =>
        normalizeRecipe({ ...RECIPE, roots: [{ id: 'root', sobject, via: { kind: 'root' }, children: [] }], ...change });
      const products = { ...NEW_RUN, recipe: getRecipe('Product2') };
      const id = await addRun({ phase: 'loading', status: 'paused' });
      expect(await findBlockingMigration(products)).toBeNull();
      expect(
        await findBlockingMigration({ ...products, recipe: getRecipe('Product2', { references: { Account: { mode: 'bringAlong' } } }) }),
      ).toMatchObject({ id });
      // Read before the settings were changed
      expect(await findBlockingMigration({ ...products, stats: { Account: {} } as unknown as LedgerRun['stats'] })).toMatchObject({ id });
      expect(await findBlockingMigration({ ...products, recipe: undefined as unknown as LedgerRun['recipe'] })).toMatchObject({ id });
    });

    it('can be settled when both have an unknown outcome, which frees the other', async () => {
      const [first, second] = [
        await addRun({ phase: 'loaded' }, { state: 'unknown' }),
        await addRun({ phase: 'loaded' }, { state: 'unknown' }),
      ];
      const [firstDb, secondDb] = [openRun(first), openRun(second)];
      const find = async (db: typeof firstDb) => findBlockingMigration(await db.getRun());
      expect([(await find(firstDb))?.id, (await find(secondDb))?.id]).toEqual([await secondDb.getRun().then(({ id }) => id), first]);
      await firstDb.updateRecords([{ sourceId: 's1', patch: { state: 'skipped' } }]);
      expect(await find(secondDb)).toBeNull();
      firstDb.close();
      secondDb.close();
    });

    it('is waited for while it writes the same objects to the same org, wherever its records come from', async () => {
      const otherSource = { ...NEW_RUN, sourceOrgId: '00D000000000007' };
      const id = await addRun({ sourceOrgId: 'pkg-abc', targetOrgId: '00D000000000006EAA', phase: 'loading', status: 'running' });
      vi.mocked(listWritingRunIds).mockResolvedValue(new Set([id]));
      expect(await findBlockingMigration(otherSource)).toMatchObject({ id, reason: 'running' });
      expect(await findBlockingMigration({ ...otherSource, sourceOrgId: null })).toMatchObject({ id, reason: 'running' });
      expect(await findBlockingMigration({ ...otherSource, targetOrgId: '00D000000000008' })).toBeNull();
      expect(
        await findBlockingMigration({
          ...otherSource,
          recipe: normalizeRecipe({ ...RECIPE, roots: [{ id: 'root', sobject: 'Product2', via: { kind: 'root' }, children: [] }] }),
        }),
      ).toBeNull();
      vi.mocked(listWritingRunIds).mockResolvedValue(new Set());
      expect(await findBlockingMigration(otherSource)).toBeNull();
    });

    it('does not hold up an undo unless it is running', async () => {
      const id = await addRun({ phase: 'loading', status: 'paused' }, { state: 'unknown', hasSentBatch: true });
      expect(await findBlockingMigration(NEW_RUN, { onlyRunning: true })).toBeNull();
      vi.mocked(listWritingRunIds).mockResolvedValueOnce(new Set([id]));
      expect(await findBlockingMigration(NEW_RUN, { onlyRunning: true })).toMatchObject({ id, reason: 'running' });
    });

    it('does not matter once it stopped for another source org, before it writes, or for the migration itself', async () => {
      const id = await addRun({ phase: 'loading' });
      expect(await findBlockingMigration({ ...NEW_RUN, sourceOrgId: '00D000000000007' })).toBeNull();
      expect(await findBlockingMigration({ ...NEW_RUN, id })).toBeNull();
      await deleteRun(id);
      await addRun({ phase: 'resolved' });
      expect(await findBlockingMigration(NEW_RUN)).toBeNull();
    });
  });
});
