import type { MigrationRecipe, ObjectSettings, SfRecord } from '../types';
import { getUndoCounts } from '../undo';
import { FakeNetworkError } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, byName, createController, ledgerRows } from './world';

const NAME_FIELDS: Record<string, string> = { Account: 'Name', Contact: 'LastName', Case: 'Subject' };

/** Matches the records of one object by name, and inserts all others */
const matching = (sobject: string): MigrationRecipe =>
  buildRecipe({
    objects: {
      [sobject]: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: [NAME_FIELDS[sobject]] }] } as Partial<ObjectSettings>,
    },
  });

/** A migration into an org that has the named record already */
async function migrated(sobject: string, name: string, accountCount = 1, values: Partial<SfRecord> = {}) {
  const world = buildWorld(accountCount);
  const [existingId] = world.target.seed(sobject, [{ [NAME_FIELDS[sobject]]: name, ...values }]);
  const controller = await createController(world, matching(sobject));
  await controller.extract();
  await approveAndLoad(controller);
  return { world, controller, existingId };
}

function hide(world: World, ...ids: string[]) {
  world.target.canViewAllData = false;
  world.target.isHidden = (_, { Id }) => ids.includes(Id);
}
const accountNames = (world: World) =>
  world.target
    .rows('Account')
    .map(({ Name }) => Name)
    .sort();
const outcome = (world: World, sobject: string, name: string) => {
  const row = ledgerRows(world, sobject).find((candidate) => candidate.name === name);
  return row?.error?.code ?? row?.state;
};

