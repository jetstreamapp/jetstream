import type { LedgerBatch, LedgerRecord, LedgerRun, MigrationController, PreviousRun } from '@jetstream/data-migration-engine';
import { normalizeRecipe } from '@jetstream/data-migration-engine';
import 'fake-indexeddb/auto';
import { createRun, getRunDbName, getRunSummary, openRun } from '../migration-registry';
import { MigrationRunDb } from '../migration-run-db';
import { deleteReplacedRun, deleteUnwrittenRun, findRunToReplace, readRecords, saveNameOnly } from '../replaced-migration';
import { withRunLock } from '../run-lock';

vi.mock('@jetstream/ui/db', () => ({
  getDexieDb: () => ({ name: 'replaced-test' }),
  onLocalStorageScopeCleared: () => undefined,
}));
vi.mock('../run-lock', () => ({
  withRunLock: vi.fn(async (_runId: string, work: () => Promise<unknown>) => ({ acquired: true, result: await work() })),
  listWritingRunIds: vi.fn(async () => new Set()),
}));

const RECIPE = normalizeRecipe({
  schemaVersion: 1,
  id: 'recipe',
  name: 'Recipe',
  roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
});
const ORGS = { sourceOrgUniqueId: 'source', sourceOrgLabel: 'Source', targetOrgUniqueId: 'target', targetOrgLabel: 'Target' };
const CARRIED_OVER = { kept: 0, lostCount: 0, lost: [] };

const opened: MigrationRunDb[] = [];

async function newRun(patch: Partial<LedgerRun> = {}, replaces?: LedgerRun['replaces']) {
  const { runId, db } = await createRun(RECIPE, ORGS, replaces);
  opened.push(db);
  await db.patchRun(patch);
  return { runId, db };
}

/** A controller that only says what it was given */
function buildController(db: MigrationRunDb) {
  const extract = vi.fn(async ({ previous }: { previous?: PreviousRun | null } = {}) => {
    previousNames.push(previous ? (await previous.ledger.getRun()).id : null);
  });
  const previousNames: (string | null)[] = [];
  return { controller: { ledger: db, extract } as unknown as MigrationController, previousNames };
}

afterEach(() => opened.splice(0).forEach((db) => db.close()));

describe('a migration that replaces another one', () => {
  it('reads with the records of the replaced one, once', async () => {
    const old = await newRun({ phase: 'resolved' });
    const { db } = await newRun({}, { runId: old.runId });
    const { controller, previousNames } = buildController(db);
    await readRecords(controller);
    expect(vi.mocked(withRunLock)).toHaveBeenLastCalledWith(old.runId, expect.any(Function));
    await db.patchRun({ carriedOver: CARRIED_OVER });
    await readRecords(controller);
    expect(previousNames).toEqual([old.runId, null]);
  });

  it('reads without it when it was deleted, and leaves no empty database behind', async () => {
    const { db } = await newRun({}, { runId: 'gone' });
    const { controller, previousNames } = buildController(db);
    await readRecords(controller);
    expect(previousNames).toEqual([null]);
    const names = (await indexedDB.databases()).map(({ name }) => name);
    expect(names.some((name) => name?.includes('gone'))).toBe(false);
  });

  it('waits when the replaced one is busy in another tab', async () => {
    const old = await newRun();
    const { db } = await newRun({}, { runId: old.runId });
    const { controller, previousNames } = buildController(db);
    vi.mocked(withRunLock).mockResolvedValueOnce({ acquired: false });
    await expect(readRecords(controller)).rejects.toThrow('running in another tab');
    expect(previousNames).toEqual([]);
  });

  it('is what the next edit takes over from only once it has finished reading', async () => {
    const old = await newRun({ phase: 'resolved' });
    const next = await newRun({ phase: 'extracting' }, { runId: old.runId, readsAgain: true });
    expect(await findRunToReplace(old.runId)).toEqual({ runId: old.runId, readsAgain: false });
    expect(await findRunToReplace(next.runId)).toEqual({ runId: old.runId, readsAgain: true });
    await next.db.patchRun({ carriedOver: CARRIED_OVER });
    expect(await findRunToReplace(next.runId)).toEqual({ runId: next.runId, readsAgain: false });
    const orphan = await newRun({ phase: 'extracting' }, { runId: 'gone' });
    expect(await findRunToReplace(orphan.runId)).toEqual({ runId: orphan.runId, readsAgain: false });
  });

  it('deletes the replaced one only after its choices were taken over', async () => {
    const old = await newRun({ phase: 'resolved' });
    old.db.close();
    const { db } = await newRun({}, { runId: old.runId });
    expect(await deleteReplacedRun(db)).toBeNull();
    expect(await getRunSummary(old.runId)).toBeDefined();
    await db.patchRun({ carriedOver: CARRIED_OVER });
    expect(await deleteReplacedRun(db)).toBeNull();
    expect(await getRunSummary(old.runId)).toBeUndefined();
    expect((await db.getRun()).replaces).toBeUndefined();
  });

  it('keeps the replaced one when it has written records meanwhile', async () => {
    const old = await newRun({ phase: 'loading' });
    const { db } = await newRun({ carriedOver: CARRIED_OVER }, { runId: old.runId });
    expect(await deleteReplacedRun(db)).toEqual(new Error('It has already written records.'));
    expect(await getRunSummary(old.runId)).toBeDefined();
    expect((await db.getRun()).replaces).toBeUndefined();
  });
});

