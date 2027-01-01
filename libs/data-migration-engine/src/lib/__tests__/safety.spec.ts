import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import { checkMigration, MigrationController } from '../controller';
import { parseCsv, toCsv } from '../csv';
import { canCreate, getAllowedAmbiguousRules } from '../modes';
import { readPackageManifest } from '../package';
import { estimateApiCalls } from '../preview';
import { ScopeCounter } from '../scope-counts';
import { addMs, parseServerDate } from '../server-clock';
import { readSourceSnapshot } from '../snapshot';
import { to15 } from '../soql';
import type { CollectionResult, MigrationRecipe, ObjectSettings } from '../types';
import { MigrationPausedError } from '../types';
import { fakeDescribe, fakeField, FakeNetworkError, FakeOrg, fakeOrgInfo } from './fake-org';
import type { World } from './world';
import {
  approveAndLoad,
  buildRecipe,
  buildWorld,
  byName,
  confirmNewRecords,
  createController,
  ledgerRows,
  SOURCE_ORG,
  TARGET_ORG,
} from './world';

const accountsOnly = (Account: Partial<ObjectSettings> = {}, overrides: Partial<MigrationRecipe> = {}) =>
  buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account },
    ...overrides,
  });
const upsertByName: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] };
const withOptions = (options: Partial<MigrationRecipe['options']>) => ({ options }) as Partial<MigrationRecipe>;

async function extracted(world: World, recipe?: MigrationRecipe, timing?: Parameters<typeof createController>[2]) {
  const controller = await createController(world, recipe, timing);
  await controller.extract();
  return controller;
}

/** Fails the first write that `matches`, before or after it is stored */
function loseOnce(
  org: FakeOrg,
  when: 'beforeWrite' | 'afterWrite',
  wantedOp: string,
  wantedObject: string,
  onLost = () => undefined as void,
) {
  let lose = true;
  org[when] = (op: string, sobject: string) => {
    if (lose && op === wantedOp && sobject === wantedObject) {
      lose = false;
      onLost();
      throw new FakeNetworkError('connection reset');
    }
  };
}

/** What another tab does when it saves settings */
async function saveRecipe(world: World, recipe: MigrationRecipe) {
  await world.ledger.patchRun({ recipe });
}

describe('settings that come from someone else', () => {
  it.each([
    ['the record Id', { Id: '001tgt000000001AAA' }, 'not a field that can be written'],
    ['the type of the record', { attributes: 'User' }, 'not a field that can be written'],
    ['a field that does not exist', { Nope__c: 1 }, 'not a field that can be written'],
    ['a read-only field', { CreatedDate: '2020-01-01T00:00:00Z' }, 'read-only'],
    ['the same field twice', { Industry: 'A', industry: 'B' }, 'more than once'],
    ['a value that is not simple', { Industry: { a: 1 } }, 'must be text'],
  ])('refuses a fixed value for %s', async (_, constants, message) => {
    const controller = await createController(buildWorld(), accountsOnly({ ...upsertByName, constants }));
    expect(
      controller.plan.problems
        .filter(({ severity }) => severity === 'error')
        .map((problem) => problem.message)
        .join(),
    ).toContain(message);
    await expect(controller.extract()).rejects.toThrow();
  });

  it('refuses to copy two fields into one', async () => {
    const controller = await createController(buildWorld(), accountsOnly({ fieldMap: { Description: 'Name' } }));
    // Different types are dropped with a reason, the same type is a conflict
    expect(controller.plan.objects.Account.dropped.find(({ field }) => field === 'Description')?.reason).toContain('type differs');
    const world = buildWorld();
    const contactPlan = await createController(world, buildRecipe({ objects: { Contact: { fieldMap: { ReportsToId: 'AccountId' } } } }));
    expect(contactPlan.plan.problems.map(({ message }) => message).join()).toContain('are both copied to AccountId');
  });

  it('writes a fixed value and updates only the record that was matched', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const controller = await extracted(world, accountsOnly({ ...upsertByName, constants: { Industry: 'Fixed' } }));
    await controller.load();
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Fixed');
    expect(world.target.rows('Account').every(({ Industry }) => Industry === 'Fixed')).toBe(true);
    expect((await controller.verify()).mismatchCount).toBe(0);
  });
});

describe('who writes to which target record', () => {
  it('asks again when a decision and an automatic match meet on one record', async () => {
    const world = buildWorld();
    const [first, second] = world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const [acme1] = world.target.seed('Account', [{ Name: 'Acme 1', Industry: 'Mine' }]);
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.preview();
    const [waiting] = ledgerRows(world, 'Account').filter(({ state }) => state === 'needsDecision');
    expect(waiting.candidateTargetIds).toEqual([first, second]);
    await controller.decide([waiting.sourceId], { kind: 'target', targetId: acme1 });
    await controller.load();
    // The user's choice is honoured and the automatic match gives way
    const rows = ledgerRows(world, 'Account');
    expect(rows.find(({ name }) => name === 'Acme 0')).toMatchObject({ state: 'updated', targetId: acme1 });
    expect(rows.find(({ name }) => name === 'Acme 1')).toMatchObject({ state: 'needsDecision' });
  });

  it('does not let two records be pointed at one target, unless it is only used', async () => {
    const world = buildWorld();
    world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }, { Name: 'Acme 1' }, { Name: 'Acme 1' }]);
    const targetId = world.target.rows('Account')[0].Id;
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.preview();
    const waiting = ledgerRows(world, 'Account')
      .filter(({ state }) => state === 'needsDecision')
      .map(({ sourceId }) => sourceId);
    expect(waiting).toHaveLength(2);
    await expect(controller.decide(waiting, { kind: 'target', targetId })).rejects.toThrow('Only one record can update');
    expect(ledgerRows(world, 'Account').filter(({ decision }) => decision)).toHaveLength(0);
    await controller.decide([waiting[0]], { kind: 'target', targetId });
    await expect(controller.decide([waiting[1]], { kind: 'target', targetId })).rejects.toThrow('already used');
    await controller.decide([waiting[1]], { kind: 'link', targetId });
    await controller.load();
    const rows = await world.ledger.getRecords(waiting);
    expect(rows.map((row) => [row?.state, row?.targetId])).toEqual([
      ['updated', targetId],
      ['linked', targetId],
    ]);
  });

  it('refuses a decision about a record that was written in the meantime', async () => {
    const world = buildWorld();
    const stale = await extracted(world, accountsOnly());
    await stale.load();
    const { sourceId } = ledgerRows(world, 'Account')[0];
    await expect(stale.decide([sourceId], { kind: 'create' })).rejects.toThrow('settled in the meantime');
    await stale.load();
    expect(world.target.rows('Account')).toHaveLength(3);
  });

  it('refuses a record of another object', async () => {
    const world = buildWorld();
    world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.preview();
    const [{ sourceId }] = ledgerRows(world, 'Account').filter(({ state }) => state === 'needsDecision');
    await expect(controller.decide([sourceId], { kind: 'target', targetId: '003tgt000000001AAA' })).rejects.toThrow('not a Account record');
  });

  it('asks about new records that would be found by the same key the next time', async () => {
    const world = buildWorld();
    world.source.table('Account').get(world.ids.accounts[1])!.Name = 'Acme 0';
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.load();
    const waiting = ledgerRows(world, 'Account').filter(({ state }) => state === 'needsDecision');
    expect(waiting.map(({ error }) => error?.code)).toEqual(['DUPLICATE_KEY', 'DUPLICATE_KEY']);
    expect(world.target.rows('Account')).toHaveLength(1);
    await controller.decide(
      waiting.map(({ sourceId }) => sourceId),
      { kind: 'create' },
    );
    await approveAndLoad(controller);
    expect(world.target.rows('Account')).toHaveLength(3);
  });

  it('drops a decision when the matching settings change, but not the outcome of a lost request', async () => {
    const world = buildWorld();
    world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.preview();
    const [waiting] = ledgerRows(world, 'Account').filter(({ state }) => state === 'needsDecision');
    await controller.decide([waiting.sourceId], { kind: 'skip' });
    const changed = accountsOnly({ writeMode: 'create' });
    await saveRecipe(world, changed);
    const reopened = await createController(world, changed);
    await reopened.load();
    expect((await reopened.summary()).records.Account).toEqual({ created: 3 });

    const lostWorld = buildWorld();
    loseOnce(lostWorld.target, 'afterWrite', 'insert', 'Account');
    const lost = await extracted(lostWorld, accountsOnly());
    await lost.load();
    await lost.decide(
      ledgerRows(lostWorld, 'Account').map(({ sourceId }) => sourceId),
      { kind: 'skip' },
    );
    await saveRecipe(lostWorld, accountsOnly(upsertByName));
    const lostReopened = await createController(lostWorld, accountsOnly(upsertByName));
    await lostReopened.load();
    expect(lostWorld.target.rows('Account')).toHaveLength(3);
    expect((await lostReopened.summary()).records.Account).toEqual({ skipped: 3 });
  });
});

