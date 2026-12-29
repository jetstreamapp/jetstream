import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import { getMatchPlanKey, getObjectSettings, normalizeRecipe } from '../recipe';
import type { MatchKey, MigrationRecipe, ObjectSettings, RecipeSetup } from '../types';
import type { FakeOrg } from './fake-org';
import { fakeDescribe } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, confirmNewRecords, createController, SOURCE_ORG, TARGET_ORG } from './world';

const HISTORY: MatchKey[] = [{ kind: 'previousRun' }];
const FILLED_IN: RecipeSetup = { action: 'refresh', filledIn: { Account: JSON.stringify(['upsert', HISTORY]) } };

function createRecipe(account: Partial<ObjectSettings> = {}, setup: RecipeSetup | undefined = FILLED_IN, where = "Name LIKE 'Acme%'") {
  return normalizeRecipe(
    buildRecipe({
      roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where }, children: [] }],
      objects: { Account: { writeMode: 'upsert', matchKeys: HISTORY, ...account } },
      ...(setup ? { setup } : {}),
    }),
  );
}

/** Accounts that all exist in the target, of which the device remembers the first few */
async function buildGateWorld(remembered: number, count = 5) {
  const world = buildWorld(count);
  world.source.rows('Account').forEach((record) => (record.ParentId = null));
  const targetIds = world.target.seed(
    'Account',
    world.ids.accounts.map((_, i) => ({ Name: `Acme ${i}` })),
  );
  await world.idMap.put(
    SOURCE_ORG,
    TARGET_ORG,
    targetIds
      .slice(0, remembered)
      .map((targetId, i) => ({ sourceId: world.ids.accounts[i], targetId, sobject: 'Account', isWritten: true })) as never,
  );
  return world;
}

async function read(world: World, recipe: MigrationRecipe) {
  const controller = await createController(world, recipe);
  await controller.extract();
  return controller;
}

/** What "Edit selection" does */
async function edit(world: World, recipe: MigrationRecipe, target: FakeOrg = world.target) {
  const next: World = { ...world, target, ledger: new MemoryLedger('next'), staging: new MemoryStagingStore() };
  next.ledger.run.replaces = { runId: 'run' };
  const controller = await createController(next, recipe);
  await controller.extract({ previous: { ledger: world.ledger, staging: world.staging } });
  return controller;
}

const refusal = (missing: number, total = 5) => `${missing} of ${total} Account records were not migrated before`;

describe('records the history does not know', () => {
  it.each<[string, Partial<ObjectSettings>, RecipeSetup | null]>([
    ['were given the history as the only key', {}, FILLED_IN],
    ['are inserted when missing instead', { writeMode: 'insertIfAbsent' }, FILLED_IN],
    ['are matched on the history by choice', {}, { action: 'refresh' }],
    ['come with a recipe that says nothing about it', {}, null],
    ['are matched on the records that were written', { matchKeys: [{ kind: 'previousRun', writtenOnly: true }] }, null],
  ])('are not inserted without a question when they %s', async (_name, settings, setup) => {
    const world = await buildGateWorld(1);
    const recipe = createRecipe(settings, setup ?? undefined);
    if (!setup) {
      delete recipe.setup;
    }
    const controller = await read(world, recipe);
    await expect(controller.preview()).rejects.toThrow(refusal(4));
    await expect(controller.load()).rejects.toThrow(refusal(4));
    expect(world.target.rows('Account')).toHaveLength(5);
  });

  it('are nothing to ask about when all were migrated before, or when they are never inserted', async () => {
    const world = await buildGateWorld(5);
    expect(await approveAndLoad(await read(world, createRecipe()))).toMatchObject([{ insert: 0, update: 5 }]);
    expect(await (await read(await buildGateWorld(1), createRecipe({ writeMode: 'update' }))).preview()).toMatchObject([{ insert: 0 }]);
  });

  it('are inserted by a headless run that says so', async () => {
    const world = await buildGateWorld(1);
    const controller = await createController(world, createRecipe(), {}, { insertsUnknownRecords: true });
    await controller.extract();
    expect(await controller.preview()).toMatchObject([{ insert: 4, update: 1 }]);
  });

  it('are not asked about when the user decided about them one by one', async () => {
    const world = await buildGateWorld(4);
    const controller = await read(world, createRecipe());
    // As a selection edit takes over what was decided in the migration it replaces
    const decisionPlan = getMatchPlanKey(getObjectSettings(controller.recipe, 'Account'));
    await world.ledger.updateRecords([{ sourceId: world.ids.accounts[4], patch: { decision: { kind: 'create' }, decisionPlan } }]);
    expect(await controller.preview()).toMatchObject([{ insert: 1, update: 4 }]);
  });
});

