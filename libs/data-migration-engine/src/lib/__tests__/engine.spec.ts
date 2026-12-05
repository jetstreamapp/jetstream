import { MemoryIdMapStore, MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import { coerceCsvValue } from '../adapters/rest-org-client';
import { MigrationController } from '../controller';
import { neutralizeFormula, parseCsv, restoreFormula, toCsv } from '../csv';
import { readPackageManifest } from '../package';
import { getUsernameCandidates } from '../resolve';
import type { MigrationRecipe, ScopeNode, SfRecord } from '../types';
import { MigrationPausedError } from '../types';
import { FakeNetworkError, FakeOrg, fakeDescribe, fakeOrgInfo } from './fake-org';

const SOURCE_ORG = '00Dsrc000000001';
const TARGET_ORG = '00Dtgt000000001';

function buildDescribes() {
  return [
    fakeDescribe('User', '005', [
      { name: 'Name', nameField: true },
      { name: 'Username' },
      { name: 'Email', type: 'email' },
      { name: 'FederationIdentifier' },
      { name: 'EmployeeNumber' },
      { name: 'IsActive', type: 'boolean' },
    ]),
    fakeDescribe('Account', '001', [
      { name: 'Name', nameField: true, nillable: false },
      { name: 'ParentId', type: 'reference', referenceTo: ['Account'] },
      { name: 'OwnerId', type: 'reference', referenceTo: ['User'] },
      { name: 'Industry', type: 'picklist' },
      { name: 'Description', type: 'textarea' },
    ]),
    fakeDescribe('Contact', '003', [
      { name: 'LastName', nameField: true, nillable: false },
      { name: 'Email', type: 'email' },
      { name: 'AccountId', type: 'reference', referenceTo: ['Account'] },
      { name: 'ReportsToId', type: 'reference', referenceTo: ['Contact'] },
    ]),
    fakeDescribe('Case', '500', [
      { name: 'Subject', nameField: true },
      { name: 'AccountId', type: 'reference', referenceTo: ['Account'] },
      { name: 'ContactId', type: 'reference', referenceTo: ['Contact'] },
      { name: 'ParentId', type: 'reference', referenceTo: ['Case'] },
    ]),
    fakeDescribe('Detail__c', 'a00', [
      { name: 'Name', nameField: true },
      { name: 'Account__c', type: 'reference', referenceTo: ['Account'], nillable: false, updateable: false },
    ]),
  ];
}

function child(sobject: string, field: string, children: ScopeNode[] = []): ScopeNode {
  return { id: `${sobject}.${field}`, sobject, via: { kind: 'child', field }, children };
}

function buildRecipe(overrides: Partial<MigrationRecipe> = {}): MigrationRecipe {
  return {
    schemaVersion: 1,
    id: 'test',
    name: 'Test',
    roots: [
      {
        id: 'accounts',
        sobject: 'Account',
        via: { kind: 'root', where: "Name LIKE 'Acme%'" },
        children: [child('Contact', 'AccountId'), child('Case', 'AccountId'), child('Detail__c', 'Account__c')],
      },
    ],
    objects: {},
    references: {},
    ...overrides,
  } as MigrationRecipe;
}

interface World {
  source: FakeOrg;
  target: FakeOrg;
  ledger: MemoryLedger;
  staging: MemoryStagingStore;
  idMap: MemoryIdMapStore;
  ids: Record<string, string[]>;
}

function buildWorld(accountCount = 3): World {
  const source = new FakeOrg(fakeOrgInfo(SOURCE_ORG, { sandboxName: 'full' }), buildDescribes());
  const target = new FakeOrg(fakeOrgInfo(TARGET_ORG, { sandboxName: 'partial' }), buildDescribes());
  const [owner, missingOwner] = source.seed('User', [
    { Name: 'Ada Owner', Username: 'ada@example.com.full', Email: 'ada@example.com.invalid', IsActive: true },
    { Name: 'Gone User', Username: 'gone@example.com.full', Email: 'gone@example.com', IsActive: true },
  ]);
  target.seed('User', [{ Name: 'Ada Owner', Username: 'ada@example.com.partial', Email: 'ada@example.com.invalid', IsActive: true }]);

  const accounts = source.seed(
    'Account',
    Array.from({ length: accountCount }, (_, i) => ({
      Name: `Acme ${i}`,
      Industry: 'Energy',
      OwnerId: i === 1 ? missingOwner : owner,
      Description: i === 0 ? '{"a":1}' : null,
    })),
  );
  // Acme 1 and Acme 2 are children of Acme 0, and Acme 0 was created first, so the parent exists when they are written
  source.table('Account').get(accounts[1])!.ParentId = accounts[0];
  if (accounts[2]) {
    // A parent created after its child: only a later update can set this lookup
    source.table('Account').get(accounts[0])!.ParentId = accounts[2];
  }
  source.seed('Account', [{ Name: 'Other company' }]);
  const contacts = source.seed(
    'Contact',
    accounts.flatMap((AccountId, i) => [
      { LastName: `Lead ${i}`, Email: `lead${i}@example.com`, AccountId },
      { LastName: `Report ${i}`, Email: `report${i}@example.com`, AccountId },
    ]),
  );
  contacts.forEach((contactId, i) => {
    if (i % 2 === 1) {
      source.table('Contact').get(contactId)!.ReportsToId = contacts[i - 1];
    }
  });
  const cases = source.seed(
    'Case',
    accounts.map((AccountId, i) => ({ Subject: `Case ${i}`, AccountId, ContactId: contacts[i * 2] })),
  );
  const details = source.seed(
    'Detail__c',
    accounts.map((accountId, i) => ({ Name: `Detail ${i}`, Account__c: accountId })),
  );
  return {
    source,
    target,
    ledger: new MemoryLedger('run'),
    staging: new MemoryStagingStore(),
    idMap: new MemoryIdMapStore(),
    ids: { accounts, contacts, cases, details },
  };
}

function createController(world: World, recipe = buildRecipe()) {
  return MigrationController.create({
    recipe,
    source: world.source,
    target: world.target,
    ledger: world.ledger,
    staging: world.staging,
    idMap: world.idMap,
  });
}

function byName(org: FakeOrg, sobject: string, field: string, value: string): SfRecord {
  const record = org.rows(sobject).find((row) => row[field] === value);
  if (!record) {
    throw new Error(`${sobject} ${value} not found`);
  }
  return record;
}

describe('plan', () => {
  it('writes parents before children and reports what it cannot do', async () => {
    const controller = await createController(buildWorld());
    const { order, problems, objects } = controller.plan;
    expect(order.indexOf('Account')).toBeLessThan(order.indexOf('Contact'));
    expect(order.indexOf('Contact')).toBeLessThan(order.indexOf('Case'));
    expect(order.indexOf('Account')).toBeLessThan(order.indexOf('Detail__c'));
    expect(problems.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(objects.Account.fields.find(({ source }) => source === 'ParentId')?.deferrable).toBe(true);
    expect(objects.Detail__c.fields.find(({ source }) => source === 'Account__c')?.deferrable).toBe(false);
  });

  it('refuses objects that cannot be written and match modes without a key', async () => {
    const world = buildWorld();
    const controller = await createController(
      world,
      buildRecipe({
        roots: [{ id: 'users', sobject: 'User', via: { kind: 'root' }, children: [] }, ...buildRecipe().roots],
        objects: { Account: { writeMode: 'upsert' } },
      }),
    );
    const messages = controller.plan.problems.map(({ message }) => message).join('\n');
    expect(messages).toContain('User records are matched');
    expect(messages).toContain('nothing to match on');
    await expect(controller.extract()).rejects.toThrow();
  });
});

describe('a full run', () => {
  it('copies the records, rewrites every lookup and patches circular ones', async () => {
    const world = buildWorld();
    const controller = await createController(world);
    await controller.extract();
    await controller.load();

    const { target } = world;
    expect(target.rows('Account')).toHaveLength(3);
    expect(target.rows('Contact')).toHaveLength(6);
    expect(target.rows('Case')).toHaveLength(3);
    expect(target.rows('Detail__c')).toHaveLength(3);

    const acme0 = byName(target, 'Account', 'Name', 'Acme 0');
    const acme1 = byName(target, 'Account', 'Name', 'Acme 1');
    const acme2 = byName(target, 'Account', 'Name', 'Acme 2');
    expect(acme1.ParentId).toBe(acme0.Id);
    // The parent was created after the child, so this lookup was filled in by the patch pass
    expect(acme0.ParentId).toBe(acme2.Id);
    // Text that looks like JSON or a reference token arrives unchanged
    expect(acme0.Description).toBe('{"a":1}');

    const lead1 = byName(target, 'Contact', 'LastName', 'Lead 1');
    const report1 = byName(target, 'Contact', 'LastName', 'Report 1');
    expect(lead1.AccountId).toBe(acme1.Id);
    expect(report1.ReportsToId).toBe(lead1.Id);
    expect(byName(target, 'Case', 'Subject', 'Case 1').ContactId).toBe(lead1.Id);
    expect(byName(target, 'Detail__c', 'Name', 'Detail 2').Account__c).toBe(acme2.Id);

    const verify = await controller.verify();
    expect(verify).toMatchObject({ checked: 15, missing: 0, mismatches: [] });
    const { run } = await controller.summary();
    expect(run.phase).toBe('loaded');
  });

  it('matches users across sandboxes and falls back to the running user for owners that do not exist', async () => {
    const world = buildWorld();
    const controller = await createController(world);
    await controller.extract();
    const references = Array.from(world.ledger.references.values());
    expect(references.find(({ identity }) => identity.Username === 'ada@example.com.full')).toMatchObject({
      state: 'resolved',
      matchedBy: 'Username',
    });
    expect(references.find(({ identity }) => identity.Username === 'gone@example.com.full')).toMatchObject({ state: 'unresolved' });
    await controller.load();

    const targetUser = world.target.rows('User')[0];
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').OwnerId).toBe(targetUser.Id);
    expect(byName(world.target, 'Account', 'Name', 'Acme 1').OwnerId).toBe(world.target.orgInfo.userId);
    const ledgerRow = Array.from(world.ledger.records.values()).find(({ name }) => name === 'Acme 1');
    expect(ledgerRow?.droppedLookups?.join()).toContain('user not found');
  });

  it('never reads all users of the target org', async () => {
    const world = buildWorld();
    const controller = await createController(world);
    await controller.extract();
    world.target.queries
      .filter((soql) => / FROM User/.test(soql))
      .forEach((soql) => expect(soql).toMatch(/ WHERE (Id|Username|Email|FederationIdentifier|EmployeeNumber) IN /));
  });

  it('pushes a child query down to one request and falls back to parent Ids when Salesforce refuses', async () => {
    const world = buildWorld();
    world.source.pageSize = 2;
    const controller = await createController(world);
    await controller.extract();
    expect(
      world.source.queries.some((soql) =>
        /FROM Contact WHERE AccountId IN \(SELECT Id FROM Account WHERE \(Name LIKE 'Acme%'\)\)/.test(soql),
      ),
    ).toBe(true);
    expect(await world.ledger.countRecords({ sobject: 'Contact' })).toBe(6);
  });
});

describe('failures', () => {
  it('blocks the children of a record that failed, and completes them after a retry', async () => {
    const world = buildWorld();
    let rejectAcme1 = true;
    world.target.validate = (op, sobject, record) =>
      rejectAcme1 && sobject === 'Account' && record.Name === 'Acme 1'
        ? { code: 'FIELD_CUSTOM_VALIDATION_EXCEPTION', message: 'Not allowed' }
        : null;
    const controller = await createController(world);
    await controller.extract();
    await controller.load();

    let summary = (await controller.summary()).records;
    expect(summary.Account).toEqual({ created: 2, failed: 1 });
    // The master-detail child cannot exist without its parent; contacts and cases can, with the lookup left empty
    expect(summary.Detail__c).toEqual({ created: 2, blocked: 1 });
    expect(summary.Contact).toEqual({ created: 6 });
    expect(byName(world.target, 'Contact', 'LastName', 'Lead 1').AccountId).toBeUndefined();
    expect(
      Array.from(world.ledger.records.values())
        .find(({ name }) => name === 'Lead 1')
        ?.droppedLookups?.join(),
    ).toContain('was not written');

    rejectAcme1 = false;
    await controller.retry();
    summary = (await controller.summary()).records;
    expect(summary.Account).toEqual({ created: 3 });
    expect(summary.Detail__c).toEqual({ created: 3 });
    expect(world.target.rows('Account')).toHaveLength(3);
    expect(world.target.rows('Detail__c')).toHaveLength(3);
    // The contact was created while its account had failed; the lookup is filled in once the account exists
    const lead = Array.from(world.ledger.records.values()).find(({ name }) => name === 'Lead 1');
    expect(byName(world.target, 'Contact', 'LastName', 'Lead 1').AccountId).toBe(byName(world.target, 'Account', 'Name', 'Acme 1').Id);
    expect(lead?.pendingPatch).toEqual([]);
    expect(lead?.droppedLookups?.join()).not.toContain('was not written');
  });

  it('applies the record limit to the whole run, not to each object', async () => {
    const world = buildWorld();
    // No object alone has more than 6 records, but together they do
    const controller = await createController(world, buildRecipe({ options: { maxRecords: 8 } } as Partial<MigrationRecipe>));
    await expect(controller.extract()).rejects.toThrow('limited to 8 records');
  });

  it('does not create duplicates when the response to an insert is lost', async () => {
    const world = buildWorld();
    let lose = true;
    world.target.afterWrite = (op, sobject) => {
      if (lose && op === 'insert' && sobject === 'Contact') {
        lose = false;
        throw new FakeNetworkError('socket hang up');
      }
    };
    const controller = await createController(world);
    await controller.extract();
    await controller.load();
    expect(world.target.rows('Contact')).toHaveLength(6);
    expect((await controller.summary()).records.Contact).toEqual({ created: 6 });
    expect((await controller.verify()).mismatches).toEqual([]);
  });

  it('resumes after the process dies between sending a batch and storing its result', async () => {
    const world = buildWorld();
    const controller = await createController(world);
    await controller.extract();
    world.target.afterWrite = (op, sobject) => {
      if (sobject === 'Account' && op === 'insert') {
        // Stands in for the tab closing: nothing after the request runs
        controller.pause();
        throw new FakeNetworkError('page unloaded');
      }
    };
    await expect(controller.load()).rejects.toBeInstanceOf(MigrationPausedError);
    expect(await world.ledger.listBatches('sent')).toHaveLength(1);
    expect(world.target.rows('Account')).toHaveLength(3);

    world.target.afterWrite = () => undefined;
    const resumed = await createController(world);
    await resumed.load();
    expect(world.target.rows('Account')).toHaveLength(3);
    expect(world.target.rows('Contact')).toHaveLength(6);
    expect((await resumed.verify()).mismatches).toEqual([]);
  });

  it('stops after the first batch when a canary is asked for, and continues on the next start', async () => {
    const world = buildWorld();
    const recipe = buildRecipe();
    const controller = await createController(world, { ...recipe, options: { canary: true } } as MigrationRecipe);
    await controller.extract();
    await expect(controller.load()).rejects.toThrow(/first batch/);
    expect(world.target.rows('Account')).toHaveLength(3);
    expect(world.target.rows('Contact')).toHaveLength(0);
    await controller.load();
    expect(world.target.rows('Contact')).toHaveLength(6);
  });
});

describe('matching existing records', () => {
  const upsertRecipe = () =>
    buildRecipe({
      objects: {
        Account: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] },
        Contact: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Email'] }] },
        Case: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Subject', 'AccountId'] }] },
        Detail__c: { writeMode: 'upsert', matchKeys: [{ kind: 'previousRun' }, { kind: 'fields', fields: ['Name'] }] },
      },
    });

  it('writes nothing the second time, then only what changed, and undo puts it back', async () => {
    const world = buildWorld();
    const first = await createController(world, upsertRecipe());
    await first.extract();
    await first.load();
    expect(world.target.rows('Account')).toHaveLength(3);
    const writesAfterFirstRun = world.target.calls.length;

    const secondWorld = { ...world, ledger: new MemoryLedger('run-2'), staging: new MemoryStagingStore() };
    const second = await createController(secondWorld, upsertRecipe());
    await second.extract();
    await second.load();
    expect(world.target.calls.length).toBe(writesAfterFirstRun);
    const summary = (await second.summary()).records;
    expect(summary).toEqual({ Account: { unchanged: 3 }, Contact: { unchanged: 6 }, Case: { unchanged: 3 }, Detail__c: { unchanged: 3 } });

    world.source.table('Account').get(world.ids.accounts[2])!.Industry = 'Banking';
    const targetContact = byName(world.target, 'Contact', 'LastName', 'Report 0');
    world.target.table('Contact').delete(targetContact.Id);
    const thirdWorld = { ...world, ledger: new MemoryLedger('run-3'), staging: new MemoryStagingStore() };
    const third = await createController(thirdWorld, upsertRecipe());
    await third.extract();
    await third.load();
    expect((await third.summary()).records).toMatchObject({ Account: { unchanged: 2, updated: 1 }, Contact: { unchanged: 5, created: 1 } });
    expect(byName(world.target, 'Account', 'Name', 'Acme 2').Industry).toBe('Banking');

    await third.undo();
    expect(byName(world.target, 'Account', 'Name', 'Acme 2').Industry).toBe('Energy');
    expect(world.target.rows('Contact')).toHaveLength(5);
    expect((await third.summary()).records).toMatchObject({ Account: { undone: 1 }, Contact: { undone: 1 } });
  });

  it('asks instead of guessing when several target records match, and follows the decision', async () => {
    const world = buildWorld();
    const [duplicateA, duplicateB] = world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const controller = await createController(world, upsertRecipe());
    await controller.extract();
    const preview = await controller.preview();
    expect(preview.find(({ sobject }) => sobject === 'Account')).toMatchObject({ insert: 2, needsDecision: 1 });

    await controller.load();
    const waiting = Array.from(world.ledger.records.values()).find(({ state }) => state === 'needsDecision');
    expect(waiting?.candidateTargetIds).toEqual([duplicateA, duplicateB]);
    expect(world.target.rows('Account').filter(({ Name }) => Name === 'Acme 0')).toHaveLength(2);
    // Its master-detail child waits for it rather than being lost
    expect((await controller.summary()).records.Detail__c).toEqual({ created: 2, blocked: 1 });

    await controller.decide([waiting!.sourceId], { kind: 'target', targetId: duplicateB });
    await controller.retry();
    const records = (await controller.summary()).records;
    expect(records.Account).toEqual({ created: 2, updated: 1 });
    expect(records.Detail__c).toEqual({ created: 3 });
    expect(world.target.table('Account').get(duplicateB)?.Industry).toBe('Energy');
    expect(byName(world.target, 'Detail__c', 'Name', 'Detail 0').Account__c).toBe(duplicateB);
  });
});