describe('the Bulk API', () => {
  const bulkRecipe = accountsOnly({}, withOptions({ bulkThreshold: 1 }));

  it('finds a batch whose receipt was lost and does not send it again', async () => {
    const world = buildWorld();
    let lose = true;
    world.target.afterBulkSubmit = () => {
      if (lose) {
        lose = false;
        throw new FakeNetworkError('connection reset');
      }
    };
    const controller = await extracted(world, bulkRecipe);
    await controller.load();
    expect(world.target.rows('Account')).toHaveLength(3);
    expect((await controller.summary()).records.Account).toEqual({ created: 3 });
  });

  it('sends a batch again that never arrived, in a new job', async () => {
    const world = buildWorld();
    let lose = true;
    world.target.beforeBulkSubmit = () => {
      if (lose) {
        lose = false;
        throw new FakeNetworkError('connection reset');
      }
    };
    const controller = await extracted(world, bulkRecipe);
    await controller.load();
    expect(world.target.rows('Account')).toHaveLength(3);
    expect(Array.from(world.target.jobs.values()).map(({ closed, batches }) => [closed, batches.length])).toEqual([
      [true, 0],
      [true, 1],
    ]);
  });

  it('pauses instead of guessing when the job cannot be looked up', async () => {
    const world = buildWorld();
    world.target.afterBulkSubmit = () => {
      throw new FakeNetworkError('connection reset');
    };
    const list = world.target.bulkListBatches.bind(world.target);
    world.target.bulkListBatches = async () => {
      throw new FakeNetworkError('still offline');
    };
    const controller = await extracted(world, bulkRecipe);
    await expect(controller.load()).rejects.toBeInstanceOf(MigrationPausedError);
    expect(await world.ledger.listBatches('sent')).toHaveLength(1);
    world.target.bulkListBatches = list;
    world.target.afterBulkSubmit = () => undefined;
    await controller.load();
    expect(world.target.rows('Account')).toHaveLength(3);
  });

  it('uses Collections for an object the Bulk API does not take', async () => {
    const world = buildWorld();
    world.target.refuseBulk = true;
    const controller = await extracted(world, bulkRecipe);
    await controller.load();
    expect((await controller.summary()).records.Account).toEqual({ created: 3 });
  });
});

describe('requests that got no answer', () => {
  it('waits until a slow insert can no longer arrive before it sends it again', async () => {
    const world = buildWorld();
    loseOnce(world.target, 'beforeWrite', 'insert', 'Account', () => {
      // The request is still running at Salesforce and commits after the first check
      setTimeout(() => world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Energy' }]), 5);
    });
    const controller = await extracted(world, accountsOnly(), { lostRequestMs: 2000, lostRequestPollMs: 2 });
    await controller.load();
    expect(world.target.rows('Account')).toHaveLength(1);
    expect((await controller.summary()).records.Account).toEqual({ unknown: 3 });
  });

  it('sends a request again that was turned away for being one too many, without waiting', async () => {
    const world = buildWorld();
    let refuse = true;
    world.target.beforeWrite = () => {
      if (refuse) {
        refuse = false;
        throw Object.assign(new Error('Too many requests'), { status: 429 });
      }
    };
    const controller = await extracted(world, accountsOnly(), { lostRequestMs: 60_000 });
    await controller.load();
    expect((await controller.summary()).records.Account).toEqual({ created: 3 });
  });

  it('does not write over a change made while the answer to an update was missing', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [
      { Name: 'Acme 0', Industry: 'Banking', Description: '{"a":1}', OwnerId: world.target.rows('User')[0].Id },
    ]);
    loseOnce(world.target, 'beforeWrite', 'update', 'Account', () => {
      world.target.table('Account').get(existing)!.Industry = 'Edited';
    });
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.load();
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Edited');
    const row = ledgerRows(world, 'Account').find(({ targetId }) => targetId === existing);
    expect(row).toMatchObject({ state: 'unknown', error: { code: 'CHANGED_MEANWHILE' }, candidateTargetIds: [existing] });
    await expect(controller.decide([row!.sourceId], { kind: 'create' })).rejects.toThrow('cannot be created');
    await controller.undo();
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Edited');
  });

  it('goes back to the first value when a record is updated after such a change', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [
      { Name: 'Acme 0', Industry: 'Banking', Description: '{"a":1}', OwnerId: world.target.rows('User')[0].Id },
    ]);
    loseOnce(world.target, 'beforeWrite', 'update', 'Account', () => {
      world.target.table('Account').get(existing)!.Industry = 'Automated';
    });
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.load();
    const row = ledgerRows(world, 'Account').find(({ targetId }) => targetId === existing);
    await controller.decide([row!.sourceId], { kind: 'target', targetId: existing });
    await approveAndLoad(controller);
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Energy');
    await controller.undo();
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Banking');
  });
});

describe('reading', () => {
  it('stores records, references and counts together', async () => {
    const world = buildWorld();
    const commitStaged = world.ledger.commitStaged.bind(world.ledger);
    let fail = true;
    world.ledger.commitStaged = async (rows, references, patch) => {
      if (fail) {
        fail = false;
        throw new Error('The tab was closed');
      }
      expect(rows.length).toBeGreaterThan(0);
      await commitStaged(rows, references, patch);
    };
    const controller = await createController(world, accountsOnly());
    await expect(controller.extract()).rejects.toThrow('closed');
    expect(world.ledger.records.size).toBe(0);
    expect(world.ledger.references.size).toBe(0);
    await controller.extract();
    await controller.load();
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').OwnerId).toBe(world.target.rows('User')[0].Id);
  });

  const limitedRecipe = () => {
    const recipe = buildRecipe();
    recipe.roots[0].children = [
      {
        id: 'contacts',
        sobject: 'Contact',
        via: { kind: 'child', field: 'AccountId', where: "Email != 'x'", limitPerParent: 1 },
        children: [],
      },
    ];
    return recipe;
  };

  it.each([
    ['the relationship has no name', false, true],
    ['the relationship has a name', true, true],
    ['Salesforce returns part of the children', true, false],
  ])('keeps the limit per parent when %s', async (_, hasName, nestedDone) => {
    const world = buildWorld();
    world.source.nestedDone = nestedDone;
    if (hasName) {
      Object.assign(world.source.describes.get('Account')!, {
        childRelationships: [{ childSObject: 'Contact', field: 'AccountId', relationshipName: 'Contacts' }],
      });
    }
    await extracted(world, limitedRecipe());
    expect(ledgerRows(world, 'Contact')).toHaveLength(3);
    expect(world.source.queries.some((soql) => soql.includes('FROM Contacts'))).toBe(hasName);
  });

  it('does not read a field the user left out, and says so when it is wanted later', async () => {
    const world = buildWorld();
    const without = accountsOnly({ fields: { mode: 'allExcept', names: ['Description'] } });
    await extracted(world, without);
    expect(world.source.queries.filter((soql) => / FROM Account/.test(soql)).join()).not.toContain('Description');
    expect(Array.from(world.staging.chunks.values()).join()).not.toContain('{\\"a\\":1}');
    await saveRecipe(world, accountsOnly());
    const reopened = await createController(world, accountsOnly());
    expect(reopened.plan.objects.Account.fields.some(({ source }) => source === 'Description')).toBe(false);
    expect(reopened.plan.objects.Account.dropped.find(({ field }) => field === 'Description')?.reason).toContain('not read');
  });

  it('masks emails only when asked to', async () => {
    const plain = buildWorld();
    await extracted(plain);
    expect(JSON.stringify(Array.from(plain.staging.chunks.values()))).toContain('lead0@example.com');
    const masked = buildWorld();
    await extracted(masked, buildRecipe(withOptions({ maskContactDetails: true })));
    expect(JSON.stringify(Array.from(masked.staging.chunks.values()))).not.toContain('lead0@example.com');
  });

  it('counts what will be read, with the filter the object itself has', async () => {
    const leads = new FakeOrg(fakeOrgInfo(SOURCE_ORG), [
      fakeDescribe('Lead', '00Q', [
        { name: 'LastName', nameField: true },
        { name: 'IsConverted', type: 'boolean' },
      ]),
    ]);
    leads.seed('Lead', [
      { LastName: 'A', IsConverted: true },
      { LastName: 'B', IsConverted: false },
    ]);
    const { counts } = await new ScopeCounter(leads).countScope([{ id: 'leads', sobject: 'Lead', via: { kind: 'root' }, children: [] }]);
    expect(counts.leads).toMatchObject({ status: 'counted', count: 1 });
  });
});

