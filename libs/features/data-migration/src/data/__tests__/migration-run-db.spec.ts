import type { LedgerBatch, LedgerRecord, LedgerReference, MigrationRecipe } from '@jetstream/data-migration-engine';
import { createEmptyRun } from '@jetstream/data-migration-engine';
import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import { countInFlight, MigrationRunDb } from '../migration-run-db';

const RECIPE = { schemaVersion: 1, id: 'recipe', name: 'Recipe', roots: [], objects: {}, references: {} } as unknown as MigrationRecipe;

function record(sourceId: string, overrides: Partial<LedgerRecord> = {}): LedgerRecord {
  return {
    sourceId,
    sobject: 'Account',
    chunk: 0,
    row: 0,
    name: sourceId,
    state: 'pending',
    action: 'none',
    targetId: null,
    attempts: 0,
    ...overrides,
  };
}

function reference(sourceId: string, overrides: Partial<LedgerReference> = {}): LedgerReference {
  return { sourceId, sobject: 'User', identity: {}, targetId: null, method: 'none', state: 'unresolved', usedBy: {}, ...overrides };
}

let databaseCounter = 0;
async function openDb() {
  const db = new MigrationRunDb(`test-run-${databaseCounter++}`);
  await db.initRun(createEmptyRun('run', RECIPE));
  return db;
}