describe('saying that records are new', () => {
  it('covers the records it was said about, also after a reopen, and not the recipe', async () => {
    const world = await buildGateWorld(1);
    const recipe = createRecipe();
    const controller = await read(world, recipe);
    await confirmNewRecords(controller);
    const reopened = await createController(world, recipe);
    expect(reopened.recipe).toEqual(recipe);
    expect(await reopened.getHistoryGaps()).toEqual([]);
    expect(await approveAndLoad(reopened)).toMatchObject([{ insert: 4, update: 1 }]);
    // The same recipe for another run of the same orgs
    const other = await read(
      { ...world, ledger: new MemoryLedger('other'), staging: new MemoryStagingStore(), idMap: buildWorld().idMap },
      recipe,
    );
    await expect(other.preview()).rejects.toThrow(refusal(5));
  });

  it('is asked again for the others when the history is cleared', async () => {
    const world = await buildGateWorld(1);
    const controller = await read(world, createRecipe());
    await confirmNewRecords(controller);
    vi.spyOn(world.idMap, 'getEntries').mockImplementation(async (_source, _target, ids) => ids.map(() => undefined));
    await expect(controller.preview()).rejects.toThrow(refusal(1));
  });

  it('stays with the same records when the selection is edited', async () => {
    const world = await buildGateWorld(1);
    await confirmNewRecords(await read(world, createRecipe({}, FILLED_IN, "Name = 'Acme 0' OR Name = 'Acme 1'")));
    const next = await edit(world, createRecipe());
    await expect(next.preview()).rejects.toThrow(refusal(3));
  });

  it('does not go along to another target', async () => {
    const world = await buildGateWorld(1);
    await confirmNewRecords(await read(world, createRecipe()));
    const { target } = await buildGateWorld(0);
    target.orgInfo = { ...target.orgInfo, orgId: '00Doth000000001' };
    await expect((await edit(world, createRecipe(), target)).preview()).rejects.toThrow(refusal(5));
  });

  it('is refused when it is no longer about the records that were shown', async () => {
    const world = await buildGateWorld(1);
    const controller = await read(world, createRecipe());
    const [gap] = await controller.getHistoryGaps();
    vi.spyOn(world.idMap, 'getEntries').mockImplementation(async (_source, _target, ids) => ids.map(() => undefined));
    await expect(controller.confirmInserts(gap)).rejects.toThrow('changed');
    await expect(controller.preview()).rejects.toThrow(refusal(5));
  });
});

describe('a match field that is masked', () => {
  const account = fakeDescribe('Account', '001', [
    { name: 'Name', nameField: true, nillable: false },
    { name: 'Key__c', type: 'email', unique: true },
  ]);

  async function open(masks: ObjectSettings['masks']) {
    const world = await buildGateWorld(1);
    [world.source, world.target].forEach((org) => {
      org.describes.set('Account', account);
      org.rows('Account').forEach((record) => (record.Key__c = `${String(record.Name).replace(/\W/g, '')}@example.com`.toLowerCase()));
    });
    return {
      world,
      controller: await read(world, createRecipe({ matchKeys: [{ kind: 'fields', fields: ['Key__c'] }, ...HISTORY], masks })),
    };
  }

  it('does not count as a key for the records it cannot find', async () => {
    expect(await (await open([])).controller.preview()).toMatchObject([{ insert: 0 }]);
    const { controller, world } = await open([{ field: 'Key__c', kind: 'fakeEmail' }]);
    await expect(controller.preview()).rejects.toThrow(refusal(4));
    // What an earlier migration masked the same way is found
    const staged = await world.staging.readChunk('source', 'Account', 0);
    const { Name, Key__c } = staged.find((record) => record.Name === 'Acme 3')!;
    world.target.rows('Account').find((record) => record.Name === Name)!.Key__c = Key__c;
    await expect(controller.preview()).rejects.toThrow(refusal(3));
  });
});
