import type { MigrationController } from '../controller';
import type { LedgerRun, MigrationRecipe, ObjectSettings, RecordReview } from '../types';
import { MigrationPausedError } from '../types';
import { fakeField, FakeNetworkError } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, byName, createController, ledgerRows } from './world';

const upsertByName: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] };
const upsertByEmail: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Email'] }] };

function accounts(settings: Partial<ObjectSettings> = upsertByName, options: Partial<MigrationRecipe['options']> = {}) {
  return buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account: settings },
    options: options as MigrationRecipe['options'],
  });
}

/** Source accounts without parents, so nothing is written later on */
function buildFlatWorld(accountCount = 1) {
  const world = buildWorld(Math.max(accountCount, 2));
  world.ids.accounts.slice(accountCount).forEach((id) => world.source.table('Account').delete(id));
  world.source.rows('Account').forEach((record) => (record.ParentId = null));
  return world;
}

async function extracted(world: World, recipe?: MigrationRecipe) {
  const controller = await createController(world, recipe);
  await controller.extract();
  return controller;
}

async function review(controller: MigrationController) {
  const preview = await controller.preview();
  return { preview, approval: { approvedReview: preview[0].reviewId, requireReview: true } };
}

const getRun = async (controller: MigrationController): Promise<LedgerRun> => (await controller.summary()).run;
const countWrites = (world: World) => world.target.calls.length;

/** Nothing was written, and the run says what is different now */
async function expectDrift(world: World, controller: MigrationController, load: Promise<unknown>, expected: object) {
  const writes = countWrites(world);
  await expect(load).rejects.toThrow(MigrationPausedError);
  expect(countWrites(world)).toBe(writes);
  const run = await getRun(controller);
  expect(run).toMatchObject({ phase: 'loading', status: 'paused', needsReview: true });
  expect(run.reviewDrift?.records[0]).toMatchObject(expected);
  // It does not go on by itself either
  await expect(controller.load()).rejects.toThrow('reviewed');
  await expect(controller.retry()).rejects.toThrow('reviewed');
  expect(countWrites(world)).toBe(writes);
}

async function expectFinished(controller: MigrationController) {
  const { run, records } = await controller.summary();
  expect(run).toMatchObject({ phase: 'loaded', status: 'done' });
  expect(run.needsReview).toBeUndefined();
  expect(run.reviewDrift).toBeUndefined();
  return records;
}

