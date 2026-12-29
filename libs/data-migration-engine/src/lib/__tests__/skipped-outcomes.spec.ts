import { getPossibleMatches } from '../own-decisions';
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

describe('a record that may have been written, and came back to the user another way', () => {
  /** A lost insert that was matched to a record nobody can see by the time it is written */
  async function hideMatch() {
    const { world, controller, lostIds } = await loseInsert(buildFlatWorld(2));
    const [hiddenId] = world.target.seed('Account', [{ Name: 'Other' }]);
    await controller.decide(lostIds.slice(0, 1), { kind: 'link', targetId: hiddenId });
    world.target.canViewAllData = false;
    world.target.isHidden = (sobject, { Name }) => sobject === 'Account' && Name === 'Other';
    await approveAndLoad(controller);
    expect(ledgerRows(world)[0]).toMatchObject({ state: 'needsDecision', error: { code: 'TARGET_NOT_VISIBLE' } });
    return { world, controller, sourceId: lostIds[0] };
  }

  /** The account was updated, and Salesforce did not say so */
  async function updateWithoutResult() {
    const world = buildFlatWorld(1);
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const controller = await createController(world, accountsOnly({ ...upsertByName, onAmbiguous: 'ask' }));
    await controller.extract();
    world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Second' }]);
    await controller.preview();
    const [sourceId] = sourceIds(world);
    await controller.decide([sourceId], { kind: 'target', targetId: existing });
    const collections = world.target.collections.bind(world.target);
    world.target.collections = async (op, sobject, records) => {
      const results = await collections(op, sobject, records);
      return op === 'update' ? [] : results;
    };
    await approveAndLoad(controller);
    world.target.collections = collections;
    expect(ledgerRows(world)[0]).toMatchObject({ state: 'failed', error: { code: 'NO_RESULT' } });
    return { world, controller, sourceId, existing, getIndustry: () => world.target.table('Account').get(existing)?.Industry };
  }

  it('is still a lost insert when its match is hidden and it is skipped', async () => {
    const { world, controller, sourceId } = await hideMatch();
    await controller.decide([sourceId], { kind: 'skip' });
    expect(ledgerRows(world)[0]).toMatchObject({ state: 'skipped', skippedOutcome: 'skipped', error: { code: 'UNKNOWN_OUTCOME' } });
    expect(world.ledger.run.skippedOutcomes).toBe(1);
    expect((await controller.getOwnDecisions()).lost.count).toBe(1);
    // What became of a lost request is about this migration only
    expect(Array.from(world.idMap.log.values()).filter(({ kind }) => kind === 'skipped')).toEqual([]);
    await controller.chooseAgain([sourceId]);
    expect(ledgerRows(world)[0].state).toBe('unknown');
    expect(world.ledger.run.skippedOutcomes).toBe(0);
  });

  it('is still a lost insert after another decision', async () => {
    const { world, controller, sourceId } = await hideMatch();
    await controller.decide([sourceId], { kind: 'create' });
    expect(await controller.getOwnDecisions()).toMatchObject({ lost: { count: 1 }, open: { count: 0 } });
    await controller.chooseAgain([sourceId]);
    expect(ledgerRows(world)[0].state).toBe('unknown');
  });

  it('is asked about as a lost update, and restored by undo when it is skipped', async () => {
    const { world, controller, sourceId, existing, getIndustry } = await updateWithoutResult();
    expect(await controller.getOwnDecisions()).toMatchObject({ lost: { count: 1 }, open: { count: 0 } });
    await controller.chooseAgain([sourceId]);
    expect(ledgerRows(world)[0]).toMatchObject({
      state: 'unknown',
      targetId: existing,
      candidateTargetIds: [existing],
      error: { code: 'UNKNOWN_OUTCOME', message: expect.stringContaining('may have been updated') },
    });
    await controller.decide([sourceId], { kind: 'skip' });
    expect(world.ledger.run.skippedOutcomes).toBe(1);
    expect((await controller.getOwnDecisions()).lost).toMatchObject({ count: 1, updates: 1 });
    await controller.chooseAgain([sourceId]);
    expect(ledgerRows(world)[0].state).toBe('unknown');
    await controller.decide([sourceId], { kind: 'skip' });
    expect(getIndustry()).not.toBe('Old');
    await controller.undo();
    expect(getIndustry()).toBe('Old');
    expect(world.ledger.run).toMatchObject({ phase: 'undone', skippedOutcomes: 0 });
  });

  it('is not made of a created record that undo leaves alone', async () => {
    const { world, controller, lostIds } = await loseInsert(buildFlatWorld(2));
    await controller.acceptSuggestedTargets(lostIds);
    await world.ledger.updateRecords([{ sourceId: lostIds[0], patch: { state: 'undoFailed', error: { code: 'X', message: 'Kept' } } }]);
    await world.ledger.patchRun({ phase: 'undoing' });
    await controller.decide(lostIds.slice(0, 1), { kind: 'skip' });
    expect(ledgerRows(world)[0]).toMatchObject({ state: 'skipped', error: { code: 'X' } });
    expect(ledgerRows(world)[0].skippedOutcome).toBeUndefined();
  });
});

