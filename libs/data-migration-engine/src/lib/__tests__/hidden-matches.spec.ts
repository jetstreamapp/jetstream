import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import type { MatchKey, ObjectSettings } from '../types';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, byName, createController, ledgerRows } from './world';

const HISTORY: MatchKey = { kind: 'previousRun' };
const BY_NAME: MatchKey = { kind: 'fields', fields: ['Name'] };

function accounts(settings: Partial<ObjectSettings>) {
  return buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account: settings },
  });
}

async function read(world: World, settings: Partial<ObjectSettings>) {
  const controller = await createController(world, accounts(settings));
  await controller.extract();
  return controller;
}

const next = (world: World): World => ({ ...world, ledger: new MemoryLedger('next'), staging: new MemoryStagingStore() });
const row = (world: World, name: string) => ledgerRows(world).find((candidate) => candidate.name === name)!;

/** Accounts an earlier migration wrote, one of which the user can no longer see */
async function buildMigratedWorld() {
  const world = buildWorld(3);
  world.source.rows('Account').forEach((record) => (record.ParentId = null));
  await approveAndLoad(await read(world, { writeMode: 'create' }));
  hide(world, 'Acme 1');
  return next(world);
}

function hide(world: World, name: string) {
  const { Id } = byName(world.target, 'Account', 'Name', name);
  world.target.canViewAllData = false;
  world.target.isHidden = (_sobject, record) => record.Id === Id;
}

const show = (world: World) => (world.target.isHidden = () => false);

describe('a record that was migrated before and cannot be seen any more', () => {
  it.each<[string, Partial<ObjectSettings>]>([
    ['the history alone', { writeMode: 'upsert', matchKeys: [HISTORY] }],
    ['a field, then the history', { writeMode: 'upsert', matchKeys: [BY_NAME, HISTORY] }],
    ['the history, then a field', { writeMode: 'insertIfAbsent', matchKeys: [HISTORY, BY_NAME] }],
  ])('needs a decision when matched on %s', async (_name, settings) => {
    const world = await buildMigratedWorld();
    const controller = await read(world, settings);
    expect(await controller.getHistoryGaps()).toEqual([]);
    expect(await approveAndLoad(controller)).toMatchObject([{ insert: 0, needsDecision: 1 }]);
    expect(row(world, 'Acme 1')).toMatchObject({
      state: 'needsDecision',
      error: { code: 'TARGET_NOT_VISIBLE', message: expect.stringContaining('migrated before') },
    });
    expect(world.target.rows('Account')).toHaveLength(3);

    show(world);
    expect(await controller.preview()).toMatchObject([{ insert: 0, needsDecision: 0 }]);
  });

  it('is only inserted when the user says so', async () => {
    const world = await buildMigratedWorld();
    const controller = await read(world, { writeMode: 'upsert', matchKeys: [HISTORY] });
    await controller.preview();
    await controller.decide([row(world, 'Acme 1').sourceId], { kind: 'create' });
    expect(await approveAndLoad(controller)).toMatchObject([{ insert: 1, needsDecision: 0 }]);
    expect(world.target.rows('Account')).toHaveLength(4);
  });

  it('is not one of several matches that get another copy', async () => {
    const world = await buildMigratedWorld();
    world.target.seed('Account', [{ Name: 'Acme 1' }, { Name: 'Acme 1' }]);
    const controller = await read(world, { writeMode: 'upsert', matchKeys: [BY_NAME, HISTORY], onAmbiguous: 'createNew' });
    expect(await controller.preview()).toMatchObject([{ insert: 0, needsDecision: 1 }]);
  });

  it('is inserted without a question once it is certain that it was deleted', async () => {
    const world = await buildMigratedWorld();
    world.target.canViewAllData = true;
    world.target.table('Account').delete(byName(world.target, 'Account', 'Name', 'Acme 1').Id);
    const controller = await read(world, { writeMode: 'upsert', matchKeys: [BY_NAME, HISTORY] });
    expect(await controller.preview()).toMatchObject([{ insert: 1, needsDecision: 0 }]);
  });

  it('is noticed when another migration writes it after the review', async () => {
    const world = buildWorld(1);
    const controller = await read(world, { writeMode: 'create' });
    const [{ reviewId }] = await controller.preview();
    await approveAndLoad(await read(next(world), { writeMode: 'create' }));
    hide(world, 'Acme 0');
    await expect(controller.load({ approvedReview: reviewId })).rejects.toThrow('no longer as reviewed');
    expect(world.target.rows('Account')).toHaveLength(1);
  });
});

it('asks about records with the same Id that may only be hidden', async () => {
  const world = buildWorld(2);
  world.source.rows('Account').forEach((record) => (record.ParentId = null));
  const prefix = world.source.describes.get('Account')?.keyPrefix;
  Object.assign(world.target.describes.get('Account')!, { keyPrefix: prefix });
  const controller = await read(world, { writeMode: 'upsert', matchKeys: [{ kind: 'sameId' }] });
  expect(await controller.preview()).toMatchObject([{ insert: 2, needsDecision: 0 }]);
  world.target.canViewAllData = false;
  expect(await controller.preview()).toMatchObject([{ insert: 0, needsDecision: 2 }]);
  expect(row(world, 'Acme 0').error?.message).toContain('same Id');
});

describe('a record the user matched to one that cannot be seen any more', () => {
  async function match() {
    const world = buildWorld(1);
    const [chosen] = world.target.seed('Account', [{ Name: 'Other' }, { Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const controller = await read(world, { writeMode: 'upsert', matchKeys: [BY_NAME] });
    await controller.preview();
    await controller.decide([row(world, 'Acme 0').sourceId], { kind: 'target', targetId: chosen });
    // Nothing but the choice says that the record exists
    world.target.rows('Account').forEach(({ Id, Name }) => Name === 'Acme 0' && world.target.table('Account').delete(Id));
    return { world, controller, chosen };
  }

  it('keeps the match, however often it is tried again', async () => {
    const { world, controller, chosen } = await match();
    hide(world, 'Other');
    for (let i = 0; i < 3; i++) {
      expect(await approveAndLoad(controller)).toMatchObject([{ insert: 0, needsDecision: 1 }]);
    }
    expect(row(world, 'Acme 0')).toMatchObject({
      state: 'needsDecision',
      decision: { kind: 'target', targetId: chosen },
      error: { code: 'TARGET_NOT_VISIBLE' },
    });
    show(world);
    expect(await approveAndLoad(controller)).toMatchObject([{ insert: 0, update: 1 }]);
    expect(world.target.rows('Account')).toHaveLength(1);
  });

  it('is matched again once it is certain that it was deleted', async () => {
    const { world, controller, chosen } = await match();
    world.target.table('Account').delete(chosen);
    await approveAndLoad(controller);
    await approveAndLoad(controller);
    expect(row(world, 'Acme 0').state).toBe('created');
  });
});