describe('records that are no longer as reviewed', () => {
  it('does not update a record that was reviewed as new', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    const { approval } = await review(controller);
    const [late] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Mine' }]);
    await expectDrift(world, controller, controller.load(approval), {
      name: 'Acme 0',
      reviewed: { action: 'insert', targetId: null },
      now: { action: 'update', targetId: late, changes: expect.arrayContaining([{ field: 'Industry', from: 'Mine', to: 'Energy' }]) },
    });
    // Approving what is true now is the way out
    expect(await approveAndLoad(controller)).toMatchObject([{ insert: 0, update: 1 }]);
    expect(world.target.table('Account').get(late)?.Industry).toBe('Energy');
    await expectFinished(controller);
  });

  it('does not create a record that was reviewed as an update', async () => {
    const world = buildFlatWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0' }]);
    const controller = await extracted(world, accounts());
    const { approval } = await review(controller);
    world.target.table('Account').get(existing)!.Name = 'Renamed';
    await expectDrift(world, controller, controller.load(approval), {
      reviewed: { action: 'update', targetId: existing },
      now: { action: 'insert', targetId: null },
    });
    expect(world.target.rows('Account')).toHaveLength(1);
  });

  it('does not write over a value that changed since the review', async () => {
    const world = buildFlatWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const controller = await extracted(world, accounts());
    const { approval } = await review(controller);
    world.target.table('Account').get(existing)!.Industry = 'Edited';
    await expectDrift(world, controller, controller.load(approval), {
      reviewed: { action: 'update', targetId: existing },
      now: { action: 'update', targetId: existing, changes: [{ field: 'Industry', from: 'Edited', to: 'Energy' }] },
    });
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Edited');
  });

  it('does not write another value than the one reviewed', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    const [reference] = Array.from(world.ledger.references.values()).filter(({ sobject, targetId }) => sobject === 'User' && targetId);
    const { approval } = await review(controller);
    const [other] = world.target.seed('User', [{ Name: 'Other', IsActive: true }]);
    // Not through the controller, which would ask for a new review by itself
    await world.ledger.putReferences([{ ...reference, targetId: other }]);
    await expectDrift(world, controller, controller.load(approval), {
      reviewed: { action: 'insert' },
      now: { action: 'insert', changes: [{ field: 'OwnerId', from: null, to: other }] },
    });
  });

  it('does not update a record that was reviewed as unchanged', async () => {
    const world = buildFlatWorld();
    const owner = world.target.rows('User')[0].Id;
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Energy', Description: '{"a":1}', OwnerId: owner }]);
    const controller = await extracted(world, accounts());
    const { preview, approval } = await review(controller);
    expect(preview).toMatchObject([{ unchanged: 1, update: 0 }]);
    world.target.table('Account').get(existing)!.Industry = 'Edited';
    await expectDrift(world, controller, controller.load(approval), { reviewed: { action: 'unchanged' }, now: { action: 'update' } });
  });

  it('does not pick a record for one that needed a decision', async () => {
    const world = buildFlatWorld();
    const [first, second] = world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const controller = await extracted(world, accounts());
    const { preview, approval } = await review(controller);
    expect(preview).toMatchObject([{ needsDecision: 1 }]);
    world.target.table('Account').delete(second);
    // Waiting for the user, so a load leaves it alone
    await controller.load(approval);
    expect(countWrites(world)).toBe(0);
    const [{ sourceId }] = ledgerRows(world, 'Account');
    await world.ledger.updateRecords([{ sourceId, patch: { state: 'pending' } }]);
    await expectDrift(world, controller, controller.load(), {
      reviewed: { action: 'needsDecision' },
      now: { action: 'update', targetId: first },
    });
  });

  it('does not write a record that was reviewed as skipped', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts({ ...upsertByName, writeMode: 'update' }));
    const { preview, approval } = await review(controller);
    expect(preview).toMatchObject([{ skip: 1 }]);
    const [late] = world.target.seed('Account', [{ Name: 'Acme 0' }]);
    await expectDrift(world, controller, controller.load(approval), {
      reviewed: { action: 'skip' },
      now: { action: 'update', targetId: late },
    });
  });

  it.each([
    ['never reviewed', undefined],
    ['reviewed as blocked', { action: 'blocked' }],
    ['only seen by an earlier review', { id: 0, action: 'insert' }],
  ] as [string, Partial<RecordReview> | undefined][])('does not write a record that was %s', async (_, stored) => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    const { approval } = await review(controller);
    const [row] = ledgerRows(world, 'Account');
    await world.ledger.updateRecords([
      { sourceId: row.sourceId, patch: { review: stored && ({ id: approval.approvedReview, ...stored } as RecordReview) } },
    ]);
    await expectDrift(world, controller, controller.load(approval), { now: { action: 'insert' } });
  });

  it('does not link records to another record than the one reviewed', async () => {
    const world = buildFlatWorld();
    const [linked] = world.target.seed('Account', [{ Name: 'Acme 0' }]);
    const controller = await extracted(world, accounts({ ...upsertByName, writeMode: 'useExisting' }));
    const { preview, approval } = await review(controller);
    expect(preview).toMatchObject([{ link: 1 }]);
    world.target.table('Account').get(linked)!.Name = 'Renamed';
    const [other] = world.target.seed('Account', [{ Name: 'Acme 0' }]);
    await expectDrift(world, controller, controller.load(approval), {
      reviewed: { action: 'link', targetId: linked },
      now: { action: 'link', targetId: other },
    });
  });

  it('does not set a lookup later that somebody changed since the review', async () => {
    const world = buildWorld();
    world.source.table('Account').get(world.ids.accounts[1])!.ParentId = null;
    const [elsewhere, acme0] = world.target.seed('Account', [{ Name: 'Elsewhere' }, { Name: 'Acme 0' }]);
    // Acme 0 exists, and its parent Acme 2 is only created by this run
    const controller = await extracted(world, accounts());
    const { preview, approval } = await review(controller);
    expect(preview).toMatchObject([{ insert: 2, update: 1, lookupUpdates: 1 }]);
    world.target.table('Account').get(acme0)!.ParentId = elsewhere;
    await expect(controller.load(approval)).rejects.toThrow('1 Account record is no longer as reviewed');
    expect(world.target.table('Account').get(acme0)?.ParentId).toBe(elsewhere);
    const parent = byName(world.target, 'Account', 'Name', 'Acme 2').Id;
    expect((await getRun(controller)).reviewDrift).toMatchObject({
      sobject: 'Account',
      count: 1,
      records: [{ name: 'Acme 0', now: { action: 'update', changes: [{ field: 'ParentId', from: elsewhere, to: parent }] } }],
    });
    await approveAndLoad(controller);
    expect(world.target.table('Account').get(acme0)?.ParentId).toBe(parent);
    await expectFinished(controller);
  });

  it('notices a changed match in a later group, and does not hold up the others for it', async () => {
    const world = buildFlatWorld(450);
    // Not what this is about: this many records pause after the first batch by default
    const controller = await extracted(world, accounts(upsertByName, { canary: false }));
    const { approval } = await review(controller);
    const [late] = world.target.seed('Account', [{ Name: 'Acme 449' }]);
    await expect(controller.load(approval)).rejects.toThrow('1 Account record is no longer as reviewed');
    expect((await getRun(controller)).reviewDrift?.records).toMatchObject([{ name: 'Acme 449', now: { action: 'update' } }]);
    expect(world.target.table('Account').get(late)?.Industry).toBeUndefined();
    expect(world.target.rows('Account')).toHaveLength(450);
  });

  it('holds for the Bulk API too, and keeps a bounded sample', async () => {
    const world = buildFlatWorld(120);
    const ids = world.target.seed(
      'Account',
      Array.from({ length: 120 }, (_, i) => ({ Name: `Acme ${i}` })),
    );
    const controller = await extracted(world, accounts(upsertByName, { bulkThreshold: 1 }));
    const { approval } = await review(controller);
    ids.forEach((id) => (world.target.table('Account').get(id)!.Industry = 'Edited'));
    await expectDrift(world, controller, controller.load(approval), { reviewed: { action: 'update' } });
    const { reviewDrift } = await getRun(controller);
    expect(reviewDrift?.count).toBe(120);
    expect(reviewDrift?.records).toHaveLength(50);
    await approveAndLoad(controller);
    expect(world.target.jobs.size).toBeGreaterThan(0);
    expect(await expectFinished(controller)).toMatchObject({ Account: { updated: 120 } });
  });
});