describe('MigrationRunDb', () => {
  it('deletes one chunk of stored records and leaves the others', async () => {
    // The one of jsdom cannot be streamed
    vi.stubGlobal('Blob', NodeBlob);
    const db = await openDb();
    await db.writeChunk('source', 'Account', 0, [{ Id: 'a1', Name: 'One' }]);
    await db.writeChunk('source', 'Account', 1, [{ Id: 'a2', Name: 'Two' }]);
    await db.deleteChunk('source', 'Account', 0);
    await db.deleteChunk('source', 'Account', 7);
    expect(await db.listChunks('source', 'Account')).toEqual([1]);
    expect(await db.readChunk('source', 'Account', 1)).toEqual([{ Id: 'a2', Name: 'Two' }]);
    vi.unstubAllGlobals();
  });

  it('keeps the run header and merges patches into it', async () => {
    const db = await openDb();
    expect((await db.getRun()).phase).toBe('new');
    const patched = await db.patchRun({ phase: 'extracting', name: 'Renamed' });
    expect(patched).toMatchObject({ phase: 'extracting', name: 'Renamed', id: 'run' });
    expect((await db.getRun()).phase).toBe('extracting');
  });

  it('counts and lists by state without going through the records one by one', async () => {
    const db = await openDb();
    await db.putRecords([
      record('a1'),
      record('a2', { state: 'created' }),
      record('a3', { state: 'failed' }),
      record('c1', { sobject: 'Contact', state: 'created' }),
    ]);
    const cursors = [
      vi.spyOn(IDBIndex.prototype, 'openCursor'),
      vi.spyOn(IDBIndex.prototype, 'openKeyCursor'),
      vi.spyOn(IDBObjectStore.prototype, 'openCursor'),
    ];
    const listKeys = vi.spyOn(IDBIndex.prototype, 'getAllKeys');
    expect(await db.countRecords({ sobject: 'Account', states: ['pending', 'failed', 'pending'] })).toBe(2);
    expect(await db.countRecords({ states: ['created', 'failed'] })).toBe(3);
    expect(await db.countRecords({ sobject: 'Account' })).toBe(3);
    expect(await db.countRecords({})).toBe(4);
    expect(await db.countRecords({ states: [] })).toBe(0);
    expect(listKeys).not.toHaveBeenCalled();
    // Ordered by state whatever order was asked for, so the pages of a grid stay the same
    const page = await db.getRecordPage({ sobject: 'Account', states: ['pending', 'failed', 'created'] }, 0, 10);
    expect(page.map(({ sourceId }) => sourceId)).toEqual(['a2', 'a3', 'a1']);
    cursors.forEach((cursor) => expect(cursor).not.toHaveBeenCalled());
    vi.restoreAllMocks();
  });

  it('counts the records that were sent and have no result yet', async () => {
    const db = await openDb();
    await db.putRecords([record('a1'), record('a2'), record('a3', { state: 'created' }), record('a4')]);
    const batch = { sobject: 'Account', api: 'bulk', op: 'insert', purpose: 'load', state: 'sent', sentAt: 1 } as const;
    expect(await countInFlight(db)).toBe(0);
    await db.putBatch({ ...batch, id: 'b1', sourceIds: ['a1', 'a2'] });
    // Cut off while its results were stored
    await db.putBatch({ ...batch, id: 'b2', sourceIds: ['a2', 'a3'] });
    await db.putBatch({ ...batch, id: 'b3', sourceIds: ['a4'], state: 'settled' });
    await db.putBatch({ ...batch, id: 'b4', sourceIds: ['a4'], op: 'update', purpose: 'patch' });
    expect(await countInFlight(db)).toBe(2);
  });

  it('finds records by object, state, chunk and pending patch', async () => {
    const db = await openDb();
    await db.putRecords([
      record('a1'),
      record('a2', { state: 'created', targetId: 't2', pendingPatch: ['ParentId'], chunk: 1 }),
      record('a3', { state: 'failed', batchId: 'b1' }),
      record('c1', { sobject: 'Contact', state: 'created', targetId: 't3' }),
    ]);

    expect(await db.countRecords({ sobject: 'Account' })).toBe(3);
    expect(await db.countRecords({ sobject: 'Account', states: ['pending', 'failed'] })).toBe(2);
    expect(await db.countRecords({ states: ['created'] })).toBe(2);
    expect(await db.countRecords({ sobject: 'Account', chunk: 1 })).toBe(1);
    expect(await db.countRecords({ sobject: 'Account', hasPendingPatch: true })).toBe(1);
    expect(await db.summarize()).toEqual({ Account: { pending: 1, created: 1, failed: 1 }, Contact: { created: 1 } });

    const [found, missing] = await db.getRecords(['a2', 'nope']);
    expect(found).toMatchObject({ sourceId: 'a2', pendingPatch: ['ParentId'] });
    expect(found).not.toHaveProperty('hasPatch');
    expect(missing).toBeUndefined();

    // Clearing the pending patch takes the record out of the patch pass
    await db.updateRecords([{ sourceId: 'a2', patch: { pendingPatch: [] } }]);
    expect(await db.countRecords({ sobject: 'Account', hasPendingPatch: true })).toBe(0);
  });

  it('visits every record once even when the callback moves records out of the filter', async () => {
    const db = await openDb();
    await db.putRecords(Array.from({ length: 25 }, (_, i) => record(`a${String(i).padStart(2, '0')}`)));
    const visited: string[] = [];
    await db.iterateRecords(
      { sobject: 'Account', states: ['pending'] },
      async (rows) => {
        visited.push(...rows.map(({ sourceId }) => sourceId));
        await db.updateRecords(rows.map(({ sourceId }) => ({ sourceId, patch: { state: 'created' as const } })));
      },
      10,
    );
    expect(visited).toHaveLength(25);
    expect(new Set(visited).size).toBe(25);
    expect(await db.countRecords({ states: ['pending'] })).toBe(0);
    expect((await db.getRecordPage({ states: ['created'] }, 20, 10)).map(({ sourceId }) => sourceId)).toEqual([
      'a20',
      'a21',
      'a22',
      'a23',
      'a24',
    ]);
  });

  it('pages over the rows that match, not over the keys an index finds', async () => {
    const db = await openDb();
    // Every other record of the chunk failed
    await db.putRecords(
      Array.from({ length: 20 }, (_, i) => record(`a${String(i).padStart(2, '0')}`, { chunk: 3, state: i % 2 ? 'failed' : 'created' })),
    );
    const filter = { sobject: 'Account', chunk: 3, states: ['failed' as const] };
    expect((await db.getRecordPage(filter, 0, 4)).map(({ sourceId }) => sourceId)).toEqual(['a01', 'a03', 'a05', 'a07']);
    expect((await db.getRecordPage(filter, 8, 4)).map(({ sourceId }) => sourceId)).toEqual(['a17', 'a19']);
  });

  it('stores references and counts them by object and state', async () => {
    const db = await openDb();
    await db.putReferences([reference('u1'), reference('u2', { state: 'resolved', targetId: 't' }), reference('g1', { sobject: 'Group' })]);
    expect(await db.listReferenceObjects()).toEqual({ User: { unresolved: 1, resolved: 1 }, Group: { unresolved: 1 } });
    const users: string[] = [];
    await db.iterateReferences({ sobject: 'User', states: ['unresolved'] }, async (rows) => {
      users.push(...rows.map(({ sourceId }) => sourceId));
    });
    expect(users).toEqual(['u1']);
    await db.deleteReferences(['u1']);
    expect((await db.getReferences(['u1', 'u2'])).map((row) => row?.sourceId)).toEqual([undefined, 'u2']);
  });

  it('stores a batch and the results of its records together, or neither', async () => {
    const db = await openDb();
    await db.putRecords([record('a1', { batchId: 'b1' }), record('a2', { batchId: 'b1' })]);
    const batch: LedgerBatch = {
      id: 'b1',
      sobject: 'Account',
      api: 'collections',
      op: 'insert',
      purpose: 'load',
      sourceIds: ['a1', 'a2'],
      state: 'sent',
      sentAt: 1,
    };
    await db.putBatch(batch);
    const results = [
      { sourceId: 'a1', patch: { state: 'created' as const, targetId: 't1' } },
      { sourceId: 'a2', patch: { state: 'created' as const, targetId: 't2' } },
    ];

    // A batch that cannot be stored takes the record changes down with it
    const unstorable = { ...batch, state: 'settled', broken: () => undefined } as unknown as LedgerBatch;
    await expect(db.commitBatch(unstorable, results)).rejects.toThrow();
    expect(await db.countRecords({ states: ['created'] })).toBe(0);
    expect(await db.listBatches('sent')).toHaveLength(1);

    await db.commitBatch({ ...batch, state: 'settled' }, results);
    expect(await db.countRecords({ states: ['created'] })).toBe(2);
    expect(await db.listBatches('sent')).toHaveLength(0);
  });

  it('saves a settings change on top of what another tab stored, and lets a tab see that its copy is old', async () => {
    const firstTab = await openDb();
    const secondTab = new MigrationRunDb(firstTab.name);
    // Both tabs open the run before either changes anything
    const openedAt = (await firstTab.getRun()).recipeRevision ?? 0;
    expect((await secondTab.getRun()).recipeRevision ?? 0).toBe(openedAt);

    await secondTab.updateRecipe((recipe) => ({ ...recipe, objects: { Account: { writeMode: 'upsert' } } }));
    // The first tab can tell before it starts a stage that its plan was built from older settings
    expect((await firstTab.getRun()).recipeRevision).toBe(openedAt + 1);

    // A change from the first tab does not undo the one the second tab made
    const saved = await firstTab.updateRecipe((recipe) => ({ ...recipe, name: 'Renamed' }));
    expect(saved).toMatchObject({ name: 'Renamed', recipeRevision: openedAt + 2 });
    expect(saved.recipe).toMatchObject({ name: 'Renamed', objects: { Account: { writeMode: 'upsert' } } });
  });

  it('asks for a review when settings change once writing has started, and not before', async () => {
    const db = await openDb();
    expect((await db.updateRecipe((recipe) => ({ ...recipe, name: 'Before writing' }))).needsReview).toBeUndefined();
    for (const phase of ['loading', 'loaded'] as const) {
      await db.patchRun({ phase, needsReview: undefined });
      expect((await db.updateRecipe((recipe) => recipe)).needsReview).toBeUndefined();
      expect((await db.updateRecipe((recipe) => ({ ...recipe, name: `Changed while ${phase}` }))).needsReview).toBe(true);
    }
  });

  it('lists the batches that were sent and never settled', async () => {
    const db = await openDb();
    const batch: LedgerBatch = {
      id: 'b1',
      sobject: 'Account',
      api: 'collections',
      op: 'insert',
      purpose: 'load',
      sourceIds: ['a1'],
      state: 'sent',
      sentAt: 1,
    };
    await db.putBatch(batch);
    expect(await db.listBatches('sent')).toHaveLength(1);
    await db.putBatch({ ...batch, state: 'settled' });
    expect(await db.listBatches('sent')).toHaveLength(0);
    expect(await db.listBatches('settled')).toHaveLength(1);
  });
});
