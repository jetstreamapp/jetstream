import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import { addMs } from '../server-clock';
import type { LedgerRecord, MigrationRecipe, ObjectSettings } from '../types';
import { getUndoCounts } from '../undo';
import { fakeField, FakeNetworkError } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, byName, createController, ledgerRows } from './world';

const HOUR = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const otherUser = '005tgt000000099AAA';
const OBJECTS = ['Account', 'Contact', 'Case', 'Detail__c'];

const accountsOnly = (Account: Partial<ObjectSettings> = {}, overrides: Partial<MigrationRecipe> = {}) =>
  buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account },
    ...overrides,
  });
const matchedBy = (...fields: string[]): Partial<ObjectSettings> => ({ writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields }] });

async function extracted(world: World, recipe?: MigrationRecipe, timing?: Parameters<typeof createController>[2]) {
  const controller = await createController(world, recipe, timing);
  await controller.extract();
  return controller;
}

const outcomes = (world: World, sobject: string) =>
  Object.fromEntries(ledgerRows(world, sobject).map(({ name, state, error }: LedgerRecord) => [name, error?.code ?? state]));

/** As if everything written so far was written that long ago */
function moveIntoPast(world: World, hours: number) {
  world.ledger.batches.forEach((batch) => {
    batch.sentAtServerMs = batch.sentAtServerMs && addMs(batch.sentAtServerMs, -hours * HOUR);
    batch.settledAtServerMs = batch.settledAtServerMs && addMs(batch.settledAtServerMs, -hours * HOUR);
  });
  OBJECTS.forEach((sobject) => world.target.rows(sobject).forEach((record) => (record.LastModifiedDate = hoursAgo(hours))));
}