describe('deleting a migration that was replaced', () => {
  const RECORD: LedgerRecord = {
    sourceId: '001000000000001AAA',
    sobject: 'Account',
    chunk: 0,
    row: 0,
    name: 'Acme',
    state: 'created',
    action: 'insert',
    targetId: '001000000000002AAA',
    attempts: 1,
  };
  const BATCH = { id: 'batch', state: 'sent' } as LedgerBatch;

  it('is refused when it has written, whatever its phase says', async () => {
    const created = await newRun({ phase: 'resolved' });
    await created.db.putRecords([RECORD]);
    await expect(deleteUnwrittenRun(created.runId)).rejects.toThrow('already written records');
    const sent = await newRun({ phase: 'resolved' });
    await sent.db.putBatch(BATCH);
    await expect(deleteUnwrittenRun(sent.runId)).rejects.toThrow('already written records');
    expect(await getRunSummary(created.runId)).toBeDefined();
    expect(await getRunSummary(sent.runId)).toBeDefined();
  });

  it('includes the ones it had replaced itself', async () => {
    const first = await newRun({ phase: 'resolved' });
    const second = await newRun({ phase: 'resolving', carriedOver: CARRIED_OVER }, { runId: first.runId });
    const third = await newRun({ phase: 'resolved', carriedOver: CARRIED_OVER }, { runId: second.runId });
    first.db.close();
    second.db.close();
    expect(await deleteReplacedRun(third.db)).toBeNull();
    expect(await getRunSummary(first.runId)).toBeUndefined();
    expect(await getRunSummary(second.runId)).toBeUndefined();
  });

  it('leaves one that has written, also further back', async () => {
    const first = await newRun({ phase: 'resolved' });
    await first.db.putRecords([RECORD]);
    const second = await newRun({ phase: 'resolving', carriedOver: CARRIED_OVER }, { runId: first.runId });
    second.db.close();
    const third = await newRun({ phase: 'resolved', carriedOver: CARRIED_OVER }, { runId: second.runId });
    expect(await deleteReplacedRun(third.db)).toEqual(new Error('It has already written records.'));
    expect(await getRunSummary(first.runId)).toBeDefined();
    expect(await getRunSummary(second.runId)).toBeUndefined();
  });

  it('leaves the one a migration that never finished reading was going to replace', async () => {
    const first = await newRun({ phase: 'resolved' });
    const second = await newRun({ phase: 'extracting' }, { runId: first.runId });
    second.db.close();
    await deleteUnwrittenRun(second.runId);
    expect(await getRunSummary(second.runId)).toBeUndefined();
    expect(await getRunSummary(first.runId)).toBeDefined();
  });

  it('that is listed without its data counts as missing, and is taken off the list', async () => {
    const old = await newRun({ phase: 'resolved' });
    old.db.close();
    await MigrationRunDb.delete(getRunDbName(old.runId));
    expect(await saveNameOnly(old.runId, RECIPE, ORGS)).toBe(false);
    expect(await findRunToReplace(old.runId)).toEqual({ runId: old.runId, readsAgain: false });
    const { db } = await newRun({}, { runId: old.runId });
    const { controller, previousNames } = buildController(db);
    await readRecords(controller);
    expect(previousNames).toEqual([null]);
    await db.patchRun({ carriedOver: CARRIED_OVER });
    expect(await deleteReplacedRun(db)).toBeNull();
    expect(await getRunSummary(old.runId)).toBeUndefined();
  });
});

describe('an edit of the name only', () => {
  const RENAMED = { ...RECIPE, name: 'Renamed' };

  it('is saved in the same migration', async () => {
    const { runId, db } = await newRun({ phase: 'resolved' });
    expect(await saveNameOnly(runId, RENAMED, ORGS)).toBe(true);
    expect(await db.getRun()).toMatchObject({ name: 'Renamed', phase: 'resolved', recipe: { name: 'Renamed' } });
    expect((await getRunSummary(runId))?.name).toBe('Renamed');
  });

  it('is recognized with settings that were filled in, also when nothing is left of them', async () => {
    const { runId, db } = await newRun({ phase: 'resolved' });
    const matchKeys = [{ kind: 'fields' as const, fields: ['Name'] }];
    const objects = { Account: { writeMode: 'upsert' as const, matchKeys } };
    // The object was given another key since, so what was filled in for it no longer counts
    const filledIn = { Account: JSON.stringify(['upsert', []]) };
    await db.patchRun({ recipe: { ...RECIPE, objects, setup: { action: 'refresh', filledIn } } });
    const edited = { ...RENAMED, objects, setup: { action: 'refresh' as const } };
    expect(await saveNameOnly(runId, { ...edited, setup: { ...edited.setup, filledIn: {} } }, ORGS)).toBe(true);
    expect(await saveNameOnly(runId, edited, ORGS)).toBe(true);
  });

  it('is not all there is when the selection, the settings or an org changed, or records were written', async () => {
    const { runId } = await newRun({ phase: 'resolved' });
    const roots = [{ ...RECIPE.roots[0], via: { kind: 'root' as const, limit: 5 } }];
    expect(await saveNameOnly(runId, { ...RENAMED, roots }, ORGS)).toBe(false);
    expect(await saveNameOnly(runId, { ...RENAMED, objects: { Account: { writeMode: 'upsert' } } }, ORGS)).toBe(false);
    expect(await saveNameOnly(runId, RENAMED, { ...ORGS, targetOrgUniqueId: 'other' })).toBe(false);
    const written = await newRun({ phase: 'loading' });
    expect(await saveNameOnly(written.runId, RENAMED, ORGS)).toBe(false);
    const db = openRun(runId);
    expect((await db.getRun()).name).toBe('Recipe');
    db.close();
  });
});