describe('an undo that stops before a skipped update was restored', () => {
  it('is not over once the last question is answered', async () => {
    const { world, controller, sourceId, getIndustry } = await loseUpdate();
    await controller.decide([sourceId], { kind: 'skip' });
    const [row] = ledgerRows(world);
    await world.ledger.putRecords([
      {
        ...row,
        sourceId: '001src0000000zzAAA',
        state: 'unknown',
        action: 'insert',
        targetId: null,
        beforeImages: undefined,
        decision: undefined,
        decisionIsOutcome: undefined,
        skippedOutcome: undefined,
      },
    ]);
    await world.ledger.patchRun({ phase: 'undoing', status: 'paused' });
    await controller.decide(['001src0000000zzAAA'], { kind: 'skip' });
    expect(world.ledger.run.phase).toBe('undoing');
    await controller.undo();
    expect(getIndustry()).toBe('Old');
    expect(world.ledger.run.phase).toBe('undone');
  });
});

describe('the stored number of skipped records that may exist', () => {
  it.each([
    ['is missing', undefined],
    ['is out of date', 7],
  ])('is counted again on open when it %s', async (_, skippedOutcomes) => {
    const { world, controller, lostIds } = await loseInsert();
    await controller.decide(lostIds, { kind: 'skip' });
    await world.ledger.patchRun({ skippedOutcomes });
    await createController(world, accountsOnly());
    expect(world.ledger.run.skippedOutcomes).toBe(3);
  });

  it('is counted again when undo stops', async () => {
    const { world, controller, sourceId, getIndustry } = await loseUpdate();
    await controller.decide([sourceId], { kind: 'skip' });
    expect(world.ledger.run.skippedOutcomes).toBe(1);
    const updateRecords = world.ledger.updateRecords.bind(world.ledger);
    world.ledger.updateRecords = async (changes) => {
      await updateRecords(changes);
      if (changes.some(({ patch }) => patch.state === 'undone')) {
        throw new Error('Out of space');
      }
    };
    await expect(controller.undo()).rejects.toThrow('Out of space');
    expect(getIndustry()).toBe('Old');
    expect(world.ledger.run).toMatchObject({ status: 'failed', message: 'Out of space', skippedOutcomes: 0 });
  });
});