describe('an updated record that can no longer be seen when the migration is undone', () => {
  it.each([
    ['Contact', 'Lead 0', 'AccountId', false],
    ['Contact', 'Lead 0', 'AccountId', true],
    ['Case', 'Case 0', 'AccountId', false],
    ['Case', 'Case 0', 'AccountId', true],
  ])('keeps the account it points at (%s %s.%s, overwrite %s)', async (sobject, name, field, overwriteChanges) => {
    const { world, controller, existingId } = await migrated(sobject, name);
    const accountId = byName(world.target, 'Account', 'Name', 'Acme 0').Id;
    hide(world, existingId);
    const plan = await controller.previewUndo();
    expect(plan).toMatchObject({ heldBack: expect.any(Number), hiddenUpdates: 1 });
    expect(plan.heldBackWithOverwrite).toBeGreaterThan(0);
    expect(plan.records.get(accountId.slice(0, 15))).toBe('deleteKept');
    const before = world.target.rows('Account').length + world.target.rows('Contact').length + world.target.rows('Case').length;
    const { deletes } = getUndoCounts(plan, { overwriteChanges });
    await controller.undo({ confirmed: plan, overwriteChanges });
    const after = world.target.rows('Account').length + world.target.rows('Contact').length + world.target.rows('Case').length;
    expect(before - after).toBe(deletes - 1); // and the detail record
    expect(world.target.table(sobject).get(existingId)?.[field]).toBe(accountId);
    expect(outcome(world, sobject, name)).toBe('NOT_VISIBLE');
    expect(outcome(world, 'Account', 'Acme 0')).toBe('STILL_REFERENCED');
    expect(world.ledger.run.phase).toBe('undoing');

    world.target.isHidden = () => false;
    await controller.undo();
    expect(world.ledger.run.phase).toBe('undone');
    expect(accountNames(world)).toEqual([]);
    expect(world.target.table(sobject).get(existingId)?.[field] ?? null).toBeNull();
  });

  it.each([false, true])('keeps the parents of that account too (that account hidden: %s)', async (isAccountHidden) => {
    const { world, controller, existingId } = await migrated('Contact', 'Lead 1', 2);
    const accountId = byName(world.target, 'Account', 'Name', 'Acme 1').Id;
    hide(world, existingId, ...(isAccountHidden ? [accountId] : []));
    const plan = await controller.previewUndo();
    expect(plan.heldBack).toBe(isAccountHidden ? 1 : 2);
    expect(plan.heldBackWithOverwrite).toBe(plan.heldBack);
    await controller.undo({ confirmed: plan, overwriteChanges: true });
    expect(accountNames(world)).toEqual(['Acme 0', 'Acme 1']);
    expect(world.target.table('Contact').get(existingId)?.AccountId).toBe(accountId);
  });

  it('keeps the parent of its own object', async () => {
    const { world, controller, existingId } = await migrated('Account', 'Acme 1', 2);
    hide(world, existingId);
    await controller.undo({ confirmed: await controller.previewUndo() });
    expect(accountNames(world)).toEqual(['Acme 0', 'Acme 1']);
    expect(world.target.table('Account').get(existingId)?.ParentId).toBe(byName(world.target, 'Account', 'Name', 'Acme 0').Id);
  });

  it.each(['response lost', 'no result'])('keeps what a lookup update may have pointed it at (%s)', async (kind) => {
    const world = buildWorld(3);
    const [existingId] = world.target.seed('Account', [{ Name: 'Acme 0' }]);
    const controller = await createController(world, matching('Account'));
    await controller.extract();
    const collections = world.target.collections.bind(world.target);
    let isLost = false;
    world.target.collections = async (op, sobject, records) => {
      const results = await collections(op, sobject, records);
      if (!isLost && op === 'update' && records.some(({ Id, ParentId }) => Id === existingId && ParentId)) {
        isLost = true;
        if (kind === 'response lost') {
          throw new FakeNetworkError('socket hang up');
        }
        return [];
      }
      return results;
    };
    if (kind === 'response lost') {
      // Nobody can look at what became of the request before the record is hidden
      world.target.queryPages = (
        (queryPages) =>
        async (soql: string, ...rest: never[]) => {
          if (isLost && !world.target.isHidden('Account', { Id: existingId } as SfRecord)) {
            throw new FakeNetworkError('offline');
          }
          return (queryPages as (...args: unknown[]) => Promise<never>)(soql, ...rest);
        }
      )(world.target.queryPages.bind(world.target)) as typeof world.target.queryPages;
    }
    await approveAndLoad(controller).catch(() => undefined);
    expect(isLost).toBe(true);
    const parentId = byName(world.target, 'Account', 'Name', 'Acme 2').Id;
    expect(world.target.table('Account').get(existingId)?.ParentId).toBe(parentId);
    hide(world, existingId);
    await controller.undo({ confirmed: await controller.previewUndo() });
    expect(world.target.table('Account').get(existingId)?.ParentId).toBe(parentId);
  });

  it('lets the undo end when both are left as they are', async () => {
    const { world, controller, existingId } = await migrated('Contact', 'Lead 0');
    hide(world, existingId);
    await controller.undo({ confirmed: await controller.previewUndo() });
    const left = (sobject: string) => ledgerRows(world, sobject).filter(({ state }) => state === 'undoFailed');
    await controller.decide(
      left('Contact').map(({ sourceId }) => sourceId),
      { kind: 'skip' },
    );
    await controller.undo({ confirmed: await controller.previewUndo(), overwriteChanges: true });
    expect(world.target.table('Contact').get(existingId)?.AccountId).toBeTruthy();
    await controller.decide(
      left('Account').map(({ sourceId }) => sourceId),
      { kind: 'skip' },
    );
    expect(world.ledger.run.phase).toBe('undone');
  });

  it('holds nothing back when it was deleted, which is certain with access to all records', async () => {
    const { world, controller, existingId } = await migrated('Contact', 'Lead 0');
    world.target.table('Contact').delete(existingId);
    const plan = await controller.previewUndo();
    expect(plan).toMatchObject({ heldBack: 0, heldBackWithOverwrite: 0, hiddenUpdates: 0 });
    await controller.undo({ confirmed: plan });
    expect(accountNames(world)).toEqual([]);
    expect(outcome(world, 'Contact', 'Lead 0')).toBe('TARGET_NOT_FOUND');
  });

  it('holds nothing back once its lookup was put back', async () => {
    const { world, controller, existingId } = await migrated('Contact', 'Lead 0');
    const collections = world.target.collections.bind(world.target);
    world.target.collections = async (op, sobject, records) =>
      op === 'delete'
        ? records.map(() => ({ id: null, success: false, errors: [{ code: 'DELETE_FAILED', message: 'No' }] }))
        : collections(op, sobject, records);
    await controller.undo({ confirmed: await controller.previewUndo() });
    expect(outcome(world, 'Contact', 'Lead 0')).toBe('undone');
    world.target.collections = collections;
    hide(world, existingId);
    const plan = await controller.previewUndo();
    expect(plan).toMatchObject({ heldBack: 0, hiddenUpdates: 0 });
    await controller.undo({ confirmed: plan });
    expect(accountNames(world)).toEqual([]);
    expect(world.ledger.run.phase).toBe('undone');
  });
});