describe('references', () => {
  it('brings referenced records along when asked to', async () => {
    const world = buildWorld();
    const recipe = buildRecipe({
      roots: [{ id: 'contacts', sobject: 'Contact', via: { kind: 'root', where: "LastName LIKE 'Lead%'" }, children: [] }],
      references: { Account: { mode: 'bringAlong' } },
    });
    const controller = await createController(world, recipe);
    await controller.extract();
    await controller.load();
    // The accounts of the contacts, and the parent accounts of those accounts
    expect(world.target.rows('Account')).toHaveLength(3);
    expect(byName(world.target, 'Contact', 'LastName', 'Lead 2').AccountId).toBe(byName(world.target, 'Account', 'Name', 'Acme 2').Id);
  });

  it('finds referenced records by name, and lets the user point one at a record by hand', async () => {
    const world = buildWorld();
    const [targetAcme0] = world.target.seed('Account', [{ Name: 'Acme 0' }]);
    const [elsewhere] = world.target.seed('Account', [{ Name: 'Somewhere else' }]);
    const recipe = buildRecipe({
      roots: [{ id: 'contacts', sobject: 'Contact', via: { kind: 'root', where: "LastName LIKE 'Lead%'" }, children: [] }],
    });
    const controller = await createController(world, recipe);
    await controller.extract();
    const references = Array.from(world.ledger.references.values()).filter(({ sobject }) => sobject === 'Account');
    expect(references.find(({ identity }) => identity.Name === 'Acme 0')).toMatchObject({
      state: 'resolved',
      targetId: targetAcme0,
      method: 'match',
    });
    const unresolved = references.find(({ identity }) => identity.Name === 'Acme 1');
    expect(unresolved?.state).toBe('unresolved');
    expect(unresolved?.usedBy).toEqual({ 'Contact.AccountId': 1 });

    await controller.overrideReference(unresolved!.sourceId, { id: elsewhere, label: 'Somewhere else' });
    await controller.resolve();
    await controller.load();
    expect(byName(world.target, 'Contact', 'LastName', 'Lead 0').AccountId).toBe(targetAcme0);
    expect(byName(world.target, 'Contact', 'LastName', 'Lead 1').AccountId).toBe(elsewhere);
    expect(byName(world.target, 'Contact', 'LastName', 'Lead 2').AccountId).toBeUndefined();
  });
});

