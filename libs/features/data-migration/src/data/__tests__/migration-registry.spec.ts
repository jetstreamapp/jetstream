import type { LedgerBatch, LedgerRecord, LedgerRun, RecordState, ServerMs } from '@jetstream/data-migration-engine';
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
  saveRunSummary,
  type MigrationRunSummary,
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
      skippedOutcomes: 0,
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
        // The first version did not say whether a migration wrote the record
        { sourceId: '001000000000001AAA', targetId: 'current', isWritten: undefined },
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

  describe('what each migration did', () => {
    const [sourceOrg, targetOrg] = ['00D000000000001EAA', '00D000000000002EAA'];
    const [source, otherSource] = ['001000000000001AAA', '001000000000002AAA'];
    const [target, otherTarget] = ['001000000000008AAA', '001000000000009AAA'];
    const write = { sourceId: source, targetId: target, sobject: 'Account', isWritten: true };

    /** A migration in the list, as the history sees it */
    async function addRun(name: string) {
      const { runId, db } = await createRun({ ...RECIPE, name }, ORGS);
      db.close();
      return { id: runId, name };
    }

    afterEach(async () => {
      scopeName = 'registry-test';
      await clearIdMap(sourceOrg, targetOrg);
    });

    it('is kept for the target record, whichever org the records came from', async () => {
      const [first, second] = [await addRun('First'), await addRun('Second')];
      await idMapStore.put(sourceOrg, targetOrg, [{ ...write, kind: 'inserted' }], first);
      await idMapStore.put('00D000000000003', targetOrg.slice(0, 15), [{ ...write, targetId: target.slice(0, 15) }], second);
      const writes = await idMapStore.getWrites(targetOrg, [target]);
      expect(writes.sort((writeA, writeB) => writeA.order - writeB.order)).toMatchObject([
        { runId: first.id, runName: 'First', kind: 'inserted' },
        { runId: second.id, runName: 'Second', kind: 'updated' },
      ]);
      expect(await idMapStore.getHistory(sourceOrg, targetOrg, [source])).toHaveLength(1);
      await clearIdMap('00D000000000003', targetOrg);
      expect(await idMapStore.getWrites(targetOrg, [target])).toHaveLength(1);
      await clearIdMap(sourceOrg, targetOrg);
      expect(await idMapStore.getWrites(targetOrg, [target])).toEqual([]);
    });

    it('still names the source record a target record was written for after that became another one', async () => {
      const [first, second] = [await addRun('First'), await addRun('Second')];
      await idMapStore.put(sourceOrg, targetOrg, [write], first);
      await idMapStore.put(sourceOrg, targetOrg, [{ ...write, targetId: otherTarget, isWritten: false, isLinked: true }], second);
      expect(await idMapStore.getEntries(sourceOrg, targetOrg, [source])).toEqual([
        { targetId: otherTarget, isWritten: false, isLinked: true },
      ]);
      expect(await idMapStore.getSources(sourceOrg, targetOrg, [target])).toEqual([
        { sourceId: source, targetId: target, isWritten: true },
      ]);
      await idMapStore.remove(sourceOrg, targetOrg, [{ sourceId: source, targetId: target }], first.id);
      expect(await idMapStore.getSources(sourceOrg, targetOrg, [target])).toEqual([]);
      expect(await idMapStore.get(sourceOrg, targetOrg, [source])).toEqual([otherTarget]);
    });

    it('names no migration whose data was deleted, but still says that the record was written', async () => {
      const run = await addRun('Deleted');
      await idMapStore.put(sourceOrg, targetOrg, [write], run);
      vi.mocked(withRunLock).mockImplementationOnce(async (_runId, work) => ({ acquired: true, result: await work() }));
      await deleteRun(run.id);
      expect(await idMapStore.getWrites(targetOrg, [target])).toMatchObject([{ runId: '', kind: 'updated' }]);
      expect(await idMapStore.getSources(sourceOrg, targetOrg, [target])).toMatchObject([{ sourceId: source, isWritten: true }]);
    });

    it.each([1, 2, 3])('is added to what version %s remembered', async (version) => {
      const { default: Dexie } = await import('dexie');
      const previous = new Dexie(`version-${version}-test-mig-index`);
      previous.version(1).stores({ runs: 'id, updatedAt', recipes: 'id, updatedAt', idmap: 'key, pair' });
      if (version > 1) {
        previous.version(2).upgrade(() => undefined);
      }
      if (version > 2) {
        previous.version(3).stores({ idmap: 'key, pair, [pair+targetId]' });
      }
      const pair = `${sourceOrg}|${targetOrg}`;
      await previous.table('idmap').bulkPut([
        { key: `${pair}|${source}`, pair, targetId: target.slice(0, 15), sobject: 'Account', ...(version > 1 ? { isWritten: true } : {}) },
        { key: `${pair}|${otherSource}`, pair, targetId: otherTarget, sobject: 'Account', ...(version > 1 ? { isWritten: false } : {}) },
      ]);
      previous.close();
      scopeName = `version-${version}-test`;

      const isWritten = version > 1 ? true : undefined;
      expect(await idMapStore.getSources(sourceOrg, targetOrg, [target])).toMatchObject([{ sourceId: source, isWritten }]);
      const run = await addRun('New');
      // Matched again and nothing to write, which leaves everything as it is
      await idMapStore.put(sourceOrg, targetOrg, [{ ...write, isWritten: false }], run);
      expect(await idMapStore.getHistory(sourceOrg, targetOrg, [source])).toEqual([]);

      await idMapStore.put(sourceOrg, targetOrg, [{ ...write, targetId: otherTarget }], run);
      expect(await idMapStore.getSources(sourceOrg, targetOrg, [target])).toMatchObject([{ sourceId: source, isWritten }]);
      const history = await idMapStore.getHistory(sourceOrg, targetOrg, [source]);
      expect(history.sort((writeA, writeB) => writeA.order - writeB.order)).toMatchObject([
        { runId: '', kind: version > 1 ? 'updated' : 'unknown' },
        { runId: run.id, kind: 'updated' },
      ]);
      await idMapStore.remove(sourceOrg, targetOrg, [{ sourceId: source, targetId: otherTarget, previousTargetId: target }], run.id);
      expect(await idMapStore.getEntries(sourceOrg, targetOrg, [source])).toMatchObject([{ targetId: target, isWritten }]);
    });

    it('finds what others wrote to the org since then', async () => {
      const since = 1_767_000_000_000 as ServerMs;
      const hour = 3_600_000;
      const at = (offset: number) => (since + offset) as ServerMs;
      const [own, earlier, later] = [await addRun('Own'), await addRun('Earlier'), await addRun('Later')];
      const getTarget = (i: number) => `00100000000010${i}AAA`;
      const put = (i: number, run: { id: string; name: string }, serverMs: ServerMs, orgId = targetOrg) =>
        idMapStore.put(sourceOrg, orgId, [{ ...write, sourceId: `s${i}`, targetId: getTarget(i) }], { ...run, serverMs });
      await put(1, own, at(hour));
      await put(2, earlier, at(-hour));
      await put(3, later, at(hour));
      await put(4, later, at(hour), '00D000000000009EAA');
      await idMapStore.put(
        sourceOrg,
        targetOrg,
        [{ ...write, sourceId: 's5', targetId: getTarget(5), isWritten: false, kind: 'matched' }],
        {
          ...later,
          serverMs: at(hour),
        },
      );
      expect(await idMapStore.getWritesOfOthers(targetOrg, own.id, since)).toMatchObject([
        { sourceId: 's3', runId: later.id, runName: 'Later' },
      ]);
      expect(await idMapStore.getWritesOfOthers(targetOrg, own.id, undefined)).toHaveLength(2);
      await clearIdMap(sourceOrg, '00D000000000009EAA');
    });

    it('is stored and found without reading all of it when there is a lot', async () => {
      const run = await addRun('Big');
      const getId = (i: number) => `001${String(i).padStart(12, '0')}`;
      const rows = Array.from({ length: 20_000 }, (_, i) => ({ ...write, sourceId: `s${i}`, targetId: getId(i) }));
      await idMapStore.put(sourceOrg, targetOrg, rows, run);
      const read = vi.spyOn(IDBObjectStore.prototype, 'getAll');
      const some = rows.filter((_, i) => i % 100 === 0);
      expect(
        await idMapStore.getWrites(
          targetOrg,
          some.map(({ targetId }) => targetId),
        ),
      ).toHaveLength(200);
      await idMapStore.remove(sourceOrg, targetOrg, some, run.id);
      expect(read).not.toHaveBeenCalled();
      read.mockRestore();
      expect(await countIdMap(sourceOrg, targetOrg)).toBe(19_800);
    }, 60_000);
  });

  describe('data that another tab deleted', () => {
    const listNames = async () => (await indexedDB.databases()).map(({ name }) => name);
    const row = {
      ...({ sourceId: 's1', sobject: 'Account', chunk: 0, row: 0, name: '', state: 'created', action: 'insert' } as const),
      targetId: '001000000000001AAA',
      attempts: 0,
    };

    afterEach(() => {
      scopeName = 'registry-test';
    });

    it('is not stored again by a migration that is open', async () => {
      const { default: Dexie } = await import('dexie');
      scopeName = 'deleted-test';
      const { runId, db } = await createRun(RECIPE, ORGS);
      const reopened = openRun(runId);
      expect(await reopened.findRun()).toBeDefined();
      await idMapStore.put('A', 'B', [{ sourceId: '1', targetId: row.targetId, sobject: 'Account' }], { id: runId, name: 'Recipe' });

      const names = (await listNames()).filter((name) => name?.startsWith('deleted-test-mig-')) as string[];
      expect(names).toHaveLength(2);
      await Promise.all(names.map((name) => Dexie.delete(name)));
      for (const open of [db, reopened]) {
        await expect(open.putRecords([row])).rejects.toThrow();
        await expect(open.patchRun({ status: 'failed' })).rejects.toThrow('no longer exists on this device');
        expect(await open.findRun()).toBeUndefined();
      }
      await expect(saveRunSummary({ id: runId } as MigrationRunSummary)).rejects.toThrow('was deleted');
      await expect(
        idMapStore.put('A', 'B', [{ sourceId: '1', targetId: row.targetId, sobject: 'Account' }], { id: runId, name: 'Recipe' }),
      ).rejects.toThrow('was deleted');
      await expect(createRun(RECIPE, ORGS)).rejects.toThrow('was deleted');
      expect((await listNames()).filter((name) => name?.startsWith('deleted-test-mig-'))).toEqual([]);
    });

    it('leaves no empty database behind when a migration is looked for that is gone', async () => {
      expect(await getStoredRunStatus('missing')).toBeNull();
      await expect(openRun('missing').getRun()).rejects.toThrow('no longer exists on this device');
      expect((await listNames()).some((name) => name?.includes('missing'))).toBe(false);
    });
  });

  it('keeps that a record was skipped, and that one was left as it is', async () => {
    const run = { id: 'run', name: 'Run' };
    const row = { sourceId: 's1', sobject: 'Account' };
    await idMapStore.put('A', 'S', [{ ...row, targetId: 't1', isWritten: true, isChosen: true }], run);
    await idMapStore.put('A', 'S', [{ ...row, targetId: '', kind: 'skipped', question: 't1 {}' }], run);
    expect(await idMapStore.getEntries('A', 'S', ['s1'])).toEqual([{ targetId: 't1', isWritten: true }]);
    expect(await idMapStore.getHistory('A', 'S', ['s1'])).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'skipped', question: 't1 {}' })]),
    );
    expect(await idMapStore.getWrites('S', [''])).toEqual([]);
    await idMapStore.remove('A', 'S', [{ sourceId: 's1', targetId: 't1', isLeft: true }], 'run');
    expect(await idMapStore.getWrites('S', ['t1'])).toMatchObject([{ isLeft: true }]);
    await idMapStore.put('A', 'S', [{ ...row, targetId: '', kind: 'skipped' }], run);
    expect(await idMapStore.getHistory('A', 'S', ['s1'])).toHaveLength(1);
    await clearIdMap('A', 'S');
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

    it('blocks while a lost insert waits for a decision, and not once it was decided', async () => {
      const id = await addRun({ phase: 'loaded' }, { state: 'needsDecision' });
      expect(await findBlockingMigration(NEW_RUN)).toBeNull();
      const db = openRun(id);
      await db.updateRecords([{ sourceId: 's1', patch: { lostInserts: 1 } }]);
      expect(await findBlockingMigration(NEW_RUN)).toMatchObject({ id, reason: 'unknown' });
      await db.updateRecords([{ sourceId: 's1', patch: { state: 'failed', decision: { kind: 'create' } } }]);
      expect(await findBlockingMigration(NEW_RUN)).toBeNull();
      db.close();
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
