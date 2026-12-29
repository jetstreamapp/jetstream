import type { MatchKey, ObjectSettings, RecordDecision } from '../types';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, createController, ledgerRows, SOURCE_ORG, TARGET_ORG } from './world';

const NAME: MatchKey = { kind: 'fields', fields: ['Name'] };

const accountsOnly = (Account: Partial<ObjectSettings> = {}) =>
  buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account: { writeMode: 'upsert', matchKeys: [NAME], onAmbiguous: 'ask', ...Account } },
  });

/** One account with two possible matches, and one that is new */
async function ask() {
  const world = buildWorld(2);
  world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
  const targets = world.target.seed('Account', [
    { Name: 'Acme 0', Industry: 'First' },
    { Name: 'Acme 0', Industry: 'Second' },
  ]);
  return { world, targets, ...(await open(world)) };
}

async function open(world: World, settings: Partial<ObjectSettings> = {}) {
  const controller = await createController(world, accountsOnly(settings));
  await controller.extract();
  const [preview] = await controller.preview();
  return { controller, preview, sourceId: ledgerRows(world)[0].sourceId };
}

const getRow = (world: World) => ledgerRows(world)[0];

describe('choosing again', () => {
  it.each<[string, (targets: string[]) => RecordDecision]>([
    ['update', ([targetId]) => ({ kind: 'target', targetId })],
    ['link', ([targetId]) => ({ kind: 'link', targetId })],
    ['insert', () => ({ kind: 'create' })],
    ['skip', () => ({ kind: 'skip' })],
  ])('returns a record to its question after %s, and needs a new review', async (_, getDecision) => {
    const { world, controller, targets, sourceId } = await ask();
    const asked = getRow(world);
    expect(asked.state).toBe('needsDecision');
    const decision = getDecision(targets);
    await controller.decide([sourceId], decision);
    const [{ reviewId }] = await controller.preview();
    expect(await controller.getOwnDecisions()).toMatchObject({ lost: { count: 0 }, open: { count: 1, rows: [{ sourceId, decision }] } });

    expect(await controller.chooseAgain([sourceId])).toBe(1);
    const row = getRow(world);
    expect(row).toMatchObject({ state: 'needsDecision', error: asked.error, matchedBy: asked.matchedBy });
    expect(row.candidateTargetIds).toEqual(asked.candidateTargetIds);
    expect(row.decision).toBeUndefined();
    expect((await controller.getOwnDecisions()).open.count).toBe(0);
    await expect(controller.load({ approvedReview: reviewId })).rejects.toThrow();
    expect(Array.from(world.idMap.log.values())).toEqual([]);

    await controller.decide([sourceId], { kind: 'target', targetId: targets[1] });
    await approveAndLoad(controller);
    expect(targets.map((targetId) => world.target.table('Account').get(targetId)?.Industry)).toEqual(['First', 'Energy']);
  });

  it('asks for a review when writing has started, and is refused for what was written', async () => {
    const { world, controller, targets, sourceId } = await ask();
    await controller.decide([sourceId], { kind: 'skip' });
    await approveAndLoad(controller);
    expect(await controller.canStillWrite()).toBe(false);
    await controller.chooseAgain([sourceId]);
    expect(world.ledger.run.needsReview).toBe(true);
    await controller.decide([sourceId], { kind: 'link', targetId: targets[0] });
    await approveAndLoad(controller);
    expect(getRow(world).state).toBe('linked');
    expect((await controller.getOwnDecisions()).open.count).toBe(0);
    await expect(controller.chooseAgain([sourceId])).rejects.toThrow('in the meantime');
  });

  it('covers a choice that Salesforce rejected, but not one that was sent and has no result', async () => {
    const { world, controller, targets, sourceId } = await ask();
    await controller.decide([sourceId], { kind: 'target', targetId: targets[0] });
    await world.ledger.updateRecords([{ sourceId, patch: { batchId: 'b1' } }]);
    expect((await controller.getOwnDecisions()).open.count).toBe(0);
    await expect(controller.chooseAgain([sourceId])).rejects.toThrow('in the meantime');
    await world.ledger.updateRecords([{ sourceId, patch: { state: 'failed', error: { code: 'REJECTED', message: 'No' } } }]);
    expect((await controller.getOwnDecisions()).open.count).toBe(1);
    await controller.chooseAgain([sourceId]);
    expect(getRow(world)).toMatchObject({ state: 'needsDecision', targetId: null });
  });

  it('compares again when it is not known what was asked', async () => {
    const { world, controller, sourceId } = await ask();
    await controller.decide([sourceId], { kind: 'skip' });
    await world.ledger.updateRecords([{ sourceId, patch: { question: undefined } }]);
    await controller.chooseAgain([sourceId]);
    expect(getRow(world).state).toBe('pending');
    const [preview] = await controller.preview();
    expect(preview.needsDecision).toBe(1);
  });

  it('does not count what an earlier migration skipped', async () => {
    const first = await ask();
    await first.controller.decide([first.sourceId], { kind: 'skip' });
    await approveAndLoad(first.controller);
    const later = { ...buildWorld(0), source: first.world.source, target: first.world.target, idMap: first.world.idMap };
    const { controller, sourceId } = await open(later);
    expect(getRow(later)).toMatchObject({ state: 'skipped', isSkippedBefore: true });
    expect((await controller.getOwnDecisions()).open.count).toBe(0);
    await expect(controller.chooseAgain([sourceId])).rejects.toThrow('in the meantime');
  });

  it('is not mistaken for an answer of an earlier migration after the settings were changed and changed back', async () => {
    const { world, controller, sourceId } = await ask();
    await controller.decide([sourceId], { kind: 'skip' });
    let current = controller;
    for (const matchKeys of [[{ kind: 'previousRun' }, NAME], [NAME]] as MatchKey[][]) {
      const { recipe } = await world.ledger.updateRecipe((stored) => ({
        ...stored,
        objects: { Account: { ...stored.objects.Account, matchKeys } },
      }));
      current = await createController(world, recipe);
      await current.preview();
    }
    expect(getRow(world).state).toBe('needsDecision');
    expect(await current.countSkippedBefore()).toBe(0);
  });

  it('gives back what an earlier migration remembered', async () => {
    const first = await ask();
    await first.controller.decide([first.sourceId], { kind: 'target', targetId: first.targets[0] });
    await approveAndLoad(first.controller);
    const getHistory = async () => ({
      log: await first.world.idMap.getHistory(SOURCE_ORG, TARGET_ORG, [first.sourceId]),
      entries: await first.world.idMap.getEntries(SOURCE_ORG, TARGET_ORG, [first.sourceId]),
    });
    const before = await getHistory();
    expect(before.entries[0]?.isChosen).toBe(true);
    const later = { ...buildWorld(0), source: first.world.source, target: first.world.target, idMap: first.world.idMap };
    const { controller, sourceId } = await open(later);
    // Asked about for whatever reason
    const question = { candidateTargetIds: first.targets, error: { code: 'NEEDS_DECISION', message: 'Two match' } };
    await later.ledger.updateRecords([{ sourceId, patch: { state: 'needsDecision', ...question } }]);
    await controller.decide([sourceId], { kind: 'skip' });
    expect((await getHistory()).entries[0]?.isChosen).toBeFalsy();
    await controller.chooseAgain([sourceId]);
    expect(await getHistory()).toEqual(before);
  });

  it('is not possible once the migration is undone', async () => {
    const { controller, sourceId } = await ask();
    await controller.decide([sourceId], { kind: 'skip' });
    await approveAndLoad(controller);
    await controller.undo();
    expect((await controller.getOwnDecisions()).open.count).toBe(0);
    await expect(controller.chooseAgain([sourceId])).rejects.toThrow('being undone');
  });
});
