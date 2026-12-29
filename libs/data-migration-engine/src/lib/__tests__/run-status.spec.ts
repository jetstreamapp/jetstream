import { CHANGED_MEANWHILE_CODE } from '../batches';
import { FakeNetworkError } from './fake-org';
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

describe('whether anything can still be written', () => {
  const upsertByName = { writeMode: 'upsert' as const, matchKeys: [{ kind: 'fields' as const, fields: ['Name'] }] };

  it('is over once every lost record is confirmed', async () => {
    const world = buildWorld();
    world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
    const controller = await extracted(world, accountsOnly());
    let hasFailed = false;
    world.target.afterWrite = () => {
      if (!hasFailed) {
        hasFailed = true;
        throw new FakeNetworkError('socket hang up');
      }
    };
    await approveAndLoad(controller);
    expect(ledgerRows(world).map(({ state }) => state)).toEqual(['unknown', 'unknown', 'unknown']);
    await controller.acceptSuggestedTargets(ledgerRows(world).map(({ sourceId }) => sourceId));
    expect(world.ledger.run).toMatchObject({ phase: 'loaded', needsReview: true });
    expect(await controller.canStillWrite()).toBe(false);
  });

  it.each(['pending', 'failed', 'blocked'] as const)('counts a record that is %s', async (state) => {
    const world = buildWorld();
    const controller = await extracted(world, accountsOnly());
    await approveAndLoad(controller);
    expect(await controller.canStillWrite()).toBe(false);
    await world.ledger.updateRecords([{ sourceId: world.ids.accounts[0], patch: { state } }]);
    expect(await controller.canStillWrite()).toBe(true);
  });

  it('counts a load that stopped before its last step', async () => {
    const world = buildWorld();
    const controller = await extracted(world, accountsOnly());
    await approveAndLoad(controller);
    await world.ledger.patchRun({ phase: 'loading' });
    expect(await controller.canStillWrite()).toBe(true);
  });

  it('counts a lookup that was not set, unless it never will be', async () => {
    const world = buildWorld();
    const controller = await extracted(world, accountsOnly());
    await approveAndLoad(controller);
    const [sourceId] = world.ids.accounts;
    await world.ledger.updateRecords([{ sourceId, patch: { pendingPatch: ['ParentId'] } }]);
    expect(await controller.canStillWrite()).toBe(true);
    await world.ledger.updateRecords([{ sourceId, patch: { patchError: { code: CHANGED_MEANWHILE_CODE, message: 'Changed' } } }]);
    expect(await controller.canStillWrite()).toBe(false);
  });

  it('counts skipped records that other match settings put back in line', async () => {
    const world = buildWorld();
    const recipe = accountsOnly();
    const controller = await extracted(world, { ...recipe, objects: { Account: { ...upsertByName, writeMode: 'update' } } });
    await approveAndLoad(controller);
    expect(ledgerRows(world).map(({ state }) => state)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(await controller.canStillWrite()).toBe(false);
    const { recipe: changedRecipe } = await world.ledger.updateRecipe((current) => ({
      ...current,
      objects: { Account: { ...current.objects.Account, ...upsertByName } },
    }));
    const changed = await createController(world, changedRecipe);
    expect(await changed.canStillWrite()).toBe(true);
  });

  it('counts records that wait for a decision once other match settings may settle it', async () => {
    const world = buildWorld();
    world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const recipe = { ...accountsOnly(), objects: { Account: { ...upsertByName, onAmbiguous: 'ask' as const } } };
    world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
    const controller = await extracted(world, recipe);
    await approveAndLoad(controller);
    expect(ledgerRows(world).map(({ state }) => state)).toEqual(['needsDecision', 'created', 'created']);
    expect(await controller.canStillWrite()).toBe(false);
    const { recipe: changedRecipe } = await world.ledger.updateRecipe((current) => ({
      ...current,
      objects: { Account: { ...current.objects.Account, onAmbiguous: 'oldest' } },
    }));
    const changed = await createController(world, changedRecipe);
    expect(await changed.canStillWrite()).toBe(true);
    await approveAndLoad(changed);
    expect(ledgerRows(world)[0].state).toBe('updated');
    expect(await changed.canStillWrite()).toBe(false);
  });
});

describe('a lost insert that is confirmed while the migration is undone', () => {
  /** The contacts were created without an answer, and undo was started before anybody decided about them */
  async function startUndo() {
    const world = buildWorld();
    const controller = await extracted(world);
    let hasFailed = false;
    world.target.afterWrite = (op, sobject) => {
      if (!hasFailed && op === 'insert' && sobject === 'Contact') {
        hasFailed = true;
        throw new FakeNetworkError('socket hang up');
      }
    };
    await approveAndLoad(controller);
    await controller.undo();
    const lost = ledgerRows(world, 'Contact');
    expect(lost.map(({ state }) => state)).toEqual(lost.map(() => 'unknown'));
    expect(world.ledger.run.phase).toBe('undoing');
    return { world, controller, lost, lostIds: lost.map(({ sourceId }) => sourceId) };
  }

  it('is deleted when the undo goes on, with the records it held back', async () => {
    const { world, controller, lostIds } = await startUndo();
    expect(world.target.rows('Account')).toHaveLength(3);
    expect(await controller.acceptSuggestedTargets(lostIds)).toBe(lostIds.length);
    expect(world.ledger.run.phase).toBe('undoing');
    expect((await controller.previewUndo()).confirmedInserts.size).toBe(lostIds.length);
    await controller.undo();
    expect(world.target.rows('Contact')).toHaveLength(0);
    expect(world.target.rows('Account')).toHaveLength(0);
    expect(world.ledger.run.phase).toBe('undone');
  });

  it('never leads to a load', async () => {
    const { world, controller, lostIds } = await startUndo();
    await controller.acceptSuggestedTargets(lostIds);
    expect(ledgerRows(world).filter(({ state }) => state === 'pending')).toEqual([]);
    const inserted = world.target.rows('Contact').length;
    await expect(controller.load()).rejects.toThrow();
    await expect(controller.retry()).rejects.toThrow();
    expect(world.target.rows('Contact')).toHaveLength(inserted);
    expect(world.ledger.run.phase).toBe('undoing');
  });

  it('is refused for any other record, and then nothing is stored', async () => {
    const { world, controller, lost, lostIds } = await startUndo();
    const [other] = world.target.seed('Contact', [{ LastName: 'Somebody else' }]);
    await world.ledger.updateRecords([{ sourceId: lostIds[1], patch: { insertedCandidateIds: [] } }]);
    const refused = 'being undone';
    await expect(controller.decide([lostIds[0]], { kind: 'link', targetId: other })).rejects.toThrow(refused);
    await expect(controller.decide([lostIds[0]], { kind: 'create' })).rejects.toThrow(refused);
    await expect(controller.acceptSuggestedTargets(lostIds)).rejects.toThrow(refused);
    const [targetId] = lost[0].candidateTargetIds ?? [];
    await world.ledger.updateRecords([{ sourceId: lostIds[0], patch: { action: 'update' } }]);
    await expect(controller.decide([lostIds[0]], { kind: 'target', targetId })).rejects.toThrow(refused);
    expect(ledgerRows(world, 'Contact').every(({ state }) => state === 'unknown')).toBe(true);
  });
});

describe('matching several records at once', () => {
  it('stores all of the matches or none', async () => {
    const world = buildWorld();
    const [first, second] = world.target.seed('Account', [{ Name: 'One' }, { Name: 'Two' }]);
    const controller = await extracted(world, accountsOnly());
    const [firstSource, secondSource] = world.ids.accounts;
    await world.ledger.updateRecords([firstSource, secondSource].map((sourceId) => ({ sourceId, patch: { state: 'needsDecision' } })));
    const wrongObject = '003000000000001AAA';
    await expect(
      controller.linkRecords([
        { sourceId: firstSource, targetId: first },
        { sourceId: secondSource, targetId: wrongObject },
      ]),
    ).rejects.toThrow('is not a Account record');
    expect([firstSource, secondSource].map((id) => world.ledger.records.get(id)?.state)).toEqual(['needsDecision', 'needsDecision']);
    await controller.linkRecords([
      { sourceId: firstSource, targetId: first },
      { sourceId: secondSource, targetId: second },
    ]);
    expect([firstSource, secondSource].map((id) => world.ledger.records.get(id)?.decision)).toEqual([
      { kind: 'link', targetId: first },
      { kind: 'link', targetId: second },
    ]);
  });
});
