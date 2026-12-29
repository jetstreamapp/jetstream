import type { MigrationRecipe, ObjectSettings, RecordState } from '../types';
import { approveAndLoad, buildRecipe, buildWorld, byName, createController, ledgerRows } from './world';

const upsert: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys: [{ kind: 'previousRun' }, { kind: 'fields', fields: ['Name'] }] };

function accountsOnly(Account: Partial<ObjectSettings> = {}): MigrationRecipe {
  return buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account },
  });
}

describe('an update that may have been applied', () => {
  it.each(['needsDecision', 'blocked', 'skipped', 'linked', 'failed', 'pending'] as RecordState[])(
    'can be undone when its record is %s by now',
    async (state) => {
      const world = buildWorld(1);
      Object.assign(world.source.rows('Account')[0], { ParentId: null, OwnerId: null });
      world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
      const controller = await createController(world, accountsOnly(upsert));
      await controller.extract();
      await approveAndLoad(controller);
      const [{ sourceId }] = ledgerRows(world, 'Account');
      await world.ledger.updateRecords([{ sourceId, patch: { state } }]);
      expect(await controller.mayHaveWritten()).toBe(true);
      expect(await controller.previewUndo()).toMatchObject({ restores: 1 });
      await controller.undo();
      expect(byName(world.target, 'Account', 'Name', 'Acme 0').Industry).toBe('Old');
    },
  );

  it('stays as it is when the user said so while undoing', async () => {
    const world = buildWorld(1);
    Object.assign(world.source.rows('Account')[0], { ParentId: null, OwnerId: null });
    world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const controller = await createController(world, accountsOnly(upsert));
    await controller.extract();
    await approveAndLoad(controller);
    const [{ sourceId }] = ledgerRows(world, 'Account');
    await world.ledger.updateRecords([{ sourceId, patch: { state: 'unknown' } }]);
    await controller.undo();
    await controller.decide([sourceId], { kind: 'skip' });
    await controller.undo();
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').Industry).toBe('Energy');
  });
});

it('can finish an undo in which a parent waits for a record that is left as it is', async () => {
  const world = buildWorld(1);
  const controller = await createController(world);
  await controller.extract();
  await controller.load();
  const collections = world.target.collections.bind(world.target);
  const spy = vi.spyOn(world.target, 'collections').mockImplementation(async (op, sobject, records, ...rest) => {
    if (op === 'delete' && sobject === 'Contact') {
      return records.map(() => ({ id: null, success: false, errors: [{ code: 'DELETE_FAILED', message: 'No' }] }));
    }
    if (op === 'delete' && sobject === 'Account') {
      throw new Error('should not be reached');
    }
    return collections(op, sobject, records, ...rest);
  });
  await controller.undo();
  await controller.decide(
    ledgerRows(world, 'Contact').map(({ sourceId }) => sourceId),
    { kind: 'skip' },
  );
  const [account] = ledgerRows(world, 'Account');
  // As it is when the undo stopped before it came to the parent
  await world.ledger.updateRecords([{ sourceId: account.sourceId, patch: { state: 'created', error: undefined } }]);
  const plan = await controller.previewUndo();
  expect(plan).toMatchObject({ deletes: 1, heldBack: 1, heldBackWithOverwrite: 1 });
  await controller.undo({ confirmed: plan });
  expect(ledgerRows(world, 'Account')).toMatchObject([{ state: 'undoFailed' }]);
  await controller.decide([account.sourceId], { kind: 'skip' });
  expect(world.ledger.run.phase).toBe('undone');
  spy.mockRestore();
});

describe('records that may exist with the same Id', () => {
  it.each([
    ['history first', [{ kind: 'previousRun' }, { kind: 'sameId' }]],
    ['the Id first', [{ kind: 'sameId' }, { kind: 'previousRun' }]],
    ['only the Id', [{ kind: 'sameId' }]],
  ] as [string, ObjectSettings['matchKeys']][])(
    'can all be inserted at once, but not the ones that were migrated before (%s)',
    async (_, matchKeys) => {
      const world = buildWorld(4);
      world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
      world.target.canViewAllData = false;
      const settings: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys };
      const remembered = world.ids.accounts[0];
      await world.idMap.put('00Dsrc000000001', '00Dtgt000000001', [
        { sourceId: remembered, targetId: '001tgt000000999AAA', sobject: 'Account', isWritten: true },
      ]);
      const controller = await createController(world, accountsOnly(settings));
      await controller.extract();
      await controller.preview();
      await controller.load();
      expect(ledgerRows(world, 'Account').map(({ state }) => state)).toEqual(Array(4).fill('needsDecision'));
      expect(await controller.countHiddenSameId()).toEqual({ Account: 3 });
      expect(await controller.insertAllHiddenSameId('Account')).toBe(3);
      await approveAndLoad(controller);
      expect(world.target.rows('Account')).toHaveLength(3);
      expect(world.ledger.records.get(remembered)?.state).toBe('needsDecision');
    },
  );
});