describe('opening a run again', () => {
  it('refuses another org and settings that are out of date, and changes nothing', async () => {
    const world = buildWorld();
    await extracted(world);
    const before = JSON.stringify(world.ledger.run);
    const otherTarget = new FakeOrg(fakeOrgInfo('00Doth000000001'), Array.from(world.target.describes.values()));
    await expect(createController({ ...world, target: otherTarget })).rejects.toThrow('another target org');
    const otherSource = new FakeOrg(fakeOrgInfo('00Dxxx000000001'), Array.from(world.source.describes.values()));
    await expect(createController({ ...world, source: otherSource })).rejects.toThrow('another source org');
    await expect(createController(world, buildRecipe({ name: 'Old copy' }))).rejects.toThrow('changed somewhere else');
    await createController(world);
    expect(JSON.stringify(world.ledger.run)).toBe(before);
  });

  it('writes and undoes without the source org', async () => {
    const world = buildWorld();
    await extracted(world);
    const snapshot = await readSourceSnapshot(world.staging);
    const offline = await MigrationController.create({
      ...snapshot!,
      recipe: buildRecipe(),
      source: null,
      target: world.target,
      ledger: world.ledger,
      staging: world.staging,
    });
    await offline.load();
    expect(world.target.rows('Contact')).toHaveLength(6);
    expect((await offline.verify()).mismatchCount).toBe(0);
    await offline.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
  });
});

describe('preview', () => {
  it('counts the way the load writes, for keys that include a lookup', async () => {
    const world = buildWorld();
    const recipe = buildRecipe({
      objects: {
        Account: upsertByName,
        Contact: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['LastName', 'AccountId'] }] },
      },
    });
    const [account] = world.target.seed('Account', [{ Name: 'Acme 1', Industry: 'Old' }]);
    world.target.seed('Contact', [{ LastName: 'Lead 1', Email: 'old@example.com', AccountId: account }]);
    const controller = await extracted(world, recipe);
    const preview = await controller.preview();
    const contacts = preview.find(({ sobject }) => sobject === 'Contact')!;
    expect(contacts).toMatchObject({ insert: 5, update: 1, needsDecision: 0 });
    expect(contacts.samples.update[0]).toMatchObject({
      name: 'Lead 1',
      matchedBy: 'LastName + AccountId',
      changes: [{ field: 'Email', from: 'old@example.com', to: 'lead1@example.com' }],
    });
    expect(preview.find(({ sobject }) => sobject === 'Account')).toMatchObject({
      insert: 2,
      update: 1,
      ownersReplaced: 0,
      lookupsEmpty: 1,
    });
    expect(world.target.calls).toEqual([]);
    expect(world.target.queries.join()).not.toContain('new:');
    await controller.load();
    expect((await controller.summary()).records.Contact).toEqual({ created: 5, updated: 1 });
  });

  it('includes what an earlier start did not write, and what is done', async () => {
    const world = buildWorld();
    let reject = true;
    world.target.validate = (_, sobject, { Name }) =>
      reject && sobject === 'Account' && Name === 'Acme 1' ? { code: 'NOPE', message: 'No' } : null;
    const controller = await extracted(world);
    await controller.load();
    reject = false;
    const preview = await controller.preview();
    expect(preview.find(({ sobject }) => sobject === 'Account')).toMatchObject({ done: 2, insert: 1 });
    expect(preview.find(({ sobject }) => sobject === 'Contact')).toMatchObject({ done: 4, insert: 2, blocked: 0 });
  });

  it('pauses before it updates a record that was not reviewed as an update', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0' }]);
    const controller = await extracted(world, accountsOnly(upsertByName));
    const [{ update, reviewId }] = await controller.preview();
    expect(update).toBe(1);
    const [late] = world.target.seed('Account', [{ Name: 'Acme 1' }]);
    await expect(controller.load({ approvedReview: reviewId })).rejects.toThrow('1 Account record is no longer as reviewed');
    // The one that is still as reviewed is written
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Energy');
    expect(world.target.table('Account').get(late)?.Industry).toBeUndefined();
    await approveAndLoad(controller);
    expect(world.target.table('Account').get(late)?.Industry).toBe('Energy');
  });
});

describe('continuing from the review', () => {
  it('writes the failed records the review counted, and still holds to what was approved', async () => {
    const world = buildWorld();
    let reject = true;
    world.target.validate = (_, sobject, { Name }) =>
      reject && sobject === 'Account' && Name === 'Acme 1' ? { code: 'NOPE', message: 'No' } : null;
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.load();
    reject = false;
    const [{ insert, update, reviewId }] = await controller.preview();
    expect({ insert, update }).toEqual({ insert: 1, update: 0 });

    const [late] = world.target.seed('Account', [{ Name: 'Acme 1' }]);
    await expect(controller.retry(undefined, { approvedReview: reviewId })).rejects.toThrow('1 Account record is no longer as reviewed');
    expect(world.target.table('Account').get(late)?.Industry).toBeUndefined();
    await approveAndLoad(controller);
    expect((await controller.summary()).records.Account).toEqual({ created: 2, updated: 1 });
  });
});

describe('failures that repeat', () => {
  it('pauses once when most records are rejected, and groups the reasons', async () => {
    const world = buildWorld(250);
    world.target.validate = (_, sobject, { Name }) =>
      sobject === 'Account' ? { code: 'FIELD_CUSTOM_VALIDATION_EXCEPTION', message: `"${Name}" is not allowed`, fields: ['Name'] } : null;
    const controller = await extracted(world, accountsOnly());
    await expect(controller.load()).rejects.toThrow('were rejected');
    expect(await world.ledger.countRecords({ states: ['pending'] })).toBe(50);
    const [group, ...others] = await controller.errorGroups();
    expect(others).toEqual([]);
    expect(group).toMatchObject({ sobject: 'Account', count: 200, fields: ['Name'], isLookupUpdate: false });
    await controller.load();
    expect((await controller.summary()).records.Account).toEqual({ failed: 250 });
  });

  it('reports what the target will reject before anything is written', async () => {
    const world = buildWorld();
    const account = world.target.describes.get('Account')!;
    account.fields = account.fields.map((field) => {
      switch (field.name) {
        case 'Industry':
          return fakeField({ name: 'Industry', type: 'picklist', picklistValues: ['Banking'] });
        case 'Description':
          return fakeField({ name: 'Description', type: 'textarea', length: 3 });
        default:
          return field;
      }
    });
    account.fields.push(fakeField({ name: 'Region__c', nillable: false }));
    const { issues } = await checkMigration(accountsOnly(), world.source, world.target);
    expect(issues.map(({ kind, field }) => [kind, field])).toEqual([['requiredMissing', 'Region__c']]);
    const controller = await extracted(world, accountsOnly());
    expect((await controller.preflight()).map(({ kind, field, count }) => [kind, field, count])).toEqual([
      ['requiredMissing', 'Region__c', 3],
      ['picklistValue', 'Industry', 3],
      ['tooLong', 'Description', undefined],
    ]);
  });
});

describe('undo', () => {
  it('says what it will take back before it does, and stops when that grew', async () => {
    const world = buildWorld();
    world.target.seed('Account', [{ Name: 'Acme 2', Industry: 'Banking' }]);
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.load();
    const plan = await controller.previewUndo();
    expect(plan).toEqual({
      deletes: 2,
      restores: 1,
      editedSince: 0,
      restoresEditedSince: 0,
      writtenLater: { count: 0, migrations: [] },
      heldBack: 0,
      heldBackWithOverwrite: 0,
      confirmedInserts: new Set(),
      alreadyUndone: 0,
      notFound: 0,
      unknown: 0,
      skippedOutcomes: { count: 0, updates: 0, secondRecords: 0, examples: [] },
      hiddenUpdates: 0,
      hiddenLater: { count: 0, migrations: [] },
      mayHideOthers: false,
      neededByLater: [],
      apiRequests: expect.any(Number),
      others: { deleted: 0, unlinked: 0, examples: [], keys: new Set(), unchecked: [] },
      records: new Map(
        ledgerRows(world, 'Account').map(({ targetId, state }) => [to15(targetId!), state === 'created' ? 'delete' : 'restore']),
      ),
    });
    const fewer = new Map(Array.from(plan.records).filter(([, planned], i) => planned === 'restore' || i > 0));
    expect(fewer.size).toBe(2);
    await expect(controller.undo({ confirmed: { records: fewer } })).rejects.toThrow('confirm again');
    expect(world.target.rows('Account')).toHaveLength(3);
    await controller.undo({ confirmed: plan });
    expect(world.target.rows('Account')).toHaveLength(1);
    await expect(controller.load()).rejects.toThrow('undone');
  });

  it('keeps an edit that was made before the written values were read back', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Banking' }]);
    world.target.afterWrite = (op) => {
      if (op === 'update') {
        Object.assign(world.target.table('Account').get(existing)!, { Industry: 'Edited', LastModifiedById: '005tgt000000099AAA' });
      }
    };
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.load();
    await controller.undo();
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Edited');
  });

  it('takes back a value automation changed while it was saved', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Banking' }]);
    world.target.automation = (_, record) => {
      record.Industry = String(record.Industry).toUpperCase();
    };
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.load();
    expect(world.target.table('Account').get(existing)?.Industry).toBe('ENERGY');
    expect((await controller.verify()).mismatchCount).toBeGreaterThan(0);
    world.target.automation = () => undefined;
    await controller.undo();
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Banking');
  });

  it('is not over while the outcome of a request is unknown', async () => {
    const world = buildWorld();
    loseOnce(world.target, 'afterWrite', 'insert', 'Contact');
    const controller = await extracted(world);
    await controller.load();
    await controller.undo();
    expect((await controller.summary()).run.phase).toBe('undoing');
    const unknown = ledgerRows(world, 'Contact').map(({ sourceId }) => sourceId);
    await expect(controller.decide(unknown, { kind: 'create' })).rejects.toThrow('being undone');
    await controller.decide(unknown, { kind: 'skip' });
    await controller.undo();
    // The contacts stay, so their accounts do too until the user lets those go as well
    expect(world.target.rows('Contact')).toHaveLength(6);
    const held = ledgerRows(world, 'Account');
    expect(held.map(({ error }) => error?.code)).toEqual(['STILL_REFERENCED', 'STILL_REFERENCED', 'STILL_REFERENCED']);
    await controller.decide(
      held.map(({ sourceId }) => sourceId),
      { kind: 'skip' },
    );
    expect((await controller.summary()).run.phase).toBe('undone');
  });

  it('works when an object is no longer in the plan', async () => {
    const world = buildWorld();
    const controller = await extracted(world);
    await controller.load();
    const smaller = accountsOnly();
    await saveRecipe(world, smaller);
    const reopened = await createController(world, smaller);
    await reopened.undo();
    expect(world.target.rows('Contact')).toHaveLength(0);
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  it('forgets the records it deleted, so the next migration creates them', async () => {
    const world = buildWorld();
    const recipe = accountsOnly({ writeMode: 'upsert', matchKeys: [{ kind: 'previousRun' }] });
    const controller = await extracted(world, recipe);
    await confirmNewRecords(controller);
    await controller.load();
    expect(world.idMap.map.size).toBe(3);
    await controller.undo();
    expect(world.idMap.map.size).toBe(0);
  });
});