describe('what can be approved', () => {
  it('is only the last review, and only once', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    const first = await review(controller);
    const second = await review(controller);
    expect(second.approval.approvedReview).toBeGreaterThan(first.approval.approvedReview);
    await expect(controller.load(first.approval)).rejects.toThrow('Refresh the review');
    await expect(controller.load({ approvedReview: undefined })).rejects.toThrow('Refresh the review');
    expect(countWrites(world)).toBe(0);
    await controller.load(second.approval);
    await expect(controller.load(second.approval)).rejects.toThrow('Refresh the review');
  });

  it.each([
    [
      'a decision',
      async (controller: MigrationController, world: World) =>
        controller.decide([ledgerRows(world, 'Account').find(({ state }) => state === 'needsDecision')!.sourceId], { kind: 'skip' }),
    ],
    [
      'a lookup',
      async (controller: MigrationController, world: World) =>
        controller.overrideReference(Array.from(world.ledger.references.keys())[0], null),
    ],
    ['matching references again', async (controller: MigrationController) => controller.resolve()],
    ['reading the records again', async (controller: MigrationController) => controller.extractMore()],
    [
      'settings another tab saved',
      async (_: MigrationController, world: World) => world.ledger.patchRun({ recipe: accounts({ writeMode: 'create' }) }),
    ],
    [
      'a preview that was cut short',
      async (controller: MigrationController, world: World) => {
        const { queryPages } = world.target;
        world.target.queryPages = async () => {
          throw Object.assign(new Error('nope'), { status: 400, errorCode: 'INVALID_FIELD' });
        };
        await expect(controller.preview()).rejects.toThrow();
        world.target.queryPages = queryPages;
      },
    ],
  ])('is not a review from before %s', async (_, change) => {
    const world = buildFlatWorld(2);
    world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const controller = await extracted(world, accounts());
    const { approval } = await review(controller);
    await change(controller, world);
    await expect(controller.load(approval)).rejects.toThrow('Refresh the review');
    expect(countWrites(world)).toBe(0);
  });

  it('is still the same review after a change to how records are sent', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    const { approval } = await review(controller);
    const recipe = accounts(upsertByName, { batchSize: 10, canary: false });
    await world.ledger.patchRun({ recipe });
    const again = await createController(world, recipe);
    await again.load(approval);
    await expectFinished(again);
  });

  it('leaves runs that nobody reviews alone, unless a review is required', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    await expect(controller.load({ requireReview: true })).rejects.toThrow('reviewed');
    expect(countWrites(world)).toBe(0);
    await controller.load();
    await expectFinished(controller);
  });

  it('asks for a new review of a run an earlier version approved by number', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    await world.ledger.patchRun({ phase: 'loading', status: 'paused', approvedUpdates: { Account: 5 } } as Partial<LedgerRun>);
    await expect(controller.load()).rejects.toThrow('reviewed');
    await expect(controller.retry()).rejects.toThrow('reviewed');
    expect(countWrites(world)).toBe(0);
    await approveAndLoad(controller);
    await expectFinished(controller);
  });
});

