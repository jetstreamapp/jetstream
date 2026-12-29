import type { ChildRelationship } from '@jetstream/types';
import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import type { MigrationController } from '../controller';
import { toDisplayChange } from '../review';
import { parseServerDate } from '../server-clock';
import type { LedgerRun, MigrationRecipe, ObjectSettings } from '../types';
import { MigrationPausedError } from '../types';
import { getUndoCounts } from '../undo';
import type { FakeOrg } from './fake-org';
import { fakeDescribe, FakeNetworkError } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, byName, createController, ledgerRows } from './world';

const upsertByName: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] };

function accounts(options: Partial<MigrationRecipe['options']> = {}, settings = upsertByName) {
  return buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account: settings },
    options: options as MigrationRecipe['options'],
  });
}

/** Source accounts that are all the same but for their name, without lookups to each other */
function buildFlatWorld(accountCount: number) {
  const world = buildWorld(accountCount);
  world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
  return world;
}

async function extracted(world: World, recipe?: MigrationRecipe) {
  const controller = await createController(world, recipe);
  await controller.extract();
  return controller;
}

const getRun = async (controller: MigrationController): Promise<LedgerRun> => (await controller.summary()).run;
const account = (org: FakeOrg, id: string) => org.table('Account').get(id)!;

describe('a record that is edited between the comparison and the write', () => {
  function editSecondAfterFirst(world: World, first: string, second: string) {
    world.target.afterWrite = (op) => {
      if (op === 'update' && account(world.target, first).Industry === 'Energy' && account(world.target, second).Industry === 'Old') {
        account(world.target, second).Industry = 'Edited';
      }
    };
  }

  it.each([
    ['Collections', { batchSize: 1 }],
    ['the Bulk API', { bulkThreshold: 1, bulkBatchSize: 1 }],
  ])('is not written over with %s', async (_, options) => {
    const world = buildFlatWorld(2);
    const [first, second] = world.target.seed('Account', [
      { Name: 'Acme 0', Industry: 'Old' },
      { Name: 'Acme 1', Industry: 'Old' },
    ]);
    const controller = await extracted(world, accounts(options));
    editSecondAfterFirst(world, first, second);
    await expect(approveAndLoad(controller)).rejects.toThrow('1 Account record is no longer as reviewed');
    expect(account(world.target, first).Industry).toBe('Energy');
    expect(account(world.target, second).Industry).toBe('Edited');
    expect((await getRun(controller)).reviewDrift?.records).toMatchObject([
      { name: 'Acme 1', now: { changes: [{ field: 'Industry', from: 'Edited', to: 'Energy' }] } },
    ]);
    await approveAndLoad(controller);
    expect(account(world.target, second).Industry).toBe('Energy');
    await controller.undo();
    expect(account(world.target, second).Industry).toBe('Edited');
  });

  it('is not written over while the new records of its group are sent', async () => {
    const world = buildFlatWorld(3);
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 2', Industry: 'Old' }]);
    const controller = await extracted(world, accounts());
    world.target.beforeWrite = (op) => {
      if (op === 'insert' && account(world.target, existing).Industry === 'Old') {
        account(world.target, existing).Industry = 'Edited';
      }
    };
    // The update goes first, so there is no time in between
    await approveAndLoad(controller);
    expect(world.target.calls[0].op).toBe('update');
    expect(account(world.target, existing).Industry).toBe('Energy');
    await controller.undo();
    expect(account(world.target, existing).Industry).toBe('Old');
  });

  it('is restored to the edited value when nobody has to approve it', async () => {
    const world = buildFlatWorld(2);
    const [first, second] = world.target.seed('Account', [
      { Name: 'Acme 0', Industry: 'Old' },
      { Name: 'Acme 1', Industry: 'Old' },
    ]);
    const controller = await extracted(world, accounts({ batchSize: 1 }));
    editSecondAfterFirst(world, first, second);
    await controller.load();
    expect(account(world.target, second).Industry).toBe('Energy');
    await controller.undo();
    expect(account(world.target, first).Industry).toBe('Old');
    expect(account(world.target, second).Industry).toBe('Edited');
  });

  it('keeps a lookup somebody set on a new record before the run came to it', async () => {
    const world = buildWorld();
    const [elsewhere] = world.target.seed('Account', [{ Name: 'Elsewhere' }]);
    const controller = await extracted(world, accounts());
    world.target.afterWrite = (op) => {
      if (op === 'insert') {
        byName(world.target, 'Account', 'Name', 'Acme 0').ParentId = elsewhere;
        world.target.afterWrite = () => undefined;
      }
    };
    await expect(approveAndLoad(controller)).rejects.toThrow('1 Account record is no longer as reviewed');
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').ParentId).toBe(elsewhere);
    const parent = byName(world.target, 'Account', 'Name', 'Acme 2').Id;
    expect((await getRun(controller)).reviewDrift?.records).toMatchObject([
      { name: 'Acme 0', now: { changes: [{ field: 'ParentId', from: elsewhere, to: parent }] } },
    ]);
    await approveAndLoad(controller);
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').ParentId).toBe(parent);
  });
});