describe('packages', () => {
  it('exports the staged records, and loads an edited package into an org without the source connected', async () => {
    const world = buildWorld();
    const exporter = await createController(world);
    await exporter.extract();
    const files = new Map<string, string>();
    const manifest = await exporter.exportPackage({ writeText: async (name, text) => void files.set(name, text) });
    expect(manifest.objects.Account).toMatchObject({ files: ['Account.csv'], count: 3 });
    expect(world.target.calls).toEqual([]);

    // Edit the package the way a user would in a spreadsheet: change a value, add an account and a contact under it
    const accountRows = parseCsv(files.get('Account.csv') as string);
    const accountHeader = accountRows.shift() as string[];
    accountRows.find((row) => row[accountHeader.indexOf('Name')] === 'Acme 2')![accountHeader.indexOf('Industry')] = 'Retail';
    accountRows.push(accountHeader.map((column) => (column === 'Id' ? 'NEW-ACCOUNT' : column === 'Name' ? '=Formula Co' : '')));
    files.set('Account.csv', toCsv(accountHeader, accountRows));
    const contactRows = parseCsv(files.get('Contact.csv') as string);
    const contactHeader = contactRows.shift() as string[];
    contactRows.push(
      contactHeader.map((column) =>
        column === 'Id' ? 'NEW-CONTACT' : column === 'LastName' ? 'Added' : column === 'AccountId' ? 'NEW-ACCOUNT' : '',
      ),
    );
    files.set('Contact.csv', toCsv(contactHeader, contactRows));

    const reader = { readText: async (name: string) => files.get(name) ?? null };
    const { manifest: readManifest, sourceDescribes } = await readPackageManifest(reader);
    const importer = await MigrationController.create({
      recipe: readManifest.recipe,
      source: null,
      sourceDescribes,
      keyPrefixes: readManifest.keyPrefixes,
      target: world.target,
      ledger: new MemoryLedger('import'),
      staging: new MemoryStagingStore(),
    });
    await importer.importPackage(reader, readManifest);
    // Field counts are gathered from a package the same way as from an org
    expect((await importer.summary()).run.stats.Account.fields.Name.nonNull).toBe(4);
    await importer.load();

    expect(world.target.rows('Account')).toHaveLength(4);
    expect(world.target.rows('Contact')).toHaveLength(7);
    expect(byName(world.target, 'Account', 'Name', 'Acme 2').Industry).toBe('Retail');
    const added = byName(world.target, 'Account', 'Name', '=Formula Co');
    expect(byName(world.target, 'Contact', 'LastName', 'Added').AccountId).toBe(added.Id);
    // Users were found from the identity stored in the package, with no source org to ask
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').OwnerId).toBe(world.target.rows('User')[0].Id);
    expect(byName(world.target, 'Account', 'Name', 'Acme 1').ParentId).toBe(byName(world.target, 'Account', 'Name', 'Acme 0').Id);

    const results = new Map<string, string>();
    expect(await importer.exportResults({ writeText: async (name, text) => void results.set(name, text) })).toBe(17);
    expect(results.get('_results.csv')).toContain("'=Formula Co");
  });
});