describe('references', () => {
  it('follows the record type choice', async () => {
    const recordTypeField = { name: 'RecordTypeId', type: 'reference', referenceTo: ['RecordType'] };
    const describes = () => [
      fakeDescribe('Account', '001', [{ name: 'Name', nameField: true, nillable: false }, recordTypeField]),
      fakeDescribe('RecordType', '012', [
        { name: 'Name', nameField: true },
        { name: 'DeveloperName' },
        { name: 'SobjectType' },
        { name: 'NamespacePrefix' },
        { name: 'IsActive', type: 'boolean' },
      ]),
    ];
    const source = new FakeOrg(fakeOrgInfo(SOURCE_ORG), describes());
    const [recordTypeId] = source.seed('RecordType', [{ Name: 'Gone', DeveloperName: 'Gone', SobjectType: 'Account', IsActive: true }]);
    source.seed('Account', [{ Name: 'Acme', RecordTypeId: recordTypeId }]);
    const build = (): World => ({ ...buildWorld(), source, target: new FakeOrg(fakeOrgInfo(TARGET_ORG), describes()) });
    const run = async (onUnresolved: 'empty' | 'block') => {
      const world = build();
      const controller = await extracted(world, accountsOnly({}, { references: { RecordType: { onUnresolved } } }));
      await controller.load();
      return (await controller.summary()).records.Account;
    };
    expect(await run('empty')).toEqual({ created: 1 });
    expect(await run('block')).toEqual({ blocked: 1 });

    // A record that is in the target already keeps its record type, also when one was chosen for the others
    const world = build();
    const [current, chosen] = world.target.seed('RecordType', [{ Name: 'Current' }, { Name: 'Chosen' }]);
    const accountDescribe = await world.target.describe('Account');
    accountDescribe.recordTypeInfos = [{ recordTypeId: chosen, available: true }] as typeof accountDescribe.recordTypeInfos;
    world.target.describe = async (sobject) =>
      sobject === 'Account' ? accountDescribe : FakeOrg.prototype.describe.call(world.target, sobject);
    world.target.seed('Account', [{ Name: 'Acme', RecordTypeId: current }]);
    source.seed('Account', [{ Name: 'Acme new', RecordTypeId: recordTypeId }]);
    const references = { RecordType: { onUnresolved: 'fixed' as const, fixedTargetId: chosen } };
    const controller = await extracted(world, accountsOnly(upsertByName, { references }));
    await confirmNewRecords(controller);
    await controller.load();
    expect(world.target.rows('Account').map(({ Name, RecordTypeId }) => [Name, RecordTypeId])).toEqual([
      ['Acme', current],
      ['Acme new', chosen],
    ]);
  });

  it('finds a price book entry by product, price book and currency', async () => {
    const describes = () => [
      fakeDescribe('Line__c', 'a01', [
        { name: 'Name', nameField: true },
        { name: 'PricebookEntryId', type: 'reference', referenceTo: ['PricebookEntry'], nillable: false },
      ]),
      fakeDescribe('PricebookEntry', '01u', [
        { name: 'Name', nameField: true, createable: false },
        { name: 'ProductCode', createable: false },
        { name: 'CurrencyIsoCode' },
        { name: 'Pricebook2Id', type: 'reference', referenceTo: ['Pricebook2'] },
      ]),
      fakeDescribe('Pricebook2', '01s', [
        { name: 'Name', nameField: true },
        { name: 'IsStandard', type: 'boolean' },
      ]),
    ];
    const source = new FakeOrg(fakeOrgInfo(SOURCE_ORG), describes());
    const target = new FakeOrg(fakeOrgInfo(TARGET_ORG), describes());
    const seedEntries = (org: FakeOrg) => {
      const [standard, partner] = org.seed('Pricebook2', [
        { Name: 'Standard', IsStandard: true },
        { Name: 'Partner', IsStandard: false },
      ]);
      return org.seed(
        'PricebookEntry',
        [standard, partner].flatMap((Pricebook2Id) =>
          ['USD', 'EUR'].map((CurrencyIsoCode) => ({ Name: 'Widget', ProductCode: 'W-1', CurrencyIsoCode, Pricebook2Id })),
        ),
      );
    };
    const sourceEntries = seedEntries(source);
    const targetEntries = seedEntries(target);
    source.seed('Line__c', [{ Name: 'Line', PricebookEntryId: sourceEntries[3] }]);
    const world: World = { ...buildWorld(), source, target };
    const controller = await extracted(
      world,
      buildRecipe({ roots: [{ id: 'lines', sobject: 'Line__c', via: { kind: 'root' }, children: [] }] }),
    );
    await controller.load();
    expect(target.rows('Line__c')[0].PricebookEntryId).toBe(targetEntries[3]);
  });

  it('does not accept a chosen record that is gone', async () => {
    const world = buildWorld();
    const [chosen] = world.target.seed('Account', [{ Name: 'Elsewhere' }]);
    const controller = await extracted(
      world,
      buildRecipe({ roots: [{ id: 'contacts', sobject: 'Contact', via: { kind: 'root', where: "LastName = 'Lead 1'" }, children: [] }] }),
    );
    await controller.overrideReference(world.ids.accounts[1], { id: chosen });
    await controller.resolve();
    expect(world.ledger.references.get(world.ids.accounts[1])).toMatchObject({ method: 'override', targetId: chosen });
    world.target.table('Account').delete(chosen);
    await controller.resolve();
    expect(world.ledger.references.get(world.ids.accounts[1])).toMatchObject({ state: 'unresolved', targetId: null });
  });
});

describe('activated orders', () => {
  it.each(['Draft', 'Entwurf'])('creates them as %s, activates them after their products, and takes them back', async (draft) => {
    const describes = () => [
      fakeDescribe('Order', '801', [
        { name: 'Name', nameField: true },
        { name: 'Status', type: 'picklist', nillable: false, picklistValues: [draft, 'Activated'] },
        { name: 'StatusCode', type: 'picklist', createable: false, updateable: false },
      ]),
      fakeDescribe('OrderItem', '802', [
        { name: 'Name', nameField: true },
        { name: 'OrderId', type: 'reference', referenceTo: ['Order'], nillable: false, updateable: false },
      ]),
    ];
    const source = new FakeOrg(fakeOrgInfo(SOURCE_ORG), describes());
    const target = new FakeOrg(fakeOrgInfo(TARGET_ORG), describes());
    const [orderId] = source.seed('Order', [{ Name: 'Active', Status: 'Activated', StatusCode: 'A' }]);
    source.seed('OrderItem', [{ Name: 'Item', OrderId: orderId }]);
    target.validate = (op, sobject, record) => {
      const isActivated =
        sobject === 'Order' ? op === 'insert' && record.Status === 'Activated' : target.rows('Order')[0].Status === 'Activated';
      return isActivated ? { code: 'FAILED_ACTIVATION', message: 'Activated' } : null;
    };
    const world: World = { ...buildWorld(), source, target };
    const controller = await extracted(
      world,
      buildRecipe({
        roots: [
          {
            id: 'orders',
            sobject: 'Order',
            via: { kind: 'root' },
            children: [{ id: 'items', sobject: 'OrderItem', via: { kind: 'child', field: 'OrderId' }, children: [] }],
          },
        ],
      }),
    );
    await controller.load();
    expect((await controller.summary()).records).toEqual({ Order: { created: 1 }, OrderItem: { created: 1 } });
    expect(target.rows('Order')[0].Status).toBe('Activated');
    target.beforeWrite = (op, sobject) => {
      if (op === 'delete' && sobject === 'Order') {
        expect(target.rows('Order')[0].Status).toBe(draft);
      }
    };
    await controller.undo();
    expect(target.rows('Order')).toHaveLength(0);
  });
});