describe('records that differ from the review', () => {
  it('are held while the others are written, and reported once with the full count', async () => {
    const world = buildFlatWorld(450);
    const ids = world.target.seed(
      'Account',
      Array.from({ length: 450 }, (_, i) => ({ Name: `Acme ${i}`, Industry: 'Old' })),
    );
    // Not what this is about: this many records pause after the first batch by default
    const controller = await extracted(world, accounts({ canary: false }));
    const [{ reviewId }] = await controller.preview();
    const edited = [ids[5], ids[205], ids[449]];
    edited.forEach((id) => (account(world.target, id).Industry = 'Edited'));
    await expect(controller.load({ approvedReview: reviewId })).rejects.toThrow('3 Account records are no longer as reviewed');
    expect(await getRun(controller)).toMatchObject({ needsReview: true, status: 'paused', reviewDrift: { count: 3 } });
    expect(world.target.rows('Account').filter(({ Industry }) => Industry === 'Energy')).toHaveLength(447);
    expect(edited.map((id) => account(world.target, id).Industry)).toEqual(['Edited', 'Edited', 'Edited']);
    expect(await approveAndLoad(controller)).toMatchObject([{ update: 3, done: 447 }]);
    expect(await getRun(controller)).toMatchObject({ phase: 'loaded', status: 'done' });
  });

  it('keep the records that point at them waiting, and the objects after them', async () => {
    const world = buildWorld(3);
    const [parent, child, other] = world.ids.accounts;
    world.source.table('Account').get(parent)!.ParentId = null;
    world.source.table('Account').get(child)!.ParentId = parent;
    world.source.table('Account').get(other)!.ParentId = null;
    const controller = await extracted(world, buildRecipe({ objects: { Account: upsertByName } }));
    const [{ reviewId }] = await controller.preview();
    world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Mine' }]);
    await expect(controller.load({ approvedReview: reviewId })).rejects.toThrow('1 Account record is no longer as reviewed');
    expect(world.target.rows('Account').map(({ Name }) => Name)).toEqual(['Acme 0', 'Acme 2']);
    expect(world.ledger.records.get(child)?.state).toBe('pending');
    expect(world.target.rows('Contact')).toHaveLength(0);
    await approveAndLoad(controller);
    expect(await getRun(controller)).toMatchObject({ phase: 'loaded', status: 'done' });
    expect(byName(world.target, 'Account', 'Name', 'Acme 1').ParentId).toBe(byName(world.target, 'Account', 'Name', 'Acme 0').Id);
  });

  it('stop the object early when most records differ', async () => {
    const world = buildFlatWorld(600);
    const ids = world.target.seed(
      'Account',
      Array.from({ length: 600 }, (_, i) => ({ Name: `Acme ${i}`, Industry: 'Old' })),
    );
    const controller = await extracted(world, accounts());
    const [{ reviewId }] = await controller.preview();
    ids.slice(0, 150).forEach((id) => (account(world.target, id).Industry = 'Edited'));
    await expect(controller.load({ approvedReview: reviewId })).rejects.toThrow(MigrationPausedError);
    expect(world.target.calls).toHaveLength(0);
    expect((await getRun(controller)).reviewDrift).toMatchObject({ count: 150 });
  });
});

describe('what the review shows', () => {
  it('has the lookups of a new record that are filled in later', async () => {
    const world = buildWorld();
    const controller = await extracted(world);
    const [preview, contacts] = await controller.preview();
    const sample = preview.samples.insert.find(({ name }) => name === 'Acme 0');
    expect(sample?.changes).toContainEqual({ field: 'ParentId', from: null, to: 'The migrated record' });
    contacts.samples.insert.forEach(({ changes }) =>
      expect(changes.filter(({ field }) => field === 'AccountId')).toEqual([{ field: 'AccountId', from: null, to: 'The migrated record' }]),
    );
  });

  it('counts lookups that were rejected, and starting again sets them', async () => {
    const world = buildWorld();
    let reject = true;
    world.target.validate = (op, sobject) => (reject && op === 'update' && sobject === 'Account' ? { code: 'NOPE', message: 'No' } : null);
    const controller = await extracted(world, accounts());
    await approveAndLoad(controller);
    expect(await getRun(controller)).toMatchObject({ phase: 'loaded' });
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').ParentId ?? null).toBeNull();
    reject = false;
    expect(await approveAndLoad(controller)).toMatchObject([{ insert: 0, update: 0, done: 3, lookupUpdates: 2 }]);
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').ParentId).toBe(byName(world.target, 'Account', 'Name', 'Acme 2').Id);
  });

  it('shows the part where long values differ', () => {
    const text = 'x'.repeat(400);
    const { from, to } = toDisplayChange(`${text}old ending`, `${text}new ending`);
    expect(from).toContain('old ending');
    expect(to).toContain('new ending');
    expect(from!.length).toBeLessThan(300);
    expect(toDisplayChange(null, text).to).toMatch(/^x+…$/);
    expect(toDisplayChange('a', 'b')).toEqual({ from: 'a', to: 'b' });
  });

  it('says what a retry does with a record whose chosen target is gone', async () => {
    const world = buildFlatWorld(2);
    const [first, second] = world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const controller = await extracted(world, accounts());
    await approveAndLoad(controller);
    const waiting = ledgerRows(world).find(({ state }) => state === 'needsDecision')!;
    await controller.decide([waiting.sourceId], { kind: 'target', targetId: first });
    world.target.table('Account').delete(first);
    world.target.table('Account').delete(second);
    await controller.preview();
    await approveAndLoad(controller);
    expect(world.ledger.records.get(waiting.sourceId)).toMatchObject({ state: 'failed', error: { code: 'TARGET_NOT_FOUND' } });
    expect(await approveAndLoad(controller)).toMatchObject([{ insert: 1, blocked: 0 }]);
    expect(world.ledger.records.get(waiting.sourceId)?.state).toBe('created');
  });
});