describe('reading a package edited in a spreadsheet', () => {
  it('ignores the byte order mark a spreadsheet puts in front of the first header', () => {
    expect(parseCsv('\uFEFFId,Name\n001,Acme\n')).toEqual([
      ['Id', 'Name'],
      ['001', 'Acme'],
    ]);
  });

  it('reads TRUE as a checked box and keeps a value that is not a number', () => {
    expect(coerceCsvValue('TRUE', 'boolean')).toBe(true);
    expect(coerceCsvValue('false', 'boolean')).toBe(false);
    expect(coerceCsvValue('12.5', 'currency')).toBe(12.5);
    expect(coerceCsvValue('$1,000', 'currency')).toBe('$1,000');
  });
});

describe('csv formula escaping', () => {
  it('gives back the original value, including one that already starts with a quote', () => {
    ['=1+1', "'=1+1", "''=1+1", '-5', "'plain", 'plain'].forEach((value) => {
      expect(restoreFormula(String(neutralizeFormula(value)))).toBe(value);
    });
    expect(neutralizeFormula('=1+1')).toBe("'=1+1");
    expect(neutralizeFormula("'plain")).toBe("'plain");
  });
});

describe('getUsernameCandidates', () => {
  it('covers production to sandbox, sandbox to production and sandbox to sandbox', () => {
    expect(getUsernameCandidates('Ada@Example.com', null, 'uat')).toEqual(['ada@example.com', 'ada@example.com.uat']);
    expect(getUsernameCandidates('ada@example.com.full', 'full', null)).toEqual(['ada@example.com.full', 'ada@example.com']);
    expect(getUsernameCandidates('ada@example.com.full', 'full', 'partial')).toEqual([
      'ada@example.com.full',
      'ada@example.com.partial',
      'ada@example.com',
    ]);
  });
});
