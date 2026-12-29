import type { DescribeSObjectResult } from '@jetstream/types';
import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import { MigrationController } from '../controller';
import { readPackageManifest } from '../package';
import { getPackageRecipe } from '../package-action';
import { normalizeRecipe, pausesAfterFirstBatch } from '../recipe';
import type { TargetFacts } from '../target-action';
import { applyTargetAction, getOwnObjectSettings, getUniqueMatchField } from '../target-action';
import type { MatchKey, MigrationRecipe, ObjectSettings } from '../types';
import { fakeDescribe } from './fake-org';
import type { World } from './world';
import {
  approveAndLoad,
  buildDescribes,
  buildRecipe,
  buildWorld,
  byName,
  createController,
  ledgerRows,
  SOURCE_ORG,
  TARGET_ORG,
} from './world';

const SAME_ID = [{ kind: 'sameId' }, { kind: 'previousRun' }];
const HISTORY: MatchKey[] = [{ kind: 'previousRun' }];

const accountRoot: MigrationRecipe['roots'] = [
  { id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] },
];

function createRecipe(objects: Record<string, Partial<ObjectSettings>> = {}, options: Partial<MigrationRecipe['options']> = {}) {
  return normalizeRecipe(buildRecipe({ roots: accountRoot, objects, options: options as MigrationRecipe['options'] }));
}

function createFacts(facts: Partial<TargetFacts> = {}, account = buildDescribes()[1]): TargetFacts {
  return { useSameId: false, historyCounts: {}, sourceDescribes: { Account: account }, targetDescribes: { Account: account }, ...facts };
}

const describeAccount = (...fields: Parameters<typeof fakeDescribe>[2]) =>
  fakeDescribe('Account', '001', [{ name: 'Name', nameField: true }, ...fields]);

const uniqueFieldOf = (source: DescribeSObjectResult, target = source, settings: Partial<ObjectSettings> = {}, masked = false) =>
  getUniqueMatchField(source, target, { ...normalizeSettings(), ...settings }, masked)?.name ?? null;

function normalizeSettings(): ObjectSettings {
  return {
    writeMode: 'create',
    matchKeys: [],
    fields: { mode: 'allExcept', names: [] },
    fieldMap: {},
    constants: {},
    valueMap: {},
    masks: [],
  } as unknown as ObjectSettings;
}