describe('packages', () => {
  async function exportFiles(world: World) {
    const files = new Map<string, string>();
    const controller = await extracted(world);
    await controller.exportPackage({ writeText: async (name, text) => void files.set(name, text) });
    return files;
  }

  async function importFiles(world: World, files: Map<string, string>) {
    const reader = { readText: async (name: string) => files.get(name) ?? null };
    const { manifest, sourceDescribes } = await readPackageManifest(reader);
    const controller = await MigrationController.create({
      recipe: manifest.recipe,
      source: null,
      sourceDescribes,
      keyPrefixes: manifest.keyPrefixes,
      target: world.target,
      ledger: new MemoryLedger('import'),
      staging: new MemoryStagingStore(),
    });
    await controller.importPackage(reader, manifest);
    return controller;
  }

  it('names every row that cannot be read instead of leaving it out', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    const [header, ...rows] = parseCsv(files.get('Account.csv')!);
    const idColumn = header.indexOf('Id');
    rows[1][idColumn] = '';
    rows[2][idColumn] = rows[0][idColumn];
    files.set('Account.csv', toCsv(header, [...rows, header.map(() => '')]));
    await expect(importFiles(world, files)).rejects.toThrow(/2 problems[\s\S]*Account\.csv, row 3[\s\S]*Account\.csv, row 4/);
  });

  it('protects every cell a spreadsheet could run, and reads it back unchanged', async () => {
    const world = buildWorld();
    world.source.table('User').get(world.source.rows('User')[1].Id)!.Name = '=cmd()';
    world.source.table('Account').get(world.ids.accounts[0])!.Name = 'Acme 0';
    world.source.table('Account').get(world.ids.accounts[0])!.Description = '@SUM(A1)';
    const files = await exportFiles(world);
    expect(files.get('_references.csv')).toContain("'=cmd()");
    files.forEach((text, name) => {
      if (name.endsWith('.csv')) {
        parseCsv(text).forEach((row) => row.forEach((cell) => expect(cell).not.toMatch(/^[=+\-@]/)));
      }
    });
    const controller = await importFiles(world, files);
    await controller.load();
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').Description).toBe('@SUM(A1)');
  });
});