describe('a Bulk API batch that failed', () => {
  const bulk = { bulkThreshold: 1, bulkBatchSize: 10 };

  it('keeps what was saved, and does not know about records without a result', async () => {
    const world = buildFlatWorld(3);
    const controller = await extracted(world, accounts(bulk));
    const { bulkResults } = world.target;
    world.target.bulkPoll = async () => ({ state: 'failed', message: 'Internal error', processed: 2 });
    world.target.bulkResults = async (ref) => (await bulkResults.call(world.target, ref)).slice(0, 2);
    await approveAndLoad(controller);
    expect(ledgerRows(world, 'Account').map(({ state }) => state)).toEqual(['created', 'created', 'unknown']);
    await controller.retry();
    expect(world.target.rows('Account')).toHaveLength(3);
  });

  it('keeps the old values of updates whose results are gone, so undo restores them', async () => {
    const world = buildFlatWorld(2);
    world.target.seed('Account', [
      { Name: 'Acme 0', Industry: 'Old' },
      { Name: 'Acme 1', Industry: 'Old' },
    ]);
    const controller = await extracted(world, accounts(bulk));
    world.target.bulkPoll = async () => ({ state: 'failed', processed: 2 });
    world.target.bulkResults = async () => {
      throw Object.assign(new Error('InvalidBatch : Records not found'), { status: 400, errorCode: 'InvalidBatch' });
    };
    await approveAndLoad(controller);
    expect(ledgerRows(world, 'Account').map(({ state }) => state)).toEqual(['failed', 'failed']);
    expect(world.target.rows('Account').map(({ Industry }) => Industry)).toEqual(['Energy', 'Energy']);
    await controller.undo();
    expect(world.target.rows('Account').map(({ Industry }) => Industry)).toEqual(['Old', 'Old']);
  });

  it('is looked at again later when its results cannot be read for now', async () => {
    const world = buildFlatWorld(2);
    const controller = await extracted(world, accounts(bulk));
    const { bulkResults } = world.target;
    world.target.bulkPoll = async () => ({ state: 'failed', processed: 2 });
    world.target.bulkResults = async () => {
      throw Object.assign(new Error('Unavailable'), { status: 503 });
    };
    await expect(approveAndLoad(controller)).rejects.toThrow('could not be read');
    world.target.bulkResults = bulkResults;
    await controller.load();
    expect(ledgerRows(world, 'Account').map(({ state }) => state)).toEqual(['created', 'created']);
    expect(world.target.rows('Account')).toHaveLength(2);
  });

  it.each(['failed', 'notProcessed'] as const)('can be sent again when it is %s without processing anything', async (state) => {
    const world = buildFlatWorld(2);
    const controller = await extracted(world, accounts(bulk));
    const { bulkPoll, bulkSubmit } = world.target;
    world.target.bulkSubmit = async (jobId) => ({ jobId, batchId: 'none' });
    world.target.bulkPoll = async () => ({ state, processed: 0 });
    await approveAndLoad(controller);
    expect(ledgerRows(world, 'Account').map((row) => row.error?.code)).toEqual(['BULK_BATCH_FAILED', 'BULK_BATCH_FAILED']);
    Object.assign(world.target, { bulkPoll, bulkSubmit });
    await controller.retry();
    expect(world.target.rows('Account')).toHaveLength(2);
  });
});