describe('a lost insert that was decided about', () => {
  /** Salesforce refuses the next update or insert */
  function refuseOnce(world: World, message = 'Refused') {
    const collections = world.target.collections.bind(world.target);
    world.target.collections = async (_op, _sobject, records) => {
      world.target.collections = collections;
      return records.map(() => ({ id: null, success: false, errors: [{ code: 'FIELD_CUSTOM_VALIDATION_EXCEPTION', message }] }));
    };
  }

  it('is still counted and listed when inserting it again is refused, also after undo', async () => {
    const { world, controller, lostIds } = await loseInsert();
    await controller.acceptSuggestedTargets(lostIds.slice(0, 2));
    await controller.decide(lostIds.slice(2), { kind: 'create' });
    expect(world.ledger.run.skippedOutcomes).toBe(1);
    refuseOnce(world);
    await approveAndLoad(controller);
    expect(ledgerRows(world)[2]).toMatchObject({ state: 'failed', error: { message: 'Refused' } });
    expect(world.ledger.run.skippedOutcomes).toBe(1);
    const [created] = accounts(world).filter(({ Name }) => Name === 'Acme 2');
    const notes: string[] = [];
    await controller.iterateResults(async (rows) => void notes.push(...rows.map((row) => row.notes)));
    expect(notes[2]).toBe(`Response lost: this record may have been created.; Possible match: ${created.Id}`);
    expect((await controller.previewUndo()).skippedOutcomes).toMatchObject({
      count: 1,
      updates: 0,
      examples: [{ name: 'Acme 2', candidateTargetIds: [created.Id] }],
    });
    await controller.undo();
    expect(accounts(world)).toHaveLength(1);
    expect(world.ledger.run).toMatchObject({ phase: 'undone', skippedOutcomes: 1 });
    // It can still be confirmed, and is deleted then
    await controller.chooseAgain(lostIds.slice(2));
    await controller.acceptSuggestedTargets(lostIds.slice(2));
    await controller.undo();
    expect(accounts(world)).toHaveLength(0);
    expect(world.ledger.run).toMatchObject({ phase: 'undone', skippedOutcomes: 0 });
  });

  it('stays visible after it was inserted a second time, because undo only knows the second record', async () => {
    const { world, controller, lostIds } = await loseInsert(buildFlatWorld(2));
    await controller.acceptSuggestedTargets(lostIds.slice(0, 1));
    await controller.decide(lostIds.slice(1), { kind: 'create' });
    await approveAndLoad(controller);
    expect(ledgerRows(world)[1].state).toBe('created');
    expect((await controller.getOwnDecisions()).lost).toMatchObject({ count: 1, rows: [{ sourceId: lostIds[1] }] });
    await expect(controller.chooseAgain(lostIds.slice(1))).rejects.toThrow('in the meantime');
    await controller.undo();
    expect(accounts(world).map(({ Name }) => Name)).toEqual(['Acme 1']);
    expect(world.ledger.run).toMatchObject({ phase: 'undone', skippedOutcomes: 1 });
  });

  it('is a lost insert again after matching it to another record was refused', async () => {
    const { world, controller, lostIds } = await loseInsert(buildFlatWorld(2));
    const [other] = world.target.seed('Account', [{ Name: 'Other', Industry: 'Old' }]);
    await controller.decide(lostIds.slice(0, 1), { kind: 'target', targetId: other });
    refuseOnce(world);
    await approveAndLoad(controller);
    expect(ledgerRows(world)[0]).toMatchObject({ state: 'failed', action: 'update' });
    await controller.chooseAgain(lostIds.slice(0, 1));
    expect(ledgerRows(world)[0]).toMatchObject({ state: 'unknown', action: 'insert', targetId: null });
    await controller.decide(lostIds.slice(0, 1), { kind: 'skip' });
    expect(ledgerRows(world)[0].error?.message).toBe('Response lost: this record may have been created. You skipped it.');
    await controller.chooseAgain(lostIds.slice(0, 1));
    await controller.decide(lostIds.slice(0, 1), { kind: 'create' });
    await controller.chooseAgain(lostIds.slice(0, 1));
    await controller.acceptSuggestedTargets(lostIds);
    expect(ledgerRows(world).map(({ state }) => state)).toEqual(['created', 'created']);
    await controller.undo();
    expect(accounts(world).map(({ Name }) => Name)).toEqual(['Other']);
    expect(world.ledger.run).toMatchObject({ phase: 'undone', skippedOutcomes: 0 });
  });

  it('counts the first one when the second request was lost as well and only that one is confirmed', async () => {
    const { world, controller, lostIds } = await loseInsert(buildFlatWorld(2));
    await controller.decide(lostIds, { kind: 'create' });
    let hasFailed = false;
    world.target.afterWrite = () => {
      if (!hasFailed) {
        hasFailed = true;
        throw new FakeNetworkError('socket hang up');
      }
    };
    await approveAndLoad(controller);
    expect(accounts(world)).toHaveLength(4);
    expect(ledgerRows(world).map(({ state }) => state)).toEqual(['unknown', 'unknown']);
    // Two of each look alike, so the engine cannot tell the requests apart here. As if it could tell the second one:
    for (const { sourceId, candidateTargetIds = [] } of ledgerRows(world)) {
      const targetId = candidateTargetIds[1];
      await world.ledger.updateRecords([{ sourceId, patch: { insertedCandidateIds: [targetId] } }]);
      await controller.decide([sourceId], { kind: 'link', targetId });
    }
    expect(ledgerRows(world).map(({ state }) => state)).toEqual(['created', 'created']);
    expect(world.ledger.run.skippedOutcomes).toBe(2);
    await controller.undo();
    expect(accounts(world)).toHaveLength(2);
    expect(world.ledger.run).toMatchObject({ phase: 'undone', skippedOutcomes: 2 });
  });

  it.each(['response lost', 'no result'])(
    'keeps the possible matches of the first request when the second one is lost too (%s)',
    async (kind) => {
      const { world, controller, lostIds } = await loseInsert(buildFlatWorld(2));
      const known = ledgerRows(world).map(({ candidateTargetIds }) => candidateTargetIds?.[0]);
      const proven = ledgerRows(world).map(({ insertedCandidateIds }) => insertedCandidateIds);
      expect(known).toEqual(accounts(world).map(({ Id }) => Id));
      await new Promise((resolve) => setTimeout(resolve, 5));
      await controller.decide(lostIds, { kind: 'create' });
      const collections = world.target.collections.bind(world.target);
      world.target.collections = async (...request) => {
        world.target.collections = collections;
        await collections(...request);
        if (kind === 'response lost') {
          // As if the first ones had been created long before
          const queryPages = world.target.queryPages.bind(world.target);
          world.target.queryPages = async (soql: string, onPage: Parameters<typeof queryPages>[1]) =>
            queryPages(soql, async (records) =>
              onPage(soql.includes('CreatedById =') ? records.filter(({ Id }) => !known.includes(Id)) : records),
            );
          throw new FakeNetworkError('socket hang up');
        }
        return [];
      };
      await approveAndLoad(controller);
      const second = accounts(world).slice(2);
      const expected = known.map((id, i) => [id, ...(kind === 'response lost' ? [second[i].Id] : [])]);
      expect(ledgerRows(world).map(({ state, lostInserts }) => [state, lostInserts])).toEqual([
        ['unknown', 2],
        ['unknown', 2],
      ]);
      expect(ledgerRows(world).map(({ candidateTargetIds }) => candidateTargetIds)).toEqual(expected);
      ledgerRows(world).forEach(({ insertedCandidateIds }, i) =>
        expect(insertedCandidateIds).toEqual(expect.arrayContaining(proven[i] ?? [])),
      );
      await controller.decide(lostIds, { kind: 'skip' });
      const { lost } = await controller.getOwnDecisions();
      expect(lost.rows.map(getPossibleMatches)).toEqual(expected);
      expect((await controller.previewUndo()).skippedOutcomes.examples.map(({ candidateTargetIds }) => candidateTargetIds)).toEqual(
        expected,
      );
    },
  );

  it('is told apart in the plan of the undo when it can no longer be matched', async () => {
    const { world, controller, lostIds } = await loseInsert(buildFlatWorld(2));
    await controller.decide([lostIds[0]], { kind: 'skip' });
    await controller.decide([lostIds[1]], { kind: 'create' });
    await approveAndLoad(controller);
    const getOutcomes = async () => (await controller.previewUndo()).skippedOutcomes;
    expect(await getOutcomes()).toMatchObject({
      count: 2,
      secondRecords: 1,
      examples: [{ isSecondRecord: false }, { isSecondRecord: true, candidateTargetIds: [accounts(world)[1].Id] }],
    });
    await controller.undo();
    expect(await getOutcomes()).toMatchObject({ count: 2, secondRecords: 1 });
  });

  it('keeps the parent it may point at, which a refused update does not', async () => {
    const world = buildFlatWorld(2);
    world.target.seed('Contact', [{ LastName: 'Lead 0', Email: 'lead0@example.com' }]);
    const recipe = buildRecipe({
      objects: { Contact: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Email'] }] } },
    });
    const controller = await createController(world, recipe);
    await controller.extract();
    const collections = world.target.collections.bind(world.target);
    world.target.collections = async (op, sobject, records) => {
      if (sobject === 'Contact' && op === 'update') {
        return records.map(() => ({ id: null, success: false, errors: [{ code: 'FIELD_CUSTOM_VALIDATION_EXCEPTION', message: 'No' }] }));
      }
      return collections(op, sobject, records);
    };
    await approveAndLoad(controller);
    const [failed] = ledgerRows(world, 'Contact').filter(({ state }) => state === 'failed');
    expect(failed).toMatchObject({ name: 'Lead 0', action: 'update' });
    expect(await controller.previewUndo()).toMatchObject({ heldBack: 0 });
    // As if it was a lost insert that was asked about again since, of which the contact in the target is the outcome
    const [contact] = world.target.rows('Contact').filter(({ LastName }) => LastName === 'Lead 0');
    contact.AccountId = accounts(world)[0].Id;
    const { sourceId } = failed;
    const asLostInsert = { targetId: null, lostInserts: 1, candidateTargetIds: [], question: { candidateTargetIds: [contact.Id] } };
    await world.ledger.updateRecords([{ sourceId, patch: asLostInsert }]);
    expect(await controller.previewUndo()).toMatchObject({ heldBackWithOverwrite: 1, skippedOutcomes: { count: 1 } });
    contact.AccountId = null;
    await controller.undo();
    expect(world.ledger.run.phase).toBe('undone');
    expect(accounts(world)).toHaveLength(0);
  });
});