describe('an approval that still holds', () => {
  it('covers every object, lookups set later and replaced owners across pauses and new sessions', async () => {
    const world = buildWorld();
    world.target.seed('Contact', [
      { LastName: 'Old', Email: 'lead0@example.com' },
      { LastName: 'Report 1', Email: 'report1@example.com' },
    ]);
    const recipe = buildRecipe({
      objects: { Account: upsertByName, Contact: upsertByEmail },
      options: { canary: true, batchSize: 1 } as MigrationRecipe['options'],
    });
    let controller = await extracted(world, recipe);
    const { approval } = await review(controller);
    await expect(controller.load(approval)).rejects.toThrow('first batch');
    let pauses = 0;
    for (let isDone = false; !isDone; pauses++) {
      // As after closing the app: another controller goes on with the stored approval, and stops after one request
      controller = await createController(world, recipe);
      const current = controller;
      world.target.afterWrite = () => current.pause();
      isDone = await controller.load({ requireReview: true }).then(
        () => true,
        (ex) => {
          expect(String(ex)).not.toContain('reviewed');
          return false;
        },
      );
      expect(pauses).toBeLessThan(60);
    }
    expect(pauses).toBeGreaterThan(5);
    await expectFinished(controller);
    const acme0 = byName(world.target, 'Account', 'Name', 'Acme 0');
    const acme2 = byName(world.target, 'Account', 'Name', 'Acme 2');
    expect(acme0.ParentId).toBe(acme2.Id);
    expect(byName(world.target, 'Contact', 'Email', 'report1@example.com').ReportsToId).toBe(
      byName(world.target, 'Contact', 'Email', 'lead1@example.com').Id,
    );
    expect(world.target.rows('Account')).toHaveLength(3);
    expect(world.target.rows('Contact')).toHaveLength(6);
  });

  it('covers a value somebody has set already', async () => {
    const world = buildFlatWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const controller = await extracted(world, accounts());
    const { approval } = await review(controller);
    world.target.table('Account').get(existing)!.Industry = 'Energy';
    await controller.load(approval);
    await expectFinished(controller);
    expect(world.target.table('Account').get(existing)?.Description).toBe('{"a":1}');
  });

  it.each([
    ['was not saved', 'beforeWrite', undefined],
    ['was saved', 'afterWrite', undefined],
    ['was saved and changed by automation', 'afterWrite', 'Automated'],
  ] as const)('covers an update without an answer that %s', async (_, when, automated) => {
    const world = buildFlatWorld(2);
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const controller = await extracted(world, accounts());
    const { approval } = await review(controller);
    world.target.automation = (_sobject, record) => {
      record.Description = automated ?? record.Description;
    };
    let isLost = false;
    world.target[when] = (op: string) => {
      if (op === 'update' && !isLost) {
        isLost = true;
        throw new FakeNetworkError('connection reset');
      }
    };
    await controller.load(approval).catch((ex) => expect(String(ex)).not.toContain('reviewed'));
    expect(isLost).toBe(true);
    expect((await getRun(controller)).reviewDrift).toBeUndefined();
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Energy');
  });

  it('covers records that were held back by a failed parent, once they are reviewed again', async () => {
    const world = buildWorld();
    const controller = await extracted(world, buildRecipe());
    world.target.validate = (_, sobject, { Name }) =>
      sobject === 'Account' && Name === 'Acme 1' ? { code: 'CUSTOM_VALIDATION', message: 'No' } : null;
    await approveAndLoad(controller);
    const { records } = await controller.summary();
    expect(records.Account).toMatchObject({ failed: 1 });
    expect(records.Detail__c).toMatchObject({ blocked: 1 });
    world.target.validate = () => null;
    await approveAndLoad(controller);
    expect(await expectFinished(controller)).toMatchObject({ Account: { created: 3 }, Detail__c: { created: 3 } });
    expect(byName(world.target, 'Contact', 'LastName', 'Lead 1').AccountId).toBe(byName(world.target, 'Account', 'Name', 'Acme 1').Id);
  });

  it('goes on with children that waited for a parent when the run paused in between', async () => {
    const world = buildWorld(2);
    const [parent, child] = world.ids.accounts;
    const matchKeys = [{ kind: 'fields' as const, fields: ['Name', 'ParentId'] }];
    world.source.table('Account').get(parent)!.ParentId = null;
    const controller = await extracted(world, accounts({ writeMode: 'upsert', matchKeys }, { canary: true }));
    await expect(approveAndLoad(controller)).rejects.toThrow('first batch');
    expect(world.ledger.records.get(child)).toMatchObject({ state: 'blocked', blockedBy: parent });
    await controller.load({ requireReview: true });
    expect(await expectFinished(controller)).toMatchObject({ Account: { created: 2 } });
  });

  it('covers a hierarchy that is matched and written one level at a time', async () => {
    const world = buildWorld(4);
    const [a, b, c, d] = world.ids.accounts;
    const parents = { [a]: null, [b]: a, [c]: b, [d]: c };
    Object.entries(parents).forEach(([id, ParentId]) => (world.source.table('Account').get(id)!.ParentId = ParentId));
    const [acme0] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const [acme1] = world.target.seed('Account', [{ Name: 'Acme 1', Industry: 'Old', ParentId: acme0 }]);
    const controller = await extracted(
      world,
      accounts({ writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name', 'ParentId'] }] }),
    );
    // An empty parent is nothing to match on, so the top one is pointed at its record
    await world.ledger.updateRecords([{ sourceId: a, patch: { decision: { kind: 'target', targetId: acme0 } } }]);
    const { preview, approval } = await review(controller);
    expect(preview).toMatchObject([{ insert: 2, update: 2, blocked: 0 }]);
    await controller.load(approval);
    expect(await expectFinished(controller)).toMatchObject({ Account: { created: 2, updated: 2 } });
    expect(world.target.table('Account').get(acme1)?.Industry).toBe('Energy');
    expect(byName(world.target, 'Account', 'Name', 'Acme 2').ParentId).toBe(acme1);
  });

  it('covers inserts through the Bulk API with their lookups', async () => {
    const world = buildWorld();
    const controller = await extracted(world, buildRecipe({ options: { bulkThreshold: 1 } as MigrationRecipe['options'] }));
    await approveAndLoad(controller);
    await expectFinished(controller);
    expect(world.target.jobs.size).toBeGreaterThan(0);
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').ParentId).toBe(byName(world.target, 'Account', 'Name', 'Acme 2').Id);
  });

  it('does not mind how the target writes the same date, number or checkbox', async () => {
    const world = buildFlatWorld();
    const extra = [
      { name: 'Start__c', type: 'datetime' as const },
      { name: 'Amount__c', type: 'currency' as const },
      { name: 'Active__c', type: 'boolean' as const },
    ];
    [world.source, world.target].forEach((org) => org.describes.get('Account')!.fields.push(...extra.map(fakeField)));
    Object.assign(world.source.rows('Account')[0], { Start__c: '2026-01-02T00:00:00.000+0000', Amount__c: 5, Active__c: true });
    const [existing] = world.target.seed('Account', [
      { Name: 'Acme 0', Start__c: '2025-01-01T00:00:00.000+0000', Amount__c: 10, Active__c: false },
    ]);
    const controller = await extracted(world, accounts());
    const { preview, approval } = await review(controller);
    expect(preview).toMatchObject([{ update: 1 }]);
    Object.assign(world.target.table('Account').get(existing)!, {
      Start__c: '2025-01-01T00:00:00Z',
      Amount__c: '10.0',
      Active__c: 'false',
    });
    await controller.load(approval);
    await expectFinished(controller);
    expect(world.target.table('Account').get(existing)).toMatchObject({ Amount__c: 5, Active__c: true });
  });

  it('stores no values of the records with the review', async () => {
    const world = buildFlatWorld();
    world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const controller = await extracted(world, accounts());
    await controller.preview();
    const [{ review: stored }] = ledgerRows(world, 'Account');
    expect(stored).toMatchObject({ action: 'update' });
    expect(JSON.stringify(stored)).not.toMatch(/Old|Energy|Industry/);
  });
});

describe('an undo that was confirmed', () => {
  async function loaded() {
    const world = buildFlatWorld(3);
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const controller = await extracted(world, accounts());
    await controller.load();
    return { world, controller, existing, confirmed: await controller.previewUndo() };
  }

  it('stops when a record was edited since, also when the numbers are the same', async () => {
    const { world, controller, confirmed } = await loaded();
    const writes = countWrites(world);
    const edited = byName(world.target, 'Account', 'Name', 'Acme 1');
    Object.assign(edited, { Industry: 'Edited', LastModifiedDate: new Date(Date.now() + 3_600_000).toISOString() });
    // Without the option an edited record is left alone, so there is nothing more to agree to
    await expect(controller.undo({ confirmed, overwriteChanges: true })).rejects.toThrow('confirm again');
    expect(countWrites(world)).toBe(writes);
    await controller.undo({ confirmed: await controller.previewUndo(), overwriteChanges: true });
    expect(world.target.rows('Account')).toHaveLength(1);
  });

  it('stops when as many records are undone, but other ones', async () => {
    const { world, controller, confirmed } = await loaded();
    const writes = countWrites(world);
    const [first] = confirmed.records.keys();
    const records = new Map(Array.from(confirmed.records, ([id, planned]) => [id === first ? '001tgt999999999' : id, planned]));
    await expect(controller.undo({ confirmed: { records } })).rejects.toThrow('confirm again');
    expect(countWrites(world)).toBe(writes);
  });

  it('goes on when less is left to undo', async () => {
    const { world, controller, existing, confirmed } = await loaded();
    world.target.table('Account').delete(byName(world.target, 'Account', 'Name', 'Acme 1').Id);
    await controller.undo({ confirmed });
    expect(world.target.rows('Account').map(({ Id, Industry }) => [Id, Industry])).toEqual([[existing, 'Old']]);
  });
});