describe('dates of the org and of this device', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 5, 12) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([-30_000, 30_000, -3_600_000])('are told apart before the first pause, with %i ms between them', async (clockOffsetMs) => {
    const world = buildFlatWorld(4);
    world.target.clockOffsetMs = clockOffsetMs;
    const controller = await extracted(world, accounts({ canary: true, batchSize: 2 }));
    await expect(approveAndLoad(controller)).rejects.toThrow('first batch');
    expect(await controller.previewUndo()).toMatchObject({ deletes: 2, editedSince: 0 });
  });

  it('are not compared on a record from an earlier start', async () => {
    const world = buildFlatWorld(4);
    const controller = await extracted(world, accounts({ canary: true, batchSize: 2 }));
    await expect(approveAndLoad(controller)).rejects.toThrow('first batch');
    vi.setSystemTime(Date.now() + DAY_MS);
    world.target.validate = () => ({ code: 'NOPE', message: 'No' });
    await controller.load();
    const batches = await world.ledger.listBatches('settled');
    batches.forEach(({ sentAt, sentAtServerMs = NaN }) => expect(Math.abs(sentAtServerMs - sentAt)).toBeLessThan(5000));
  });

  it.each([true, false])('do not make an edit part of a Bulk batch that was looked at days later (end known: %s)', async (isEndKnown) => {
    const world = buildFlatWorld(2);
    const controller = await extracted(world, accounts({ bulkThreshold: 1, bulkBatchSize: 10 }));
    const completedAtServerMs = isEndKnown ? parseServerDate(new Date(Date.now() + 1000).toISOString()) : undefined;
    world.target.bulkPoll = async () => {
      throw Object.assign(new Error('Unavailable'), { status: 503 });
    };
    await expect(approveAndLoad(controller)).rejects.toThrow('could not be read');
    vi.setSystemTime(Date.now() + DAY_MS);
    byName(world.target, 'Account', 'Name', 'Acme 0').LastModifiedDate = new Date().toISOString();
    vi.setSystemTime(Date.now() + DAY_MS);
    world.target.bulkPoll = async () => ({ state: 'completed', completedAtServerMs });
    await controller.load();
    expect(await controller.previewUndo()).toMatchObject({ deletes: 2, editedSince: 1 });
  });
});