describe('applyTargetAction', () => {
  it('matches on the same Id first and on history second where Ids are shared', () => {
    const { recipe, statuses } = applyTargetAction(createRecipe(), 'refresh', createFacts({ useSameId: true }));
    expect(recipe.objects.Account).toEqual({ writeMode: 'upsert', matchKeys: SAME_ID });
    expect(statuses).toEqual({ Account: 'filledIn' });
    expect(recipe.setup?.useSameId).toBe(true);
  });

  it('never chooses the name, and has no key until the user chooses one', () => {
    const { recipe, statuses } = applyTargetAction(createRecipe(), 'refresh', createFacts());
    expect(recipe.objects.Account).toEqual({ writeMode: 'upsert', matchKeys: [] });
    expect(statuses).toEqual({ Account: 'noKey' });
  });

  it('keeps that Ids are shared when every object has its own action, for objects added later', () => {
    const own = createRecipe({ Account: { writeMode: 'update', matchKeys: [{ kind: 'fields', fields: ['Name'] }] } });
    const { recipe } = applyTargetAction(own, 'refresh', createFacts({ useSameId: true }));
    expect(normalizeRecipe(recipe).setup?.useSameId).toBe(true);
  });

  it('gives an object that is added no match key when nobody was asked', () => {
    const { recipe, statuses } = applyTargetAction(createRecipe(), null, createFacts({ historyCounts: { Account: 3 } }), ['Account']);
    expect(recipe.objects.Account).toEqual({ writeMode: 'upsert', matchKeys: [] });
    expect(statuses).toEqual({ Account: 'noKey' });
  });

  it('goes by history when there is nothing else, which is checked once the records are read', () => {
    const { recipe } = applyTargetAction(createRecipe(), 'refresh', createFacts({ historyCounts: { Account: 3 } }));
    expect(recipe.objects.Account.matchKeys).toEqual(HISTORY);
  });

  it('chooses a unique field, and links only where the target cannot be updated', () => {
    const account = describeAccount({ name: 'Key__c', externalId: true, unique: true });
    const { recipe } = applyTargetAction(createRecipe(), 'refresh', createFacts({}, account));
    expect(recipe.objects.Account).toEqual({ writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Key__c'] }, ...HISTORY] });
    const readOnly = { ...account, updateable: false };
    expect(applyTargetAction(createRecipe(), 'refresh', createFacts({}, readOnly)).recipe.objects.Account.writeMode).toBe('insertIfAbsent');
  });

  it('keeps the action of the recipe, and works out again what was filled in', () => {
    const own = createRecipe({ Account: { writeMode: 'update', matchKeys: [{ kind: 'fields', fields: ['Name'] }] } });
    expect(applyTargetAction(own, 'refresh', createFacts({ useSameId: true })).statuses).toEqual({ Account: 'own' });
    expect(applyTargetAction(own, 'create', createFacts()).recipe.objects).toEqual(own.objects);

    const start = createRecipe({ Account: { blanks: 'clear' } });
    const filledIn = normalizeRecipe(applyTargetAction(start, 'refresh', createFacts({ useSameId: true })).recipe);
    expect(getOwnObjectSettings(filledIn)).toEqual({ Account: { blanks: 'clear' } });
    expect(applyTargetAction(filledIn, 'create', createFacts()).recipe.objects).toEqual({ Account: { blanks: 'clear' } });
    // Changed by the user since
    const changed = { ...filledIn, objects: { Account: { ...filledIn.objects.Account, writeMode: 'update' as const } } };
    expect(applyTargetAction(changed, 'create', createFacts()).recipe.objects).toEqual(changed.objects);
  });

  it('recognizes what an earlier version filled in', () => {
    const recipe = createRecipe({ Account: { writeMode: 'upsert', matchKeys: [{ kind: 'previousRun' }] } });
    expect(applyTargetAction(recipe, 'create', createFacts()).recipe.objects).toEqual({ Account: {} });
    const added = applyTargetAction(recipe, 'refresh', createFacts({ useSameId: true }), ['Contact']).recipe;
    expect(added.objects.Account).toEqual(recipe.objects.Account);
    expect(getOwnObjectSettings(added)).toEqual({ Account: {}, Contact: {} });
  });

  describe('a match field the user picked without choosing an action', () => {
    const matchKeys: MatchKey[] = [{ kind: 'fields', fields: ['Name'] }, ...HISTORY];
    const picked = createRecipe({ Account: { matchKeys, blanks: 'clear' } });
    const refresh = () => applyTargetAction(picked, 'refresh', createFacts({ useSameId: true }));

    it('is used by the action that follows the answer', () => {
      const { recipe, statuses } = refresh();
      expect(recipe.objects.Account).toEqual({ writeMode: 'upsert', matchKeys, blanks: 'clear' });
      expect(statuses).toEqual({ Account: 'ownKeys' });
      expect(getOwnObjectSettings(normalizeRecipe(recipe))).toEqual(picked.objects);
    });

    it('does not keep the object from being inserted once the answer is to create copies', () => {
      const { recipe, statuses } = applyTargetAction(normalizeRecipe(refresh().recipe), 'create', createFacts());
      expect(recipe.objects).toEqual({ Account: { blanks: 'clear' } });
      expect(statuses).toEqual({ Account: 'filledIn' });
    });

    it('becomes an action of its own when the user changes the action afterwards', () => {
      const { recipe } = refresh();
      const objects = { Account: { ...recipe.objects.Account, writeMode: 'update' as const } };
      expect(applyTargetAction({ ...recipe, objects }, 'create', createFacts()).statuses).toEqual({ Account: 'own' });
    });

    it('stays that way when another object is added', () => {
      const { recipe } = applyTargetAction(refresh().recipe, 'refresh', createFacts(), ['Contact']);
      expect(getOwnObjectSettings(recipe).Account).toEqual(picked.objects.Account);
    });
  });

  it('does not overwrite records that were only looked up to when their object is added to the migration', () => {
    const recipe = { ...createRecipe(), references: { Contact: { mode: 'bringAlong' as const } } };
    const { objects } = applyTargetAction(recipe, 'refresh', createFacts({ useSameId: true })).recipe;
    expect([objects.Account.writeMode, objects.Contact.writeMode]).toEqual(['upsert', 'insertIfAbsent']);
    // It was asked to be refreshed when it is selected as well
    const selected = { ...recipe, references: { Account: { mode: 'bringAlong' as const } } };
    expect(applyTargetAction(selected, 'refresh', createFacts({ useSameId: true })).recipe.objects.Account.writeMode).toBe('upsert');
  });

  it('says so when the only match field of a recipe is masked', () => {
    const recipe = createRecipe({
      Account: {
        writeMode: 'upsert',
        matchKeys: [{ kind: 'fields', fields: ['Name'] }],
        masks: [{ field: 'Name', kind: 'scramble' }],
      },
    });
    expect(applyTargetAction(recipe, 'refresh', createFacts()).statuses).toEqual({ Account: 'maskedKey' });
  });
});

describe('getUniqueMatchField', () => {
  it('takes an external Id first', () => {
    expect(uniqueFieldOf(describeAccount({ name: 'Code__c', unique: true }, { name: 'Key__c', unique: true, externalId: true }))).toBe(
      'Key__c',
    );
  });

  it('passes over fields that can repeat, are numbered per org, are not written, or are masked or excluded', () => {
    expect(uniqueFieldOf(describeAccount({ name: 'Key__c', externalId: true }))).toBeNull();
    expect(uniqueFieldOf(describeAccount({ name: 'Key__c', unique: true, autoNumber: true }))).toBeNull();
    expect(uniqueFieldOf(describeAccount({ name: 'Key__c', unique: true, createable: false }))).toBeNull();
    const email = describeAccount({ name: 'Key__c', type: 'email', unique: true });
    expect(uniqueFieldOf(email)).toBe('Key__c');
    expect(uniqueFieldOf(email, email, {}, true)).toBeNull();
    expect(uniqueFieldOf(email, email, { fields: { mode: 'allExcept', names: ['Key__c'] } } as Partial<ObjectSettings>)).toBeNull();
    // Unique in the source only
    expect(uniqueFieldOf(email, describeAccount({ name: 'Key__c', type: 'email' }))).toBeNull();
  });
});

describe('a refresh of a sandbox', () => {
  const recipe = () => applyTargetAction(createRecipe(), 'refresh', createFacts({ useSameId: true })).recipe;
  const nextRun = (world: World): World => ({ ...world, ledger: new MemoryLedger('next'), staging: new MemoryStagingStore() });

  async function refresh(world: World) {
    const controller = await createController(world, recipe());
    await controller.extract();
    return approveAndLoad(controller);
  }

  it('creates nothing twice, also of records that were made after the copy', async () => {
    const world = buildWorld(3);
    world.source.rows('Account').forEach((record) => (record.ParentId = null));
    // The sandbox was copied when the last account did not exist yet
    world.ids.accounts.slice(0, 2).forEach((Id, i) => world.target.seed('Account', [{ Id, Name: `Acme ${i}`, Industry: 'Old' }]));
    expect(await refresh(world)).toMatchObject([{ insert: 1, update: 2 }]);
    expect(world.target.rows('Account')).toHaveLength(3);
    const added = byName(world.target, 'Account', 'Name', 'Acme 2').Id;
    expect(added).not.toBe(world.ids.accounts[2]);

    world.source.rows('Account').forEach((record) => (record.Industry = 'Media'));
    const again = nextRun(world);
    expect(await refresh(again)).toMatchObject([{ insert: 0, update: 3 }]);
    expect(world.target.rows('Account').map(({ Industry }) => Industry)).toEqual(['Media', 'Media', 'Media']);
    expect(ledgerRows(again, 'Account').map(({ targetId }) => targetId)).toContain(added);
  });

  it('can be read without a match key, but not reviewed', async () => {
    const world = buildWorld(2);
    const controller = await createController(world, applyTargetAction(createRecipe(), 'refresh', createFacts()).recipe);
    await controller.extract();
    await expect(controller.preview()).rejects.toThrow('nothing to match on');
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  it('counts the copies that are created again', async () => {
    const world = buildWorld(2);
    const create = applyTargetAction(createRecipe(), 'create', createFacts()).recipe;
    const first = await createController(world, create);
    await first.extract();
    expect(await first.countRepeatedCopies()).toEqual({});
    await approveAndLoad(first);
    const second = await createController(nextRun(world), create);
    await second.extract();
    expect(await second.countRepeatedCopies()).toEqual({ Account: 2 });
  });
});

describe('a package made with settings that were filled in', () => {
  async function open(facts: Partial<TargetFacts>, prepareTarget: (world: World) => void, isProduction = true) {
    const world = buildWorld(4);
    Object.assign(world.source.orgInfo, isProduction ? { isSandbox: false, sandboxName: null } : { isSandbox: true, sandboxName: 'full' });
    world.source.rows('Account').forEach((record) => (record.ParentId = null));
    const exporter = await createController(world, applyTargetAction(createRecipe(), 'refresh', createFacts(facts)).recipe);
    await exporter.extract();
    const files = new Map<string, string>();
    await exporter.exportPackage({ writeText: async (name, text) => void files.set(name, text) });
    prepareTarget(world);
    const reader = { readText: async (name: string) => files.get(name) ?? null };
    const { manifest, sourceDescribes } = await readPackageManifest(reader);
    const recipe = normalizeRecipe(await getPackageRecipe(world.target, reader, manifest, sourceDescribes));
    const controller = await MigrationController.create({
      recipe,
      source: null,
      sourceInfo: manifest.source as never,
      sourceDescribes,
      keyPrefixes: manifest.keyPrefixes,
      target: world.target,
      ledger: new MemoryLedger('package', recipe),
      staging: new MemoryStagingStore(),
      idMap: world.idMap,
    });
    await controller.importPackage(reader, manifest);
    return { world, controller, recipe };
  }
  const remember = (world: World, count: number) => {
    const targetIds = world.target.seed(
      'Account',
      world.ids.accounts.slice(0, count).map((_, i) => ({ Name: `Acme ${i}` })),
    );
    return world.idMap.put(
      SOURCE_ORG,
      TARGET_ORG,
      targetIds.map((targetId, i) => ({ sourceId: world.ids.accounts[i], targetId, sobject: 'Account', isWritten: true })) as never,
    );
  };

  it('does not go by record Ids in an org that does not have them, and has to be answered', async () => {
    const { controller, recipe } = await open({ useSameId: true }, (world) =>
      world.target.seed(
        'Account',
        world.ids.accounts.map((_, i) => ({ Name: `Acme ${i}` })),
      ),
    );
    expect(recipe.objects.Account).toEqual({ writeMode: 'upsert', matchKeys: [] });
    expect(recipe.setup?.useSameId).toBeUndefined();
    await expect(controller.preview()).rejects.toThrow('nothing to match on');
  });

  const seedSameIds = (count: number) => (world: World) => {
    world.target.seed(
      'Account',
      world.ids.accounts.slice(0, count).map((Id, i) => ({ Id, Name: `Acme ${i}` })),
    );
  };

  it('goes by record Ids in a sandbox of the production org it came from', async () => {
    const { controller } = await open({ useSameId: true }, seedSameIds(3));
    expect(await controller.preview()).toMatchObject([{ insert: 1, update: 3 }]);
  });

  it.each([1, 2])('does not take %i shared record Ids for a proof', async (count) => {
    const { controller, recipe } = await open({ useSameId: true }, seedSameIds(count));
    expect(recipe.setup?.useSameId).toBeUndefined();
    await expect(controller.preview()).rejects.toThrow('nothing to match on');
  });

  it('only offers record Ids between two sandboxes of the same org, or when it is not known what the source is', async () => {
    const { controller, recipe } = await open({ useSameId: true }, seedSameIds(4), false);
    expect(recipe.objects.Account.matchKeys).toEqual([]);
    expect(recipe.setup?.useSameId).toBeUndefined();
    expect(recipe.setup).toMatchObject({ offersSameId: true });
    // Filling in one object keeps the offer for the others, and choosing the orgs again ends it
    expect(applyTargetAction(recipe, 'refresh', createFacts({}), ['Account']).recipe.setup).toMatchObject({ offersSameId: true });
    expect(applyTargetAction(recipe, 'refresh', createFacts({})).recipe.setup?.offersSameId).toBeUndefined();
    await expect(controller.preview()).rejects.toThrow('nothing to match on');
  });

  it('asks when the history of the package covers only some of its records', async () => {
    const { controller } = await open({ useSameId: true }, (world) => void remember(world, 1));
    await expect(controller.preview()).rejects.toThrow('3 of 4 Account records were not migrated before');
    const covered = await open({ useSameId: true }, (world) => void remember(world, 4));
    expect(await covered.controller.preview()).toMatchObject([{ insert: 0, update: 4 }]);
  });
});

describe('the pause after the first batch', () => {
  async function load(count: number, canary?: boolean) {
    const world = buildWorld(count);
    world.source.rows('Account').forEach((record) => (record.ParentId = null));
    const controller = await createController(world, createRecipe({}, canary === undefined ? {} : { canary }));
    await controller.extract();
    const preview = await controller.preview();
    const loaded = controller.load({ approvedReview: preview[0].reviewId }).then(
      () => 'done',
      (ex: Error) => ex.message,
    );
    return { result: await loaded, controller, world };
  }

  it('is on by default above 200 records to write', async () => {
    expect(pausesAfterFirstBatch({}, 200)).toBe(false);
    expect((await load(200)).result).toBe('done');
    const { result, controller, world } = await load(201);
    expect(result).toContain('The first batch has been written');
    expect(world.target.rows('Account').length).toBeLessThan(201);
    await controller.load();
    expect(world.target.rows('Account')).toHaveLength(201);
  });

  it('keeps what somebody chose', async () => {
    expect((await load(201, false)).result).toBe('done');
    expect((await load(2, true)).result).toContain('The first batch has been written');
  });
});