describe('undo of a parent whose child is kept', () => {
  async function withEditedContact() {
    const world = buildWorld();
    const controller = await extracted(world);
    await controller.load();
    Object.assign(byName(world.target, 'Contact', 'LastName', 'Lead 1'), { LastModifiedById: otherUser });
    return { world, controller };
  }

  it('keeps the parents too, and says so beforehand', async () => {
    const { world, controller } = await withEditedContact();
    const plan = await controller.previewUndo();
    // Lead 1 -> Acme 1 -> Acme 0 -> Acme 2
    expect(plan).toMatchObject({ deletes: 15, editedSince: 1, heldBack: 3, heldBackWithOverwrite: 0 });
    expect(getUndoCounts(plan)).toEqual({ deletes: 11, restores: 0, heldBack: 3, confirmedInserts: 0 });
    expect(getUndoCounts(plan, { overwriteChanges: true })).toEqual({ deletes: 15, restores: 0, heldBack: 0, confirmedInserts: 0 });

    await controller.undo({ confirmed: plan });
    expect(world.target.rows('Contact').map(({ LastName }) => LastName)).toEqual(['Lead 1']);
    expect(outcomes(world, 'Account')).toEqual({
      'Acme 0': 'STILL_REFERENCED',
      'Acme 1': 'STILL_REFERENCED',
      'Acme 2': 'STILL_REFERENCED',
    });
    expect(OBJECTS.flatMap((sobject) => world.target.rows(sobject))).toHaveLength(4);
  });

  it('deletes them once the child is gone, or when changes may be overwritten', async () => {
    const deleted = await withEditedContact();
    await deleted.controller.undo();
    deleted.world.target.table('Contact').clear();
    await deleted.controller.undo();
    expect(deleted.world.target.rows('Account')).toHaveLength(0);
    expect(deleted.world.ledger.run.phase).toBe('undone');

    const overwritten = await withEditedContact();
    await overwritten.controller.undo();
    await overwritten.controller.undo({ overwriteChanges: true });
    expect(overwritten.world.target.rows('Account')).toHaveLength(0);
    expect(overwritten.world.ledger.run.phase).toBe('undone');
  });

  it('keeps them after the child was left as it is, and still comes to an end', async () => {
    const { world, controller } = await withEditedContact();
    await controller.undo();
    const [contact] = ledgerRows(world, 'Contact').filter(({ state }) => state === 'undoFailed');
    await controller.decide([contact.sourceId], { kind: 'skip' });
    expect(await controller.previewUndo()).toMatchObject({ deletes: 3, editedSince: 0, heldBack: 3, heldBackWithOverwrite: 3 });
    await controller.undo({ overwriteChanges: true });
    expect(world.target.rows('Contact')).toHaveLength(1);
    expect(world.target.rows('Account')).toHaveLength(3);
    await controller.decide(
      ledgerRows(world, 'Account').map(({ sourceId }) => sourceId),
      { kind: 'skip' },
    );
    expect(world.ledger.run.phase).toBe('undone');
  });

  it('keeps the parent of a record whose delete is refused', async () => {
    const world = buildWorld();
    const controller = await extracted(world);
    await controller.load();
    const collections = world.target.collections.bind(world.target);
    const locked = byName(world.target, 'Contact', 'LastName', 'Lead 2').Id;
    world.target.collections = async (op, sobject, records) => {
      const allowed = records.filter(({ Id }) => op !== 'delete' || Id !== locked);
      const results = await collections(op, sobject, allowed);
      return records.map((record) => {
        const index = allowed.indexOf(record);
        return index >= 0 ? results[index] : { id: null, success: false, errors: [{ code: 'DELETE_FAILED', message: 'Locked' }] };
      });
    };
    await controller.undo({ overwriteChanges: true });
    expect(world.target.table('Contact').has(locked)).toBe(true);
    expect(outcomes(world, 'Account')).toEqual({ 'Acme 0': 'undone', 'Acme 1': 'undone', 'Acme 2': 'STILL_REFERENCED' });
  });

  it('keeps the new parent of a record from before the migration that cannot be restored', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Contact', [{ LastName: 'Old name', Email: 'lead0@example.com' }]);
    const controller = await extracted(world, buildRecipe({ objects: { Contact: matchedBy('Email') } }));
    await controller.load();
    Object.assign(world.target.table('Contact').get(existing)!, { LastName: 'Edited since' });
    const plan = await controller.previewUndo();
    expect(plan).toMatchObject({ restores: 1, restoresEditedSince: 1, heldBack: 2 });
    expect(getUndoCounts(plan)).toMatchObject({ restores: 0 });
    await controller.undo();
    expect(world.target.table('Contact').get(existing)?.LastName).toBe('Edited since');
    // Counted the same way on a second look
    expect(await controller.previewUndo()).toMatchObject({ deletes: 2, restores: 1, restoresEditedSince: 1, heldBack: 2 });
    await controller.undo({ overwriteChanges: true });
    expect(world.target.table('Contact').get(existing)).toMatchObject({ LastName: 'Old name', AccountId: null });
    expect(world.target.rows('Account')).toHaveLength(0);
  });
});

describe('what undo takes for an edit', () => {
  it('restores a lookup before it deletes the record it points at', async () => {
    const world = buildWorld();
    const [oldParent] = world.target.seed('Account', [{ Name: 'Old parent' }]);
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', ParentId: oldParent }]);
    const controller = await extracted(world, accountsOnly(matchedBy('Name')));
    await controller.load();
    expect(world.target.table('Account').get(existing)?.ParentId).not.toBe(oldParent);
    await controller.undo();
    expect(world.target.table('Account').get(existing)?.ParentId).toBe(oldParent);
    expect(world.target.rows('Account')).toHaveLength(2);
    expect(world.ledger.run.phase).toBe('undone');
  });

  it('notices an edit by the same user made between two loads', async () => {
    const world = buildWorld();
    world.target.validate = (_, __, { Name }) => (Name === 'Acme 1' ? { code: 'REFUSED', message: 'No' } : null);
    const controller = await extracted(world, accountsOnly());
    await controller.load();
    moveIntoPast(world, 48);
    Object.assign(byName(world.target, 'Account', 'Name', 'Acme 0'), { Industry: 'By hand', LastModifiedDate: hoursAgo(24) });
    world.target.validate = () => null;
    await controller.retry();
    expect(await controller.previewUndo()).toMatchObject({ editedSince: 1 });
    await controller.undo();
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').Industry).toBe('By hand');
  });

  it('knows its own changes when the response to a delete was lost', async () => {
    const world = buildWorld();
    const controller = await extracted(world);
    await controller.load();
    moveIntoPast(world, 5);
    let lose = true;
    world.target.afterWrite = (op) => {
      if (lose && op === 'delete') {
        lose = false;
        // Rollups change the accounts when a child is deleted
        world.target.rows('Account').forEach((record) => (record.LastModifiedDate = new Date().toISOString()));
        throw new FakeNetworkError('connection reset');
      }
    };
    await expect(controller.undo()).rejects.toThrow('connection reset');
    expect(await controller.previewUndo()).toMatchObject({ editedSince: 0 });
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
    expect(world.ledger.run.phase).toBe('undone');
  });
});

