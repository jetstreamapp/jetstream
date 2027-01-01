import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import { getMatchPlanKey, getObjectSettings, normalizeRecipe } from '../recipe';
import type { LedgerRecord, MatchKey, MigrationRecipe, ObjectSettings, RecipeSetup } from '../types';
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

describe('records that are put back in line by a change of settings', () => {
  /** Changes the settings the way the app does, and opens the migration again */
  async function change(world: World, settings: Partial<ObjectSettings>) {
    const recipe = createRecipe(settings);
    await world.ledger.updateRecipe(() => recipe);
    return createController(world, recipe);
  }

  it.each(['upsert', 'insertIfAbsent'] as const)(
    'are asked about when they were skipped before the action became %s',
    async (writeMode) => {
      const world = await buildGateWorld(1);
      const controller = await read(world, createRecipe({ writeMode: 'update' }));
      await approveAndLoad(controller);
      expect((await controller.summary()).records.Account).toMatchObject({ skipped: 4 });

      const changed = await change(world, { writeMode });
      expect(await changed.getHistoryGaps()).toMatchObject([{ sobject: 'Account', missing: 4, total: 4 }]);
      await expect(changed.preview()).rejects.toThrow(refusal(4, 4));
      expect(world.target.rows('Account')).toHaveLength(5);
      await confirmNewRecords(changed);
      expect(await approveAndLoad(changed)).toMatchObject([{ insert: 4 }]);
      expect(world.target.rows('Account')).toHaveLength(9);
    },
  );

  const OLD_PLAN = getMatchPlanKey(getObjectSettings(createRecipe({ writeMode: 'update' }), 'Account'));
  const PLAN = getMatchPlanKey(getObjectSettings(createRecipe(), 'Account'));
  const GONE = { code: 'TARGET_NOT_FOUND', message: 'Gone' };
  it.each<[string, Partial<LedgerRecord>]>([
    ['skipped by the user under other settings', { state: 'skipped', decision: { kind: 'skip' }, decisionPlan: OLD_PLAN }],
    ['to be created under other settings', { state: 'pending', decision: { kind: 'create' }, decisionPlan: OLD_PLAN }],
    ['failed under a decision of other settings', { state: 'failed', decision: { kind: 'create' }, decisionPlan: OLD_PLAN }],
    [
      'matched by the user to a record that is gone',
      { state: 'failed', decision: { kind: 'target', targetId: '001000000000zzz' }, decisionPlan: PLAN, error: GONE },
    ],
    ['blocked', { state: 'blocked' }],
    ['waiting for a decision', { state: 'needsDecision', candidateTargetIds: [] }],
  ])('are asked about when one was %s', async (_name, patch) => {
    const world = await buildGateWorld(4);
    const controller = await read(world, createRecipe());
    await world.ledger.updateRecords([{ sourceId: world.ids.accounts[4], patch }]);
    expect(await controller.getHistoryGaps()).toMatchObject([{ missing: 1, total: 5 }]);
    await expect(controller.preview()).rejects.toThrow(refusal(1));
  });

  it('are not asked about while the user still wants them skipped', async () => {
    const world = await buildGateWorld(4);
    const controller = await read(world, createRecipe());
    const patch: Partial<LedgerRecord> = { state: 'skipped', decision: { kind: 'skip' }, decisionPlan: PLAN };
    await world.ledger.updateRecords([{ sourceId: world.ids.accounts[4], patch }]);
    expect(await controller.preview()).toMatchObject([{ insert: 0, skip: 1 }]);
  });
});

describe('the last check before records are inserted', () => {
  it.each([false, true])('stops what got past the question (approved review: %s)', async (isReviewed) => {
    const world = await buildGateWorld(5);
    const controller = await read(world, createRecipe());
    const options = isReviewed ? { approvedReview: (await controller.preview())[0].reviewId } : {};
    const getEntries = world.idMap.getEntries.bind(world.idMap);
    let calls = 0;
    // Another tab clears the history right after it was looked at
    vi.spyOn(world.idMap, 'getEntries').mockImplementation(async (source, target, ids) =>
      calls++ < (isReviewed ? 0 : 1) ? getEntries(source, target, ids) : ids.map(() => undefined),
    );
    await expect(controller.load(options)).rejects.toThrow(isReviewed ? 'no longer as reviewed' : 'were not migrated before');
    expect(world.target.rows('Account')).toHaveLength(5);
  });

  it('stops records of a review that never asked', async () => {
    const world = await buildGateWorld(1);
    const controller = await read(world, createRecipe());
    await confirmNewRecords(controller);
    const [{ reviewId }] = await controller.preview();
    await world.ledger.updateRecords(world.ids.accounts.map((sourceId) => ({ sourceId, patch: { confirmedNewPlan: undefined } })));
    await expect(controller.load({ approvedReview: reviewId })).rejects.toThrow('were not migrated before');
    expect(world.target.rows('Account')).toHaveLength(5);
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

  it('is dropped when the action or the keys are no longer those it was said for', async () => {
    const world = await buildGateWorld(1);
    await confirmNewRecords(await read(world, createRecipe()));
    for (const settings of [
      { writeMode: 'insertIfAbsent' as const },
      { matchKeys: [{ kind: 'previousRun' as const, writtenOnly: true }] },
    ]) {
      const recipe = createRecipe(settings);
      await expect((await edit(world, recipe)).preview()).rejects.toThrow(refusal(4));
      await world.ledger.updateRecipe(() => recipe);
      await expect((await createController(world, recipe)).preview()).rejects.toThrow(refusal(4));
    }
    expect(await (await edit(world, createRecipe())).preview()).toMatchObject([{ insert: 4 }]);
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
