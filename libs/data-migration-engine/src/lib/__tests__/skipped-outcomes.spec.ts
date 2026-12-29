import type { ObjectSettings } from '../types';
import { FakeNetworkError } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, createController, ledgerRows } from './world';

const upsertByName: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] };

const accountsOnly = (Account: Partial<ObjectSettings> = {}) =>
  buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account },
  });

function buildFlatWorld(accountCount = 3) {
  const world = buildWorld(accountCount);
  world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
  return world;
}

const sourceIds = (world: World) => ledgerRows(world).map(({ sourceId }) => sourceId);
const accounts = (world: World) => world.target.rows('Account');

/** Every account was created, and the answer was lost */
async function loseInsert(world = buildFlatWorld()) {
  const controller = await createController(world, accountsOnly());
  await controller.extract();
  let hasFailed = false;
  world.target.afterWrite = () => {
    if (!hasFailed) {
      hasFailed = true;
      throw new FakeNetworkError('socket hang up');
    }
  };
  await approveAndLoad(controller);
  expect(ledgerRows(world).every(({ state }) => state === 'unknown')).toBe(true);
  return { world, controller, lostIds: sourceIds(world) };
}

/** The account was updated, and nobody can tell from the answer */
async function loseUpdate() {
  const world = buildFlatWorld(1);
  const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
  const controller = await createController(world, accountsOnly(upsertByName));
  await controller.extract();
  await approveAndLoad(controller);
  const [sourceId] = sourceIds(world);
  await world.ledger.updateRecords([{ sourceId, patch: { state: 'unknown', candidateTargetIds: [existing] } }]);
  return { world, controller, sourceId, getIndustry: () => world.target.table('Account').get(existing)?.Industry };
}

describe('a lost insert that was skipped', () => {
  it('is still known as one that may exist, in the results and before an undo', async () => {
    const { world, controller, lostIds } = await loseInsert();
    await controller.decide(lostIds, { kind: 'skip' });
    expect(world.ledger.run).toMatchObject({ phase: 'loaded', skippedOutcomes: 3 });
    expect(await controller.mayHaveWritten()).toBe(true);
    expect(await controller.canStillWrite()).toBe(false);
    const { lost, open } = await controller.getOwnDecisions();
    expect(lost).toMatchObject({ count: 3, rows: [{ candidateTargetIds: [expect.any(String)] }, {}, {}] });
    expect(open.count).toBe(0);
    const results: { errorCode: string; errorMessage: string; notes: string }[] = [];
    await controller.iterateResults(async (rows) => void results.push(...rows));
    const [{ Id }] = accounts(world);
    expect(results[0]).toMatchObject({ errorCode: 'UNKNOWN_OUTCOME', notes: `Possible match: ${Id}` });
    expect(results[0].errorMessage).toBe('Response lost: this record may have been created. You skipped it.');

    const plan = await controller.previewUndo();
    expect(plan).toMatchObject({ deletes: 0, unknown: 0, skippedOutcomes: { count: 3 } });
    expect(plan.skippedOutcomes.examples[0]).toMatchObject({ sobject: 'Account', name: 'Acme 0', candidateTargetIds: [Id] });
    // Nothing to take back, so the migration is not ended by it
    await controller.undo();
    expect(world.ledger.run.phase).toBe('loaded');
    expect(accounts(world)).toHaveLength(3);
  });

  it('can still be confirmed, and is only deleted then', async () => {
    const { world, controller, lostIds } = await loseInsert();
    await controller.decide(lostIds, { kind: 'skip' });
    expect(await controller.chooseAgain(lostIds.slice(0, 2))).toBe(2);
    expect(ledgerRows(world).map(({ state }) => state)).toEqual(['unknown', 'unknown', 'skipped']);
    expect(world.ledger.run.skippedOutcomes).toBe(1);
    expect(await controller.acceptSuggestedTargets(lostIds.slice(0, 2))).toBe(2);
    await controller.undo();
    expect(accounts(world).map(({ Name }) => Name)).toEqual(['Acme 2']);
    expect(world.ledger.run).toMatchObject({ phase: 'undone', skippedOutcomes: 1 });
    // Also after the undo is over
    await controller.chooseAgain([lostIds[2]]);
    expect(world.ledger.run.phase).toBe('undoing');
    await controller.acceptSuggestedTargets([lostIds[2]]);
    await controller.undo();
    expect(accounts(world)).toHaveLength(0);
    expect(world.ledger.run).toMatchObject({ phase: 'undone', skippedOutcomes: 0 });
  });

  it('is not asked about again during an undo when nothing shows that the migration created it', async () => {
    const { world, controller, lostIds } = await loseInsert(buildFlatWorld(1));
    expect(ledgerRows(world)[0].insertedCandidateIds).toEqual([]);
    await controller.undo();
    await controller.decide(lostIds, { kind: 'skip' });
    expect(world.ledger.run).toMatchObject({ phase: 'undone', skippedOutcomes: 1 });
    expect((await controller.getOwnDecisions()).lost.count).toBe(1);
    await expect(controller.chooseAgain(lostIds)).rejects.toThrow('being undone');
    expect(world.ledger.run.phase).toBe('undone');
    expect(accounts(world)).toHaveLength(1);
  });

  it('is recognised in a migration that was stored without the reason', async () => {
    const { world, controller, lostIds } = await loseInsert();
    await controller.decide(lostIds, { kind: 'skip' });
    await world.ledger.updateRecords(
      lostIds.map((sourceId) => ({ sourceId, patch: { error: undefined, skippedOutcome: undefined, question: undefined } })),
    );
    expect((await controller.getOwnDecisions()).lost.count).toBe(3);
    await controller.chooseAgain(lostIds);
    expect(ledgerRows(world).map(({ state }) => state)).toEqual(['unknown', 'unknown', 'unknown']);
  });
});

describe('a lost update that was skipped', () => {
  it('is restored by undo', async () => {
    const { world, controller, sourceId, getIndustry } = await loseUpdate();
    await controller.decide([sourceId], { kind: 'skip' });
    expect(await controller.mayHaveWritten()).toBe(true);
    // Looking changes nothing
    expect(await controller.previewUndo()).toMatchObject({ restores: 1, skippedOutcomes: { count: 0 } });
    expect(ledgerRows(world)[0].state).toBe('skipped');
    expect((await controller.getOwnDecisions()).lost.count).toBe(1);
    await controller.undo();
    expect(getIndustry()).toBe('Old');
    expect(world.ledger.run).toMatchObject({ phase: 'undone', skippedOutcomes: 0 });
  });

  it('is kept when somebody changed it since', async () => {
    const { world, controller, sourceId, getIndustry } = await loseUpdate();
    await controller.decide([sourceId], { kind: 'skip' });
    Object.assign(accounts(world)[0], { Industry: 'Theirs', LastModifiedById: '005tgt000000099AAA' });
    expect(await controller.previewUndo()).toMatchObject({ restores: 1, restoresEditedSince: 1 });
    await controller.undo();
    expect(getIndustry()).toBe('Theirs');
    expect(ledgerRows(world)[0].state).toBe('undoFailed');
  });
});