describe('updates that got no clear answer', () => {
  it('waits until a lost update can no longer be saved before it trusts what it reads', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const collections = world.target.collections.bind(world.target);
    let isLost = false;
    world.target.collections = async (op, sobject, records) => {
      if (op === 'update' && !isLost) {
        isLost = true;
        setTimeout(() => void collections(op, sobject, records), 20);
        throw new FakeNetworkError('gateway timeout');
      }
      return collections(op, sobject, records);
    };
    const recipe = accountsOnly({ ...matchedBy('Name'), writeMode: 'update' });
    const controller = await extracted(world, recipe, { lostRequestMs: 1000, lostRequestPollMs: 5 });
    await controller.load();
    expect(ledgerRows(world).find(({ name }) => name === 'Acme 0')).toMatchObject({ state: 'updated', beforeImages: ['0:0'] });
    expect(world.target.calls.filter(({ op }) => op === 'update')).toHaveLength(1);
    await controller.undo();
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Old');
  });

  it('never moves a record on to another target once it may have updated one', async () => {
    const world = buildWorld();
    const [first] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'First' }]);
    const collections = world.target.collections.bind(world.target);
    let hasResult = false;
    world.target.collections = async (op, sobject, records) => {
      const results = await collections(op, sobject, records);
      if (op === 'update' && !hasResult) {
        hasResult = true;
        return [];
      }
      return results;
    };
    const recipe = accountsOnly({ ...matchedBy('Name'), writeMode: 'update', onAmbiguous: 'mostRecentlyModified' });
    const controller = await extracted(world, recipe);
    await controller.load();
    const [second] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Second', LastModifiedDate: '2099-01-01T00:00:00.000Z' }]);
    await approveAndLoad(controller);
    await controller.undo();
    expect(world.target.table('Account').get(first)?.Industry).toBe('First');
    expect(world.target.table('Account').get(second)?.Industry).toBe('Second');
  });
});

describe('a run that is continued', () => {
  it('does not wait for the lookups of a record that was deleted in the target', async () => {
    const world = buildWorld();
    const values = { Industry: 'Energy', Description: '{"a":1}', OwnerId: world.target.rows('User')[0].Id };
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', ...values }]);
    const controller = await extracted(world, accountsOnly(matchedBy('Name')));
    world.target.afterWrite = (op) => {
      if (op === 'insert') {
        controller.pause();
      }
    };
    await expect(approveAndLoad(controller)).rejects.toThrow();
    world.target.afterWrite = () => undefined;
    world.target.table('Account').delete(existing);
    await approveAndLoad(controller);
    expect(world.ledger.run).toMatchObject({ phase: 'loaded', status: 'done' });
    expect(ledgerRows(world).find(({ name }) => name === 'Acme 0')?.patchError?.code).toBe('TARGET_NOT_FOUND');
  });

  it('asks for a review after new matches were found, and keeps the reason the run stopped', async () => {
    const world = buildWorld();
    const recipe = buildRecipe({ options: { canary: true, batchSize: 1 } } as Partial<MigrationRecipe>);
    const controller = await extracted(world, recipe);
    await approveAndLoad(controller).catch(() => undefined);
    const { status, message } = world.ledger.run;
    expect(message).toBeTruthy();
    await controller.resolve();
    expect(world.ledger.run.needsReview).toBeFalsy();
    expect(world.ledger.run).toMatchObject({ phase: 'loading', status, message });

    world.target.seed('User', [{ Name: 'Gone', Username: 'gone@example.com.partial', IsActive: true }]);
    await controller.resolve();
    expect(world.ledger.run).toMatchObject({ phase: 'loading', status, message, needsReview: true });
    await expect(controller.load()).rejects.toThrow('reviewed');
  });
});

