import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, createController, ledgerRows } from './world';

async function extracted(world: World, recipe = buildRecipe()) {
  const controller = await createController(world, recipe);
  await controller.extract();
  return controller;
}

const accountsOnly = () =>
  buildRecipe({ roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }] });

describe('undo of a migration that wrote nothing', () => {
  it('changes nothing, so the migration can still be continued', async () => {
    const world = buildWorld();
    const controller = await extracted(world, accountsOnly());
    await world.ledger.patchRun({ phase: 'loading', status: 'failed', message: 'Session expired' });
    expect(await controller.mayHaveWritten()).toBe(false);
    await controller.undo();
    expect(world.ledger.run).toMatchObject({ phase: 'loading', status: 'failed', message: 'Session expired' });
    await approveAndLoad(controller);
    expect(world.target.rows('Account')).toHaveLength(3);
    expect(await controller.mayHaveWritten()).toBe(true);
    await controller.undo();
    expect(world.ledger.run.phase).toBe('undone');
  });

  it('changes nothing when it turns out that what was sent never arrived', async () => {
    const world = buildWorld();
    const controller = await extracted(world, accountsOnly());
    const [{ sourceId }] = ledgerRows(world);
    await world.ledger.patchRun({ phase: 'loading', status: 'paused' });
    await world.ledger.putBatch({
      ...({ id: 'b1', sobject: 'Account', api: 'collections', op: 'insert', purpose: 'load', state: 'sent' } as const),
      sentAt: Date.now() - 60 * 60 * 1000,
      sourceIds: [sourceId],
    });
    expect(await controller.mayHaveWritten()).toBe(true);
    await controller.undo();
    expect(await world.ledger.listBatches('sent')).toEqual([]);
    expect(world.ledger.records.get(sourceId)?.state).toBe('pending');
    expect(world.ledger.run).toMatchObject({ phase: 'loading', status: 'paused' });
  });

  it('stays possible for an update that was sent and has no recorded result', async () => {
    const world = buildWorld();
    const controller = await extracted(world, accountsOnly());
    const [{ sourceId }] = ledgerRows(world);
    await world.ledger.updateRecords([
      { sourceId, patch: { targetId: '001000000000001AAA', beforeImages: [{}] as never, state: 'failed', action: 'update' } },
    ]);
    expect(await controller.mayHaveWritten()).toBe(true);
  });
});

describe('a review after matching again failed', () => {
  it('leaves nothing of the failure behind once it is good', async () => {
    const world = buildWorld();
    const controller = await extracted(
      world,
      buildRecipe({ objects: { Account: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] } } }),
    );
    const describe = vi.spyOn(world.target, 'queryPages').mockRejectedValue(new Error('Service unavailable'));
    await expect(controller.resolve()).rejects.toThrow('Service unavailable');
    expect(world.ledger.run).toMatchObject({ phase: 'resolved', status: 'failed' });
    await expect(controller.preview()).rejects.toThrow();
    expect(world.ledger.run.status).toBe('failed');
    describe.mockRestore();
    await controller.preview();
    expect(world.ledger.run).toMatchObject({ phase: 'resolved', status: 'idle' });
    expect(world.ledger.run.message).toBeUndefined();
  });

  it('keeps why a migration stopped writing', async () => {
    const world = buildWorld();
    const controller = await extracted(world);
    await world.ledger.patchRun({ phase: 'loading', status: 'failed', message: 'Session expired' });
    await controller.preview();
    expect(world.ledger.run).toMatchObject({ phase: 'loading', status: 'failed', message: 'Session expired' });
  });
});

describe('blocked records in the errors', () => {
  it('are told apart by whether a retry can change them', async () => {
    const world = buildWorld();
    const controller = await extracted(world);
    let hasFailed = false;
    world.target.afterWrite = (operation) => {
      if (!hasFailed && operation === 'insert') {
        hasFailed = true;
        throw Object.assign(new Error('terminated'), { status: 400 });
      }
    };
    await approveAndLoad(controller);
    expect(ledgerRows(world, 'Account').map(({ state }) => state)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(ledgerRows(world, 'Detail__c').map(({ state }) => state)).toEqual(['blocked', 'blocked', 'blocked']);
    const countWaiting = async () =>
      (await controller.errorGroups())
        .filter(({ sobject }) => sobject === 'Detail__c')
        .reduce((total, { waitingCount = 0 }) => total + waitingCount, 0);
    expect(await countWaiting()).toBe(3);
    // Held back by a record that is held back itself, and by one that is tried again
    const [first, second, third] = ledgerRows(world, 'Detail__c');
    await world.ledger.updateRecords([
      { sourceId: first.sourceId, patch: { blockedBy: second.sourceId } },
      { sourceId: third.blockedBy as string, patch: { state: 'failed' } },
    ]);
    expect(await countWaiting()).toBe(2);
  });
});