describe('when a Bulk batch was over', () => {
  const HOUR_MS = 60 * 60 * 1000;

  it('is not believed when it is before it was sent', async () => {
    const world = buildFlatWorld(2);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const controller = await extracted(world, accounts({ bulkThreshold: 1 }));
      vi.spyOn(world.target, 'bulkPoll').mockImplementation(async () => {
        // It took a while before the first record was saved
        vi.setSystemTime(Date.now() + HOUR_MS / 3);
        world.target.rows('Account').forEach((record) => (record.LastModifiedDate = new Date().toISOString()));
        return { state: 'completed', completedAtServerMs: parseServerDate('1957-01-01T00:00:00.000Z') };
      });
      await approveAndLoad(controller);
      expect(await controller.previewUndo()).toMatchObject({ deletes: 2, editedSince: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not believed when it is in the future', async () => {
    const completedAtServerMs = parseServerDate(new Date(Date.now() + 1000 * 24 * HOUR_MS).toISOString());
    const world = buildFlatWorld(2);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const controller = await extracted(world, accounts({ bulkThreshold: 1 }));
      const poll = vi.spyOn(world.target, 'bulkPoll').mockRejectedValueOnce(Object.assign(new Error('Unavailable'), { status: 503 }));
      await expect(approveAndLoad(controller)).rejects.toThrow('could not be read');
      vi.setSystemTime(Date.now() + 24 * HOUR_MS);
      byName(world.target, 'Account', 'Name', 'Acme 0').LastModifiedDate = new Date().toISOString();
      vi.setSystemTime(Date.now() + 24 * HOUR_MS);
      poll.mockResolvedValue({ state: 'completed', completedAtServerMs });
      await controller.load();
      expect(await controller.previewUndo()).toMatchObject({ deletes: 2, editedSince: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the pause after the first batch', () => {
  it('is not used up by a request that wrote nothing', async () => {
    const world = buildFlatWorld(4);
    const controller = await extracted(world, accounts({ canary: true, batchSize: 2 }));
    let calls = 0;
    world.target.beforeWrite = () => {
      if (++calls === 1) {
        throw Object.assign(new Error('Unavailable'), { status: 503 });
      }
    };
    world.target.validate = (_, __, { Name }) => (Name === 'Acme 3' ? { code: 'NOPE', message: 'No' } : null);
    await expect(approveAndLoad(controller)).rejects.toThrow('The first batch has been written: 1 saved, 1 rejected.');
    expect(world.target.rows('Account')).toHaveLength(1);
    expect((await getRun(controller)).canaryDone).toBe(true);
  });

  it('comes after the first batch of which something was saved', async () => {
    const world = buildFlatWorld(4);
    const controller = await extracted(world, accounts({ canary: true, batchSize: 2 }));
    world.target.validate = (_, __, { Name }) => (['Acme 0', 'Acme 1'].includes(Name) ? { code: 'NOPE', message: 'No' } : null);
    await expect(approveAndLoad(controller)).rejects.toThrow('The first batch has been written: 2 saved, 2 rejected.');
  });
});

function addChildRelationships(org: FakeOrg) {
  org.describes.forEach((parent) => {
    parent.childRelationships = Array.from(org.describes.values()).flatMap(({ name, fields }) =>
      fields
        .filter(({ type, referenceTo }) => type === 'reference' && referenceTo?.includes(parent.name))
        .map((field) => ({
          childSObject: name,
          field: field.name,
          cascadeDelete: !!field.cascadeDelete,
          deprecatedAndHidden: false,
          relationshipName: null,
        })),
    ) as ChildRelationship[];
  });
}

describe('undo and records the migration did not create', () => {
  /** The child relationships a describe would have */
  async function loaded(recipe?: MigrationRecipe) {
    const world = buildWorld();
    addChildRelationships(world.target);
    const controller = await extracted(world, recipe);
    await controller.load();
    return { world, controller, acme1: byName(world.target, 'Account', 'Name', 'Acme 1').Id as string };
  }

  it('keeps a record with a child somebody added, and what that record points at', async () => {
    const { world, controller, acme1 } = await loaded();
    const [mine] = world.target.seed('Contact', [{ LastName: 'Mine', AccountId: acme1 }]);
    const plan = await controller.previewUndo();
    expect(plan.others).toMatchObject({ deleted: 1, unlinked: 0, examples: [{ sobject: 'Contact', id: mine, parentId: acme1 }] });
    expect(plan.heldBack).toBeGreaterThan(0);
    await controller.undo({ confirmed: plan });
    expect(world.target.table('Contact').has(mine)).toBe(true);
    expect(world.target.table('Contact').get(mine)?.AccountId).toBe(acme1);
    // Acme 1 is a child of Acme 0, which is a child of Acme 2
    expect(world.target.rows('Account')).toHaveLength(3);
    expect(world.target.rows('Contact')).toHaveLength(1);
    expect((await getRun(controller)).phase).toBe('undoing');
    // Once the child is gone nothing holds the record any more
    world.target.table('Contact').delete(mine);
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
    expect((await getRun(controller)).phase).toBe('undone');
  });

  it('keeps a record a lookup of the migrated objects points at', async () => {
    const { world, controller, acme1 } = await loaded();
    const [mine] = world.target.seed('Case', [{ Subject: 'Mine', AccountId: acme1 }]);
    const plan = await controller.previewUndo();
    expect(plan.others).toMatchObject({ deleted: 0, unlinked: 1 });
    await controller.undo({ confirmed: plan });
    expect(world.target.table('Case').get(mine)?.AccountId).toBe(acme1);
  });

  it('deletes them when the user chose to, but only the ones they were shown', async () => {
    const { world, controller, acme1 } = await loaded();
    const [mine] = world.target.seed('Contact', [{ LastName: 'Mine', AccountId: acme1 }]);
    const plan = await controller.previewUndo();
    const [later] = world.target.seed('Contact', [{ LastName: 'Later', AccountId: acme1 }]);
    await expect(controller.undo({ confirmed: plan, overwriteChanges: true })).rejects.toThrow('confirm again');
    world.target.table('Contact').delete(later);
    // Added while the undo runs
    let added = '';
    world.target.beforeWrite = (op, sobject) => {
      if (op === 'delete' && sobject === 'Contact' && !added) {
        [added] = world.target.seed('Contact', [{ LastName: 'Added', AccountId: byName(world.target, 'Account', 'Name', 'Acme 2').Id }]);
      }
    };
    await controller.undo({ confirmed: plan, overwriteChanges: true });
    expect(world.target.table('Contact').has(mine)).toBe(false);
    expect(world.target.table('Contact').has(added)).toBe(true);
    expect(world.target.rows('Account').map(({ Name }) => Name)).toEqual(['Acme 2']);
  });

  it('notices a child that is added while the undo runs', async () => {
    const { world, controller, acme1 } = await loaded();
    let added = '';
    world.target.beforeWrite = (op, sobject) => {
      if (op === 'delete' && sobject === 'Contact' && !added) {
        [added] = world.target.seed('Contact', [{ LastName: 'Added', AccountId: acme1 }]);
      }
    };
    await controller.undo({ confirmed: await controller.previewUndo() });
    expect(world.target.table('Contact').get(added)?.AccountId).toBe(acme1);
  });

  it('does not count what this undo puts back itself', async () => {
    const world = buildWorld();
    addChildRelationships(world.target);
    world.target.seed('Contact', [{ LastName: 'Lead 1', Email: 'lead1@example.com' }]);
    const controller = await extracted(
      world,
      buildRecipe({ objects: { Contact: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Email'] }] } } }),
    );
    await controller.load();
    const plan = await controller.previewUndo();
    expect(plan).toMatchObject({ heldBack: 0, others: { deleted: 0, unlinked: 0 } });
    await controller.undo({ confirmed: plan });
    expect(world.target.rows('Account')).toHaveLength(0);
    expect(world.target.rows('Contact')).toHaveLength(1);
  });

  it('skips system objects, says which ones could not be checked, and stops when a check fails for now', async () => {
    const world = buildWorld();
    ['AccountShare', 'AccountHistory', 'AccountHistory2', 'Gone__c'].forEach((name, i) =>
      world.target.describes.set(
        name,
        fakeDescribe(name, `z0${i}`, [{ name: 'AccountId', type: 'reference', referenceTo: ['Account'], cascadeDelete: true }]),
      ),
    );
    ['AccountShare', 'AccountHistory', 'AccountHistory2', 'Gone__c'].forEach((name) => world.target.data.set(name, new Map()));
    addChildRelationships(world.target);
    const controller = await extracted(world);
    await controller.load();
    const queryPages = world.target.queryPages.bind(world.target);
    world.target.queryPages = async (soql, onPage) => {
      expect(soql).not.toMatch(/FROM Account(Share|History)/);
      if (/FROM Gone__c/.test(soql)) {
        throw Object.assign(new Error("sObject type 'Gone__c' is not supported."), { status: 400, errorCode: 'INVALID_TYPE' });
      }
      return queryPages(soql, onPage);
    };
    const plan = await controller.previewUndo();
    expect(plan.others.unchecked).toEqual(['Gone__c']);
    expect(plan.heldBack).toBe(0);

    world.target.queryPages = async (soql, onPage) => {
      if (/FROM Contact WHERE AccountId IN/.test(soql)) {
        throw Object.assign(new Error('Service unavailable'), { status: 503 });
      }
      return queryPages(soql, onPage);
    };
    const calls = world.target.calls.length;
    await expect(controller.undo()).rejects.toThrow('Service unavailable');
    expect(world.target.calls.slice(calls).filter(({ op, sobject }) => op === 'delete' && sobject === 'Account')).toEqual([]);
    world.target.queryPages = queryPages;
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  it('does not search objects in which nothing changed since the run began', async () => {
    const world = buildWorld();
    addChildRelationships(world.target);
    const controller = await extracted(world, accounts());
    await controller.load();
    world.target.queries = [];
    await controller.previewUndo();
    expect(world.target.queries.filter((soql) => /FROM Contact WHERE SystemModstamp/.test(soql))).toHaveLength(1);
    expect(world.target.queries.filter((soql) => /FROM Contact WHERE AccountId IN/.test(soql))).toHaveLength(0);
  });

  /** An object outside the migration with a lookup to accounts */
  function addObject(world: World, name: string, options: { cascadeDelete?: boolean } = {}) {
    world.target.describes.set(
      name,
      fakeDescribe(name, 'z01', [{ name: 'AccountRef', type: 'reference', referenceTo: ['Account'], cascadeDelete: false, ...options }]),
    );
    world.target.data.set(name, new Map());
    addChildRelationships(world.target);
  }

  it.each(['Log__c', 'Quote'])('keeps a record that a lookup of %s, outside the migration, points at', async (name) => {
    const world = buildWorld();
    addObject(world, name);
    const controller = await extracted(world);
    await controller.load();
    const { Id } = byName(world.target, 'Account', 'Name', 'Acme 1');
    const [mine] = world.target.seed(name, [{ AccountRef: Id }]);
    const plan = await controller.previewUndo();
    expect(plan.others).toMatchObject({ deleted: 0, unlinked: 1, examples: [{ sobject: name, id: mine }] });
    await controller.undo({ confirmed: plan });
    expect(world.target.table(name).get(mine)?.AccountRef).toBe(Id);
  });

  it('names objects the org does not let us query, but not the ones that are always there', async () => {
    const world = buildWorld();
    addObject(world, 'Hidden__c', { cascadeDelete: true });
    addObject(world, 'Missing__c');
    addObject(world, 'OpenActivity', { cascadeDelete: true });
    addObject(world, 'AccountFeed', { cascadeDelete: true });
    addObject(world, 'RareStandardObject');
    const describeGlobal = world.target.describeGlobal.bind(world.target);
    world.target.describeGlobal = async () =>
      (await describeGlobal())
        .filter(({ name }) => name !== 'Missing__c')
        .map((item) => ({ ...item, queryable: !['Hidden__c', 'OpenActivity', 'RareStandardObject'].includes(item.name) }));
    const controller = await extracted(world);
    await controller.load();
    expect((await controller.previewUndo()).others.unchecked).toEqual(['Hidden__c', 'Missing__c']);
  });

  it('asks again when an object can no longer be checked', async () => {
    const world = buildWorld();
    addObject(world, 'Log__c');
    const controller = await extracted(world);
    await controller.load();
    const plan = await controller.previewUndo();
    const queryPages = world.target.queryPages.bind(world.target);
    world.target.queryPages = async (soql, onPage) => {
      if (/FROM Log__c/.test(soql)) {
        throw Object.assign(new Error("sObject type 'Log__c' is not supported."), { status: 400, errorCode: 'INVALID_TYPE' });
      }
      return queryPages(soql, onPage);
    };
    await expect(controller.undo({ confirmed: plan })).rejects.toThrow('confirm again');
    expect(world.target.rows('Account')).toHaveLength(3);
    const confirmed = await controller.previewUndo();
    expect(confirmed.others.unchecked).toEqual(['Log__c']);
    await controller.undo({ confirmed });
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  it('still checks the other lookups of an object when one of them cannot be queried', async () => {
    const world = buildWorld();
    const lookup = { type: 'reference', referenceTo: ['Account'], cascadeDelete: false };
    world.target.describes.set(
      'Log__c',
      fakeDescribe('Log__c', 'z01', [
        { name: 'Hidden__c', ...lookup },
        { name: 'AccountRef', ...lookup },
      ]),
    );
    world.target.data.set('Log__c', new Map());
    addChildRelationships(world.target);
    const controller = await extracted(world);
    await controller.load();
    const { Id } = byName(world.target, 'Account', 'Name', 'Acme 1');
    const [mine] = world.target.seed('Log__c', [{ AccountRef: Id }]);
    const queryPages = world.target.queryPages.bind(world.target);
    world.target.queryPages = async (soql, onPage) => {
      if (/Hidden__c/.test(soql)) {
        throw Object.assign(new Error("No such column 'Hidden__c'"), { status: 400, errorCode: 'INVALID_FIELD' });
      }
      return queryPages(soql, onPage);
    };
    const plan = await controller.previewUndo();
    expect(plan.others).toMatchObject({ unlinked: 1, examples: [{ sobject: 'Log__c', id: mine }], unchecked: ['Log__c'] });
    await controller.undo({ confirmed: plan });
    expect(world.target.table('Log__c').get(mine)?.AccountRef).toBe(Id);
  });

  it('looks for children again right before each delete', async () => {
    const world = buildFlatWorld(3);
    addChildRelationships(world.target);
    const controller = await extracted(world, accounts({ batchSize: 1 }));
    await controller.load();
    let added = '';
    world.target.beforeWrite = (op, sobject, [record]) => {
      if (op === 'delete' && sobject === 'Account' && !added) {
        const other = world.target.rows('Account').find(({ Id }) => Id !== record.Id)!;
        [added] = world.target.seed('Contact', [{ LastName: 'Added', AccountId: other.Id }]);
      }
    };
    await controller.undo({ confirmed: await controller.previewUndo() });
    expect(world.target.table('Contact').has(added)).toBe(true);
    expect(world.target.rows('Account')).toHaveLength(1);
  });

  it("does not delete another migration's records with the parent they were given", async () => {
    const world = buildWorld();
    addChildRelationships(world.target);
    const first = await extracted(world, accounts());
    await first.load();
    const second = await extracted(
      { ...world, ledger: new MemoryLedger('second'), staging: new MemoryStagingStore() },
      buildRecipe({ objects: { Account: { writeMode: 'useExisting', matchKeys: [{ kind: 'fields', fields: ['Name'] }] } } }),
    );
    await second.load();
    expect(world.target.rows('Contact')).toHaveLength(6);
    await first.undo();
    expect(world.target.rows('Contact')).toHaveLength(6);
    expect(world.target.rows('Contact').every(({ AccountId }) => world.target.table('Account').has(AccountId))).toBe(true);
    await second.undo();
    await first.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
  });
});

describe('a lost insert the user confirmed', () => {
  /** Salesforce saves the contacts, but its answer never arrives */
  async function loseContacts(world: World, recipe?: MigrationRecipe) {
    let isLost = false;
    world.target.afterWrite = (op, sobject) => {
      if (!isLost && op === 'insert' && sobject === 'Contact') {
        isLost = true;
        throw new FakeNetworkError('socket hang up');
      }
    };
    const controller = await extracted(world, recipe);
    await approveAndLoad(controller);
    return controller;
  }
  const contactIds = (world: World) => ledgerRows(world, 'Contact').map(({ sourceId }) => sourceId);

  it('counts as created: undo says so, deletes it, and lets go of what it points at', async () => {
    const world = buildWorld();
    const controller = await loseContacts(world);
    expect(await controller.acceptSuggestedTargets(contactIds(world))).toBe(6);
    ledgerRows(world, 'Contact').forEach((row) =>
      expect(row).toMatchObject({ state: 'created', action: 'insert', isConfirmedInsert: true }),
    );
    await approveAndLoad(controller);
    // The lookups filled in after that are no update to put back
    expect(ledgerRows(world, 'Contact').every(({ beforeImages, state }) => !beforeImages?.length && state === 'created')).toBe(true);
    expect((await controller.verify()).mismatches).toEqual([]);
    const plan = await controller.previewUndo();
    expect(plan).toMatchObject({ restores: 0, heldBack: 0, editedSince: 0 });
    expect(getUndoCounts(plan).confirmedInserts).toBe(6);
    await controller.undo({ confirmed: plan });
    ['Account', 'Contact', 'Case', 'Detail__c'].forEach((sobject) => expect(world.target.rows(sobject)).toHaveLength(0));
    expect((await getRun(controller)).phase).toBe('undone');
  });

  it('is deleted by an undo that comes before anything else is written', async () => {
    const world = buildWorld();
    const controller = await loseContacts(world);
    await controller.acceptSuggestedTargets(contactIds(world));
    await controller.undo();
    expect(ledgerRows(world, 'Contact').every(({ state }) => state === 'undone')).toBe(true);
    expect(world.target.rows('Contact')).toHaveLength(0);
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  it('is kept when somebody added a child to it', async () => {
    const world = buildWorld();
    addChildRelationships(world.target);
    const controller = await loseContacts(world);
    await controller.acceptSuggestedTargets(contactIds(world));
    await approveAndLoad(controller);
    const parentId = byName(world.target, 'Contact', 'LastName', 'Lead 0').Id as string;
    const [mine] = world.target.seed('Case', [{ Subject: 'Mine', ContactId: parentId }]);
    const plan = await controller.previewUndo();
    expect(plan.others.examples).toEqual([expect.objectContaining({ sobject: 'Case', id: mine, parentId })]);
    expect(getUndoCounts(plan).confirmedInserts).toBe(5);
    await controller.undo({ confirmed: plan });
    expect(world.target.table('Contact').has(parentId)).toBe(true);
    expect(world.target.table('Case').get(mine)?.ContactId).toBe(parentId);
  });

  it('is kept when somebody changed it', async () => {
    const world = buildWorld();
    const controller = await loseContacts(world);
    await controller.acceptSuggestedTargets(contactIds(world));
    await approveAndLoad(controller);
    const edited = byName(world.target, 'Contact', 'LastName', 'Lead 0');
    edited.LastModifiedDate = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const plan = await controller.previewUndo();
    expect(plan.editedSince).toBe(1);
    expect(getUndoCounts(plan)).toMatchObject({ confirmedInserts: 5 });
    expect(getUndoCounts(plan, { overwriteChanges: true })).toMatchObject({ confirmedInserts: 6 });
    await controller.undo({ confirmed: plan });
    expect(world.target.rows('Contact').map(({ LastName }) => LastName)).toContain('Lead 0');
  });

  it('is kept when it was changed before it was confirmed, long after the request', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 5, 12) });
    try {
      const world = buildWorld();
      const controller = await loseContacts(world);
      // Later than automation takes, and earlier than a request without an answer is given up on
      byName(world.target, 'Contact', 'LastName', 'Lead 0').LastModifiedDate = new Date(Date.now() + 7 * 60 * 1000).toISOString();
      vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
      const resumed = await createController(world, undefined, { lostRequestMs: 10 * 60 * 1000 });
      await resumed.acceptSuggestedTargets(contactIds(world));
      expect((await resumed.previewUndo()).editedSince).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['link', 'target'] as const)('stays an existing record when the chosen one was not a possible match (%s)', async (kind) => {
    const world = buildWorld();
    const [existing] = world.target.seed('Contact', [{ LastName: 'Existing', CreatedDate: '2020-01-01T00:00:00.000Z' }]);
    const upsert: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Email'] }] };
    const controller = await loseContacts(world, buildRecipe({ objects: { Contact: upsert } }));
    const [first] = ledgerRows(world, 'Contact');
    await controller.decide([first.sourceId], { kind, targetId: existing });
    expect(world.ledger.records.get(first.sourceId)?.isConfirmedInsert).toBeFalsy();
    await approveAndLoad(controller);
    await controller.undo();
    expect(world.target.table('Contact').get(existing)?.LastName).toBe('Existing');
  });

  it('is not claimed when the possible match was there before the request', async () => {
    const world = buildWorld();
    const before = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const [older] = world.target.seed('Contact', [{ LastName: 'Lead 0', Email: 'lead0@example.com', CreatedDate: before }]);
    const controller = await loseContacts(world);
    const row = ledgerRows(world, 'Contact').find(({ name }) => name === 'Lead 0')!;
    expect(row.candidateTargetIds).toHaveLength(2);
    await controller.decide([row.sourceId], { kind: 'link', targetId: older });
    await approveAndLoad(controller);
    await controller.undo();
    expect(world.target.table('Contact').has(older)).toBe(true);
  });

  it('can be chosen among lookalikes, each for one record only', async () => {
    const world = buildWorld();
    Object.assign(world.source.table('Contact').get(world.ids.contacts[2])!, { LastName: 'Lead 0', Email: 'lead0@example.com' });
    const controller = await loseContacts(world);
    const [twin, otherTwin] = ledgerRows(world, 'Contact').filter(({ name }) => name === 'Lead 0');
    const [candidate, otherCandidate] = twin.candidateTargetIds!;
    expect(await controller.acceptSuggestedTargets([twin.sourceId, otherTwin.sourceId])).toBe(0);
    await controller.decide([twin.sourceId], { kind: 'link', targetId: candidate });
    await expect(controller.decide([otherTwin.sourceId], { kind: 'link', targetId: candidate })).rejects.toThrow('already used by Lead 0');
    await controller.decide([otherTwin.sourceId], { kind: 'target', targetId: otherCandidate });
    await controller.acceptSuggestedTargets(contactIds(world));
    await approveAndLoad(controller);
    await controller.undo();
    expect(world.target.rows('Contact')).toHaveLength(0);
    expect(world.target.rows('Account')).toHaveLength(0);
  });
});