describe('matching', () => {
  const caseRecipe = buildRecipe({
    objects: { Account: matchedBy('Name'), Contact: matchedBy('Email'), Case: matchedBy('Subject', 'ContactId') },
  });
  const addField = (world: World, sobject: string, name: string, referenced: string) =>
    [world.source, world.target].forEach((org) =>
      org.describes.get(sobject)!.fields.push(fakeField({ name, type: 'reference', referenceTo: [referenced] })),
    );

  it('writes the records a match key looks up to first, so nothing is inserted twice', async () => {
    const world = buildWorld();
    addField(world, 'Contact', 'LastCase__c', 'Case');
    const first = await extracted(world, caseRecipe);
    expect(first.plan.order.indexOf('Contact')).toBeLessThan(first.plan.order.indexOf('Case'));
    await first.load();
    const second = await extracted({ ...world, ledger: new MemoryLedger('run-2'), staging: new MemoryStagingStore() }, caseRecipe);
    await second.load();
    expect(world.target.rows('Case')).toHaveLength(3);
  });

  it('refuses objects that are each matched on a lookup to the other', async () => {
    const world = buildWorld();
    addField(world, 'Contact', 'LastCase__c', 'Case');
    const objects = { ...caseRecipe.objects, Contact: matchedBy('LastName', 'LastCase__c') } as MigrationRecipe['objects'];
    const controller = await createController(world, buildRecipe({ objects }));
    const errors = controller.plan.problems.filter(({ severity }) => severity === 'error').map(({ message }) => message);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('written or matched first');
  });

  it('holds back a record whose match key is a lookup that cannot be filled in yet', async () => {
    const world = buildWorld();
    const other = byName(world.source, 'Account', 'Name', 'Other company').Id;
    world.source.table('Account').get(world.ids.accounts[2])!.ParentId = other;
    world.target.seed('Account', [{ Name: 'Other company' }]);
    const recipe = accountsOnly(matchedBy('Name', 'ParentId'));
    const controller = await extracted(world, recipe);
    await controller.load();
    // Acme 0 -> Acme 2 -> Other company: each one waits for its parent, all within one load
    expect(outcomes(world, 'Account')).toEqual({ 'Acme 0': 'created', 'Acme 1': 'created', 'Acme 2': 'created' });
    const second = await extracted({ ...world, ledger: new MemoryLedger('run-2'), staging: new MemoryStagingStore() }, recipe);
    await second.load();
    expect(world.target.rows('Account')).toHaveLength(4);
  });

  it('does not insert a record while the parent it is matched on has failed', async () => {
    const world = buildWorld();
    const other = byName(world.source, 'Account', 'Name', 'Other company').Id;
    world.source.table('Account').get(world.ids.accounts[2])!.ParentId = other;
    world.target.seed('Account', [{ Name: 'Other company' }]);
    world.target.validate = (_, __, { Name }) => (Name === 'Acme 2' ? { code: 'REFUSED', message: 'No' } : null);
    const controller = await extracted(world, accountsOnly(matchedBy('Name', 'ParentId')));
    await controller.load();
    expect(outcomes(world, 'Account')).toEqual({ 'Acme 0': 'BLOCKED', 'Acme 1': 'BLOCKED', 'Acme 2': 'REFUSED' });
  });

  it('matches by Id without asking for made-up Ids', async () => {
    const world = buildWorld();
    world.source.seed('Account', [{ Id: 'new-account', Name: 'Acme new' }]);
    const queryPages = world.target.queryPages.bind(world.target);
    world.target.queryPages = async (soql, onPage) => {
      if (soql.includes('new-account')) {
        throw Object.assign(new Error('invalid ID field: new-account'), { status: 400, errorCode: 'INVALID_QUERY_FILTER_OPERATOR' });
      }
      return queryPages(soql, onPage);
    };
    const matchKeys: ObjectSettings['matchKeys'] = [{ kind: 'sameId' }, { kind: 'fields', fields: ['Name'] }];
    const controller = await extracted(world, accountsOnly({ writeMode: 'upsert', matchKeys }));
    expect(await controller.preview()).toMatchObject([{ insert: 4 }]);
    await controller.load();
    expect(byName(world.target, 'Account', 'Name', 'Acme new')).toBeTruthy();
  });
});