const HOUR = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const otherUser = '005tgt000000099AAA';
const contactsByEmail: Partial<MigrationRecipe> = {
  roots: [
    {
      id: 'accounts',
      sobject: 'Account',
      via: { kind: 'root', where: "Name = 'Acme 1'" },
      children: [{ id: 'contacts', sobject: 'Contact', via: { kind: 'child', field: 'AccountId' }, children: [] }],
    },
  ],
  objects: { Contact: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Email'] }] } },
};

/** Changes the results of the first request that `matches`, after it was stored */
function changeResultsOnce(
  org: FakeOrg,
  wantedOp: string,
  wantedObject: string,
  change: (results: CollectionResult[]) => CollectionResult[],
  isStored = true,
) {
  const collections = org.collections.bind(org);
  let isDone = false;
  org.collections = async (op, sobject, records) => {
    if (isDone || op !== wantedOp || sobject !== wantedObject) {
      return collections(op, sobject, records);
    }
    isDone = true;
    return change(isStored ? await collections(op, sobject, records) : records.map(({ Id }) => ({ id: Id, success: true, errors: [] })));
  };
}

describe('undo of records that were edited', () => {
  /** An undo that is paused after the cases are gone and before the accounts are looked at */
  async function pausedUndo() {
    const world = buildWorld();
    const controller = await extracted(world);
    await controller.load();
    world.target.afterWrite = (op, sobject) => {
      if (op === 'delete' && sobject === 'Case') {
        controller.pause();
      }
    };
    await expect(controller.undo()).rejects.toBeInstanceOf(MigrationPausedError);
    world.target.afterWrite = () => undefined;
    expect(world.target.rows('Account')).toHaveLength(3);
    return { world, controller };
  }

  it('keeps a record edited while the undo was paused', async () => {
    const { world, controller } = await pausedUndo();
    Object.assign(byName(world.target, 'Account', 'Name', 'Acme 0'), { LastModifiedById: otherUser, Industry: 'Edited' });
    expect(await controller.previewUndo()).toMatchObject({ editedSince: 1 });
    await controller.undo();
    // Acme 0 looks up to Acme 2, which would empty that lookup if it was deleted
    expect(world.target.rows('Account').map(({ Name }) => Name)).toEqual(['Acme 0', 'Acme 2']);
    expect((await controller.summary()).run.phase).toBe('undoing');
    expect(ledgerRows(world, 'Account').find(({ name }) => name === 'Acme 0')).toMatchObject({
      state: 'undoFailed',
      error: { code: 'CHANGED_SINCE' },
    });
    // Still protected on the next attempt, and gone once the user asks for it
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(2);
    await controller.undo({ overwriteChanges: true });
    expect(world.target.rows('Account')).toHaveLength(0);
    expect((await controller.summary()).run.phase).toBe('undone');
  });

  it('deletes a record edited during the pause when changes may be overwritten', async () => {
    const { world, controller } = await pausedUndo();
    Object.assign(byName(world.target, 'Account', 'Name', 'Acme 0'), { LastModifiedById: otherUser });
    await controller.undo({ overwriteChanges: true });
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  it('keeps a record edited after its delete was refused', async () => {
    const world = buildWorld();
    const controller = await extracted(world, accountsOnly());
    await controller.load();
    const refuse = (results: CollectionResult[]) =>
      results.map(() => ({ id: null, success: false, errors: [{ code: 'DELETE_FAILED', message: 'Locked' }] }));
    changeResultsOnce(world.target, 'delete', 'Account', refuse, false);
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(3);
    Object.assign(byName(world.target, 'Account', 'Name', 'Acme 1'), { LastModifiedById: otherUser });
    await controller.undo();
    // Acme 1 looks up to Acme 0, which looks up to Acme 2
    expect(ledgerRows(world, 'Account').map(({ name, error }) => [name, error?.code])).toEqual([
      ['Acme 0', 'STILL_REFERENCED'],
      ['Acme 1', 'CHANGED_SINCE'],
      ['Acme 2', 'STILL_REFERENCED'],
    ]);
    expect(world.target.rows('Account')).toHaveLength(3);
  });

  it('keeps a record edited after the check at the start, right before it is deleted', async () => {
    const world = buildWorld();
    const controller = await extracted(world);
    await controller.load();
    world.target.afterWrite = (op, sobject) => {
      if (op === 'delete' && sobject === 'Contact') {
        Object.assign(byName(world.target, 'Account', 'Name', 'Acme 2'), { LastModifiedById: otherUser });
      }
    };
    await controller.undo();
    expect(world.target.rows('Account').map(({ Name }) => Name)).toEqual(['Acme 2']);
  });

  it('tells its own changes to a parent from an edit by the same user between two attempts', async () => {
    const world = buildWorld();
    const controller = await extracted(world);
    await controller.load();
    // The load was hours ago
    world.ledger.batches.forEach((batch) => (batch.sentAtServerMs = batch.settledAtServerMs = parseServerDate(hoursAgo(5))));
    ['Account', 'Contact', 'Case', 'Detail__c'].forEach((sobject) =>
      world.target.rows(sobject).forEach((record) => (record.LastModifiedDate = hoursAgo(5))),
    );
    world.target.afterWrite = (op, sobject) => {
      if (op === 'delete' && sobject === 'Case') {
        // Rollups change the accounts when a child is deleted
        world.target.rows('Account').forEach((record) => (record.LastModifiedDate = new Date().toISOString()));
        controller.pause();
      }
    };
    await expect(controller.undo()).rejects.toBeInstanceOf(MigrationPausedError);
    world.target.afterWrite = () => undefined;
    const [{ startedAtServerMs, endedAtServerMs }] = world.ledger.run.undoWindows!;
    await world.ledger.patchRun({
      undoWindows: [{ startedAtServerMs: addMs(startedAtServerMs, -2 * HOUR), endedAtServerMs: addMs(endedAtServerMs, -2 * HOUR) }],
    });
    world.target.rows('Account').forEach((record) => (record.LastModifiedDate = hoursAgo(2)));
    byName(world.target, 'Account', 'Name', 'Acme 0').LastModifiedDate = hoursAgo(1);
    await controller.undo();
    expect(ledgerRows(world, 'Account').map(({ name, error }) => [name, error?.code])).toEqual([
      ['Acme 0', 'CHANGED_SINCE'],
      ['Acme 1', undefined],
      ['Acme 2', 'STILL_REFERENCED'],
    ]);
  });

  it('deletes records that were created with the audit fields of the source, unless they were edited', async () => {
    const world = buildWorld();
    const [ada] = world.source.rows('User');
    // The migration runs as somebody other than the user the records were last modified by
    const [userId] = world.target.seed('User', [{ Name: 'Admin', IsActive: true }]);
    world.target.orgInfo = { ...world.target.orgInfo, userId };
    const account = world.target.describes.get('Account')!;
    account.fields = account.fields.map((field) =>
      ['CreatedDate', 'CreatedById', 'LastModifiedDate', 'LastModifiedById'].includes(field.name) ? { ...field, createable: true } : field,
    );
    world.source
      .rows('Account')
      .forEach((record) =>
        Object.assign(record, { CreatedById: ada.Id, LastModifiedById: ada.Id, LastModifiedDate: '2020-01-01T00:00:00.000Z' }),
      );
    const recipe = accountsOnly({ fields: { mode: 'allExcept', names: ['ParentId'] } }, withOptions({ preserveAuditFields: true }));
    const controller = await extracted(world, recipe);
    await controller.load();
    const [first] = world.target.rows('Account');
    expect(first).toMatchObject({ LastModifiedById: world.target.rows('User')[0].Id, LastModifiedDate: '2020-01-01T00:00:00.000Z' });
    first.LastModifiedDate = new Date().toISOString();
    expect(await controller.previewUndo()).toMatchObject({ deletes: 3, editedSince: 1 });
    await controller.undo();
    expect(world.target.rows('Account')).toEqual([first]);
  });
});

describe('the history of earlier migrations', () => {
  const previousRun = accountsOnly({ writeMode: 'upsert', matchKeys: [{ kind: 'previousRun' }] });

  it.each([
    ['older', 0],
    ['newer', 1],
  ])('undo of the %s of two runs leaves the records of the other one remembered', async (_, undone) => {
    const world = buildWorld();
    const first = await extracted(world, accountsOnly());
    await first.load();
    const secondWorld = { ...world, ledger: new MemoryLedger('run-2'), staging: new MemoryStagingStore() };
    const second = await extracted(secondWorld, accountsOnly());
    await second.load();
    await [first, second][undone].undo();
    const kept = ledgerRows(undone ? world : secondWorld).map(({ targetId }) => targetId);
    expect(Array.from(world.idMap.map.values())).toEqual(kept);
    const third = await extracted({ ...world, ledger: new MemoryLedger('run-3'), staging: new MemoryStagingStore() }, previousRun);
    expect(await third.preview()).toMatchObject([{ insert: 0 }]);
  });

  it('does not remember a record again that the older of two runs already deleted', async () => {
    const world = buildWorld();
    const first = await extracted(world, accountsOnly());
    await first.load();
    const second = await extracted({ ...world, ledger: new MemoryLedger('run-2'), staging: new MemoryStagingStore() }, accountsOnly());
    await second.load();
    await first.undo();
    await second.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
    expect(world.idMap.map.size).toBe(0);
  });

  it('remembers an update whose response was lost', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    loseOnce(world.target, 'afterWrite', 'update', 'Account');
    const controller = await extracted(world, accountsOnly({ ...upsertByName, writeMode: 'update' }));
    await controller.load();
    expect(Array.from(world.idMap.map.values())).toEqual([existing]);
  });
});

describe('what was approved', () => {
  /** As if the review had left out that existing records get a lookup later */
  const forgetLookupReview = async (world: World, sobject: string) =>
    world.ledger.updateRecords(
      ledgerRows(world, sobject)
        .filter(({ review }) => review?.action === 'update')
        .map(({ sourceId, review }) => ({ sourceId, patch: { review: { ...review!, action: 'unchanged', changeKeys: undefined } } })),
    );

  it('stays in force after the pause that follows the first batch', async () => {
    const world = buildWorld();
    const recipe = buildRecipe({
      ...withOptions({ canary: true }),
      objects: { Contact: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Email'] }] } },
    });
    const controller = await extracted(world, recipe);
    await expect(approveAndLoad(controller)).rejects.toThrow('first batch');
    expect((await controller.summary()).run.needsReview).toBeUndefined();
    const [late] = world.target.seed('Contact', [{ LastName: 'Mine', Email: 'lead1@example.com' }]);
    await expect(controller.load()).rejects.toThrow('1 Contact record is no longer as reviewed');
    expect(world.target.table('Contact').get(late)?.LastName).toBe('Mine');
    await expect(controller.load()).rejects.toThrow('reviewed');
    await expect(controller.retry()).rejects.toThrow('reviewed');
    expect(await approveAndLoad(controller)).toMatchObject([{ sobject: 'Account' }, { sobject: 'Contact', update: 1 }, {}, {}]);
    expect(world.target.table('Contact').get(late)?.LastName).toBe('Lead 1');
    expect((await controller.summary()).run.needsReview).toBeUndefined();
  });

  it('holds for what is left after a pause', async () => {
    const world = buildWorld();
    const existing = world.target.seed('Account', [{ Name: 'Acme 0' }]);
    const controller = await extracted(world, accountsOnly(upsertByName, withOptions({ canary: true, batchSize: 1 })));
    world.target.afterWrite = (op) => {
      // Updates of a group go first, so this is the batch after the first one
      if (op === 'insert') {
        controller.pause();
      }
    };
    await expect(approveAndLoad(controller)).rejects.toThrow('first batch');
    await expect(controller.load()).rejects.toThrow('paused');
    expect(world.target.table('Account').get(existing[0])?.Industry).toBe('Energy');
    // Only new records were approved from here on, so an update of one that is there by now is not
    await world.ledger.updateRecords(
      ledgerRows(world, 'Account')
        .filter(({ state }) => state === 'created')
        .map(({ sourceId }) => ({ sourceId, patch: { state: 'pending' as const, targetId: null } })),
    );
    world.target.rows('Account').forEach((record) => (record.Description = 'Changed'));
    await expect(controller.load()).rejects.toThrow('1 Account record is no longer as reviewed');
  });

  it('is void once settings, a decision or a lookup change after writing started', async () => {
    const world = buildWorld();
    world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const recipe = accountsOnly(upsertByName);
    const controller = await extracted(world, recipe);
    await world.ledger.updateRecipe((current) => ({ ...current, name: 'Before writing' }));
    expect(world.ledger.run.needsReview).toBeUndefined();
    await world.ledger.updateRecipe(() => recipe);
    const needsReview = async () => {
      const value = world.ledger.run.needsReview;
      await world.ledger.patchRun({ needsReview: undefined });
      return value;
    };
    await controller.load();
    const [waiting] = ledgerRows(world, 'Account').filter(({ state }) => state === 'needsDecision');
    await controller.decide([waiting.sourceId], { kind: 'target', targetId: waiting.candidateTargetIds![0] });
    expect(await needsReview()).toBe(true);
    const [reference] = Array.from(world.ledger.references.values());
    await controller.overrideReference(reference.sourceId, null);
    expect(await needsReview()).toBe(true);
    await world.ledger.updateRecipe((current) => current);
    expect(await needsReview()).toBeUndefined();
    await world.ledger.updateRecipe((current) => ({ ...current, objects: {} }));
    expect(await needsReview()).toBe(true);
  });

  it('covers a lookup that is filled in later on a record that needs no other change', async () => {
    const world = buildWorld();
    world.source.table('Account').get(world.ids.accounts[1])!.ParentId = null;
    const [lead] = world.target.seed('Contact', [{ LastName: 'Lead 1', Email: 'lead1@example.com' }]);
    const controller = await extracted(world, buildRecipe(contactsByEmail));
    const preview = await controller.preview();
    const contacts = preview.find(({ sobject }) => sobject === 'Contact')!;
    expect(contacts).toMatchObject({ insert: 1, update: 1, unchanged: 0 });
    expect(contacts.samples.update[0].changes).toEqual([{ field: 'AccountId', from: null, to: 'The migrated record' }]);
    await forgetLookupReview(world, 'Contact');
    await expect(controller.load({ approvedReview: contacts.reviewId })).rejects.toThrow('1 Contact record is no longer as reviewed');
    expect(world.target.table('Contact').get(lead)?.AccountId).toBeUndefined();
    await approveAndLoad(controller);
    expect(world.target.table('Contact').get(lead)?.AccountId).toBe(byName(world.target, 'Account', 'Name', 'Acme 1').Id);
  });

  it('covers an existing record that is moved under a new parent of the same object', async () => {
    const world = buildWorld();
    const user = world.target.rows('User')[0].Id;
    world.source.table('Account').get(world.ids.accounts[1])!.ParentId = null;
    world.source.table('Account').get(world.ids.accounts[2])!.OwnerId = world.source.rows('User')[0].Id;
    // Acme 0 exists and is the same but for its parent, Acme 2, which does not
    const [acme0] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Energy', Description: '{"a":1}', OwnerId: user }]);
    const controller = await extracted(world, accountsOnly(upsertByName));
    const [preview] = await controller.preview();
    expect(preview).toMatchObject({ insert: 2, update: 1, unchanged: 0, lookupUpdates: 1 });
    expect(estimateApiCalls(controller.recipe, [preview])).toBeGreaterThan(
      estimateApiCalls(controller.recipe, [{ ...preview, lookupUpdates: 0 }]),
    );
    await forgetLookupReview(world, 'Account');
    await expect(controller.load({ approvedReview: preview.reviewId })).rejects.toThrow('1 Account record is no longer as reviewed');
    expect(world.target.table('Account').get(acme0)?.ParentId).toBeUndefined();
    // Left over from the earlier start, and still counted
    expect(await approveAndLoad(controller)).toMatchObject([{ update: 1, done: 2 }]);
    expect(world.target.table('Account').get(acme0)?.ParentId).toBe(byName(world.target, 'Account', 'Name', 'Acme 2').Id);
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(1);
    expect(world.target.table('Account').get(acme0)?.ParentId).toBeNull();
  });

  it('does not count a lookup that already points at the right record', async () => {
    const world = buildWorld();
    const recipe = accountsOnly(upsertByName);
    await (await extracted(world, recipe)).load();
    const again = await extracted({ ...world, ledger: new MemoryLedger('run-2'), staging: new MemoryStagingStore() }, recipe);
    expect(await approveAndLoad(again)).toMatchObject([{ insert: 0, update: 0, unchanged: 3 }]);
    expect((await again.summary()).run).toMatchObject({ phase: 'loaded', status: 'done' });
  });
});

describe('what a write mode allows', () => {
  it.each(['useExisting', 'update'] as const)('never creates a record with %s, whatever the recipe says', async (writeMode) => {
    expect(canCreate(writeMode)).toBe(false);
    expect(getAllowedAmbiguousRules(writeMode)).not.toContain('createNew');
    const world = buildWorld();
    world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const controller = await extracted(world, accountsOnly({ ...upsertByName, writeMode, onAmbiguous: 'createNew' }));
    expect(await controller.preview()).toMatchObject([{ insert: 0, needsDecision: 1, skip: 2 }]);
    const [waiting] = ledgerRows(world, 'Account').filter(({ state }) => state === 'needsDecision');
    await expect(controller.decide([waiting.sourceId], { kind: 'create' })).rejects.toThrow('not created with these settings');
    // Stored by an earlier version
    await world.ledger.updateRecords([{ sourceId: waiting.sourceId, patch: { state: 'pending', decision: { kind: 'create' } } }]);
    await controller.load();
    expect(world.target.rows('Account')).toHaveLength(2);
  });

  it('stores an update as a link in a mode that only links', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const controller = await extracted(world, accountsOnly({ ...upsertByName, writeMode: 'insertIfAbsent' }));
    await controller.preview();
    const [{ sourceId }] = ledgerRows(world, 'Account').filter(({ state }) => state === 'needsDecision');
    await controller.decide([sourceId], { kind: 'target', targetId: existing });
    expect(world.ledger.records.get(sourceId)?.decision).toEqual({ kind: 'link', targetId: existing });
  });
});

describe('fixed values for lookups that are not found', () => {
  it('writes nothing while the record to use is not chosen', async () => {
    const world = buildWorld();
    const users = { onUnresolved: 'fixed', onInactive: 'treatAsUnresolved' } as const;
    const controller = await extracted(world, accountsOnly({}, { users }));
    expect(await controller.preflight()).toMatchObject([{ kind: 'policyIncomplete', sobject: 'User' }]);
    await expect(controller.load()).rejects.toThrow('User');
    await expect(controller.retry()).rejects.toThrow('User');
    expect(world.target.calls).toEqual([]);
    expect((await controller.summary()).run).toMatchObject({ phase: 'resolved', status: 'idle' });
    expect(await controller.preview()).toMatchObject([{ insert: 2, blocked: 1 }]);
  });

  it('does not ask for a record nothing needs', async () => {
    const world = buildWorld();
    const users = { onUnresolved: 'fixed', onInactive: 'treatAsUnresolved' } as const;
    const recipe = accountsOnly(
      { fields: { mode: 'allExcept', names: ['OwnerId'] } },
      { users, references: { Contact: { onUnresolved: 'fixed' } } },
    );
    const controller = await extracted(world, recipe);
    expect(await controller.preflight()).toEqual([]);
    await controller.load();
    expect((await controller.summary()).records.Account).toEqual({ created: 3 });
  });
});

describe('outcomes that are not known', () => {
  it('links the record a lost insert became, and still fills in the lookups it left out', async () => {
    const world = buildWorld();
    world.target.automation = (_, record) => {
      record.Industry = 'Set by a flow';
    };
    loseOnce(world.target, 'afterWrite', 'insert', 'Account');
    const controller = await extracted(world, accountsOnly({ fields: { mode: 'allExcept', names: ['Industry'] } }));
    await controller.load();
    const waiting = ledgerRows(world, 'Account').map(({ sourceId }) => sourceId);
    world.source.table('Account').clear();
    world.target.rows('Account').forEach((record) => (record.Description = 'Edited'));
    expect(await controller.acceptSuggestedTargets(waiting)).toBe(3);
    await approveAndLoad(controller);
    expect(world.target.rows('Account').map(({ Description }) => Description)).toEqual(['Edited', 'Edited', 'Edited']);
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').ParentId).toBe(byName(world.target, 'Account', 'Name', 'Acme 2').Id);
    // Confirmed as created by this run, so undo takes them back like any other
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  it('is over once everything that could not be undone is left as it is', async () => {
    const world = buildWorld();
    loseOnce(world.target, 'afterWrite', 'insert', 'Contact');
    const controller = await extracted(world);
    await controller.load();
    Object.assign(byName(world.target, 'Account', 'Name', 'Acme 0'), { LastModifiedById: otherUser });
    await controller.undo();
    const unknown = ledgerRows(world, 'Contact').map(({ sourceId }) => sourceId);
    await controller.decide(unknown, { kind: 'skip' });
    expect(world.ledger.run.phase).toBe('undoing');
    const edited = ledgerRows(world, 'Account').filter(({ error }) => error?.code === 'CHANGED_SINCE');
    expect(edited).toHaveLength(1);
    await expect(controller.decide([edited[0].sourceId], { kind: 'create' })).rejects.toThrow('left as it is');
    await controller.decide([edited[0].sourceId], { kind: 'skip' });
    // The contacts that may have been written stay, and hold their accounts
    expect(world.ledger.run.phase).toBe('undoing');
    const held = ledgerRows(world, 'Account').filter(({ state }) => state === 'undoFailed');
    expect(held.map(({ error }) => error?.code)).toEqual(['STILL_REFERENCED', 'STILL_REFERENCED']);
    await controller.decide(
      held.map(({ sourceId }) => sourceId),
      { kind: 'skip' },
    );
    expect(world.ledger.run).toMatchObject({ phase: 'undone', status: 'idle' });
    // The reason is kept: both say what may still be in the target
    expect(world.ledger.records.get(unknown[0])).toMatchObject({ state: 'skipped', error: { code: 'UNKNOWN_OUTCOME' } });
    expect(world.ledger.records.get(edited[0].sourceId)).toMatchObject({ state: 'skipped', error: { code: 'CHANGED_SINCE' } });
  });

  it('restores an update that got no result', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Banking' }]);
    changeResultsOnce(world.target, 'update', 'Account', () => []);
    const controller = await extracted(world, accountsOnly({ ...upsertByName, writeMode: 'update' }));
    await controller.load();
    expect(ledgerRows(world, 'Account').find(({ name }) => name === 'Acme 0')).toMatchObject({
      state: 'failed',
      error: { code: 'NO_RESULT' },
    });
    await controller.undo();
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Banking');
  });
});

describe('lookups that are filled in later', () => {
  it('tries again after a lock', async () => {
    const world = buildWorld();
    const locked = (results: CollectionResult[]) =>
      results.map(() => ({ id: null, success: false, errors: [{ code: 'UNABLE_TO_LOCK_ROW', message: 'Locked' }] }));
    changeResultsOnce(world.target, 'update', 'Account', locked, false);
    const controller = await extracted(world, accountsOnly());
    await controller.load();
    expect(world.ledger.run.lookupFailures).toBe(0);
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').ParentId).toBe(byName(world.target, 'Account', 'Name', 'Acme 2').Id);
  });

  it('keeps a record that was created as created when a result is missing', async () => {
    const world = buildWorld();
    changeResultsOnce(world.target, 'update', 'Account', () => []);
    const controller = await extracted(world, accountsOnly());
    await controller.load();
    expect((await controller.summary()).records.Account).toEqual({ created: 3 });
    expect(world.ledger.run.lookupFailures).toBe(2);
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  it('does not offer to retry one that somebody changed meanwhile', async () => {
    const world = buildWorld();
    world.source.table('Account').get(world.ids.accounts[1])!.ParentId = null;
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Energy' }, { Name: 'Elsewhere' }]);
    const elsewhere = byName(world.target, 'Account', 'Name', 'Elsewhere').Id;
    const recipe = accountsOnly({ ...upsertByName, fields: { mode: 'only', names: ['Name', 'ParentId'] } });
    const controller = await extracted(world, recipe);
    loseOnce(world.target, 'beforeWrite', 'update', 'Account', () => {
      world.target.table('Account').get(existing)!.ParentId = elsewhere;
    });
    await controller.load();
    expect(world.ledger.run).toMatchObject({ lookupFailures: 0, outcome: { lookupConflicts: 1 } });
    const [group] = await controller.errorGroups();
    expect(group).toMatchObject({ code: 'CHANGED_MEANWHILE', isLookupUpdate: true, isBlocked: false });
    expect(await controller.preview()).toMatchObject([{ update: 0, done: 3 }]);
    await controller.load();
    expect(world.target.table('Account').get(existing)?.ParentId).toBe(elsewhere);
  });
});

describe('verify', () => {
  it('compares each record with the settings it was written with', async () => {
    const world = buildWorld();
    const withRegion = (Industry: string) => accountsOnly({ constants: { Industry } }, withOptions({ canary: true, batchSize: 1 }));
    const first = await extracted(world, withRegion('West'));
    await expect(first.load()).rejects.toThrow('first batch');
    await world.ledger.updateRecipe(() => withRegion('East'));
    const second = await createController(world, withRegion('East'));
    await approveAndLoad(second);
    expect(world.target.rows('Account').map(({ Industry }) => Industry)).toEqual(['West', 'East', 'East']);
    expect(await second.verify()).toMatchObject({ checked: 3, mismatchCount: 0 });
    world.target.rows('Account').forEach((record) => (record.Industry = 'East'));
    expect((await second.verify()).mismatches).toMatchObject([{ field: 'Industry', expected: 'West', actual: 'East' }]);
  });

  it('compares a lost insert with the settings it was sent with, also when it is confirmed under others', async () => {
    const world = buildWorld();
    const withRegion = (Industry: string) => accountsOnly({ constants: { Industry } });
    loseOnce(world.target, 'afterWrite', 'insert', 'Account');
    const first = await extracted(world, withRegion('West'));
    await first.load();
    await first.acceptSuggestedTargets(ledgerRows(world, 'Account').map(({ sourceId }) => sourceId));
    await world.ledger.updateRecipe(() => withRegion('East'));
    const second = await createController(world, withRegion('East'));
    await approveAndLoad(second);
    expect(world.target.rows('Account').map(({ Industry }) => Industry)).toEqual(['West', 'West', 'West']);
    expect(await second.verify()).toMatchObject({ checked: 3, mismatchCount: 0 });
  });

  it('does not expect a lookup that was excluded before it was filled in', async () => {
    const world = buildWorld();
    world.target.validate = (op) => (op === 'update' ? { code: 'NOPE', message: 'No' } : null);
    const first = await extracted(world, accountsOnly());
    await first.load();
    expect((await first.verify()).mismatchCount).toBe(2);
    const without = accountsOnly({ fields: { mode: 'allExcept', names: ['ParentId'] } });
    await world.ledger.updateRecipe(() => without);
    const second = await createController(world, without);
    await approveAndLoad(second);
    expect((await second.verify()).mismatchCount).toBe(0);
  });

  it('lists the records that are gone', async () => {
    const world = buildWorld();
    const controller = await extracted(world, accountsOnly());
    await controller.load();
    const { Id } = byName(world.target, 'Account', 'Name', 'Acme 1');
    world.target.table('Account').delete(Id);
    world.target.rows('Account').forEach((record) => (record.ParentId = null));
    const result = await controller.verify();
    expect(result.missing).toBe(1);
    expect(result.missingRecords).toEqual([{ sobject: 'Account', sourceId: world.ids.accounts[1], targetId: Id, name: 'Acme 1' }]);
  });
});

describe('what is reported', () => {
  it('counts an owner Salesforce sets as replaced, and other user lookups as not copied', async () => {
    const world = buildWorld();
    const extra = () => fakeField({ name: 'Manager__c', type: 'reference', referenceTo: ['User'] });
    [world.source, world.target].forEach((org) => org.describes.get('Account')!.fields.push(extra()));
    const gone = world.source.rows('User')[1].Id;
    const [acme0, , acme2] = world.ids.accounts.map((id) => world.source.table('Account').get(id)!);
    acme0.Manager__c = gone;
    const onInactive = 'treatAsUnresolved' as const;
    const outcome = async (users: MigrationRecipe['users']) => {
      const run = {
        ...world,
        target: new FakeOrg(world.target.orgInfo, Array.from(world.target.describes.values())),
        ledger: new MemoryLedger('x'),
        staging: new MemoryStagingStore(),
      };
      const fallback = run.target.seed('User', [
        { Name: 'Fallback', IsActive: true },
        { Name: 'Ada', Username: 'ada@example.com.partial', IsActive: true },
      ])[0];
      const controller = await extracted(
        run,
        accountsOnly({}, { users: { ...users, ...(users.onUnresolved === 'fixed' ? { fixedTargetId: fallback } : {}) } }),
      );
      const [{ ownersReplaced, lookupsEmpty }] = await controller.preview();
      await controller.load();
      expect(run.ledger.run.outcome).toEqual({ ownersReplaced, lookupsEmpty });
      return { ownersReplaced, lookupsEmpty };
    };
    expect(acme2.Manager__c).toBeUndefined();
    expect(await outcome({ onUnresolved: 'empty', onInactive })).toEqual({ ownersReplaced: 1, lookupsEmpty: 1 });
    expect(await outcome({ onUnresolved: 'fixed', onInactive })).toEqual({ ownersReplaced: 1, lookupsEmpty: 0 });
  });

  it('tells records held back by another record from ones with a cause of their own', async () => {
    const world = buildWorld();
    const controller = await extracted(world, buildRecipe({ users: { onUnresolved: 'block', onInactive: 'treatAsUnresolved' } }));
    await controller.load();
    const groups = await controller.errorGroups();
    expect(groups.filter(({ isBlocked }) => !isBlocked)).toMatchObject([{ sobject: 'Account', code: 'LOOKUP_NOT_FOUND', count: 1 }]);
    expect(groups.filter(({ isBlocked }) => isBlocked).map(({ sobject }) => sobject)).toEqual(['Contact', 'Case', 'Detail__c']);
  });

  it('keeps the code of the error that stopped a stage', async () => {
    const world = buildWorld();
    const controller = await createController(world);
    const commitStaged = world.ledger.commitStaged.bind(world.ledger);
    world.ledger.commitStaged = async () => {
      throw Object.assign(new Error('Too many'), { code: 'RECORD_LIMIT' });
    };
    await expect(controller.extract()).rejects.toThrow('Too many');
    expect(world.ledger.run).toMatchObject({ status: 'failed', message: 'Too many', messageCode: 'RECORD_LIMIT' });
    world.ledger.commitStaged = commitStaged;
    await controller.extract();
    expect(world.ledger.run.messageCode).toBeUndefined();
  });

  it('shows a chosen target record that is gone as not written, not as skipped', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const controller = await extracted(world, accountsOnly(upsertByName));
    await controller.preview();
    const [{ sourceId }] = ledgerRows(world, 'Account').filter(({ state }) => state === 'needsDecision');
    await controller.decide([sourceId], { kind: 'target', targetId: existing });
    world.target.table('Account').delete(existing);
    const [preview] = await controller.preview();
    expect(preview).toMatchObject({ skip: 0, blocked: 1, insert: 2 });
    expect(preview.samples.blocked[0].reason).toContain('no longer exists');
  });
});

describe('issues found before writing', () => {
  const setField = (world: World, name: string, field: Parameters<typeof fakeField>[0]) => {
    const account = world.target.describes.get('Account')!;
    account.fields = [...account.fields.filter((item) => item.name !== name), fakeField(field)];
  };

  it('counts the records that will be inserted, and none when nothing is', async () => {
    const world = buildWorld();
    setField(world, 'Description', { name: 'Description', type: 'textarea', nillable: false });
    setField(world, 'Region__c', { name: 'Region__c', nillable: false });
    const recipe = accountsOnly({ ...upsertByName, writeMode: 'insertIfAbsent' });
    world.target.seed('Account', [{ Name: 'Acme 1' }]);
    const controller = await extracted(world, recipe);
    expect((await controller.preflight()).map(({ field, count }) => [field, count])).toEqual([
      ['Description', 2],
      ['Region__c', 3],
    ]);
    // Acme 1 is linked, Acme 0 has a description
    expect((await controller.preflight(await controller.preview())).map(({ field, count }) => [field, count])).toEqual([
      ['Description', 1],
      ['Region__c', 2],
    ]);
    world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 2' }]);
    expect(await controller.preflight(await controller.preview())).toEqual([]);
  });

  it('accepts blank as a replacement for a picklist value, and writes it as blank', async () => {
    const world = buildWorld();
    setField(world, 'Industry', { name: 'Industry', type: 'picklist', picklistValues: ['Banking'] });
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Banking' }]);
    const controller = await extracted(world, accountsOnly({ ...upsertByName, valueMap: { Industry: { Energy: '' } } }));
    expect(await controller.preflight()).toEqual([]);
    await controller.load();
    expect(world.target.table('Account').get(existing)?.Industry).toBeNull();
    expect(byName(world.target, 'Account', 'Name', 'Acme 1').Industry).toBeUndefined();
  });
});
