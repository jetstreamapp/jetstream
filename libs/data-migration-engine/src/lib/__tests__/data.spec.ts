import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import { parseBulkErrors } from '../adapters/rest-org-client';
import { MigrationController } from '../controller';
import { parseCsv, toCsv } from '../csv';
import { readPackageManifest } from '../package';
import { compilePlan } from '../plan';
import { normalizeRecipe } from '../recipe';
import { getMatchFieldOptions } from '../scope';
import type { MigrationRecipe, ScopeNode } from '../types';
import { MigrationPausedError } from '../types';
import { fakeDescribe, FakeOrg, fakeOrgInfo } from './fake-org';
import type { World } from './world';
import { buildDescribes, buildRecipe, buildWorld, byName, createController, SOURCE_ORG, TARGET_ORG } from './world';

const root = (sobject: string): ScopeNode => ({ id: sobject, sobject, via: { kind: 'root' }, children: [] });
const recipeFor = (sobject: string, overrides: Partial<MigrationRecipe> = {}) => buildRecipe({ roots: [root(sobject)], ...overrides });

/** Reopens a migration with other settings, the way the app does */
async function reopen(world: World, recipe: MigrationRecipe) {
  await world.ledger.patchRun({ recipe });
  return createController(world, recipe);
}

async function exportFiles(world: World, recipe?: MigrationRecipe) {
  const controller = await createController(world, recipe);
  await controller.extract();
  const files = new Map<string, string>();
  await controller.exportPackage({ writeText: async (name, text) => void files.set(name, text) });
  return files;
}

async function importFiles(
  target: FakeOrg,
  files: Map<string, string>,
  { ledger = new MemoryLedger('import'), staging = new MemoryStagingStore() } = {},
) {
  const reader = { readText: async (name: string) => files.get(name) ?? null };
  const { manifest, sourceDescribes } = await readPackageManifest(reader);
  const open = async () =>
    MigrationController.create({
      recipe: (await ledger.getRun()).targetOrgId ? (await ledger.getRun()).recipe : manifest.recipe,
      source: null,
      sourceDescribes,
      keyPrefixes: manifest.keyPrefixes,
      target,
      ledger,
      staging,
    });
  await (await open()).importPackage(reader, manifest);
  return open();
}

function editCsv(files: Map<string, string>, name: string, edit: (header: string[], rows: string[][]) => void) {
  const [header, ...rows] = parseCsv(files.get(name) as string);
  edit(header, rows);
  files.set(name, toCsv(header, rows));
}

describe('Bulk API errors', () => {
  it.each([
    [
      'REQUIRED_FIELD_MISSING:Required fields are missing: [Name, Industry]:Name,Industry --',
      [{ code: 'REQUIRED_FIELD_MISSING', message: 'Required fields are missing: [Name, Industry]', fields: ['Name', 'Industry'] }],
    ],
    [
      'INVALID_EMAIL_ADDRESS:Email: invalid email address: foo:Email --',
      [{ code: 'INVALID_EMAIL_ADDRESS', message: 'Email: invalid email address: foo', fields: ['Email'] }],
    ],
    [
      'DUPLICATE_VALUE:duplicate value found: X__c on record with id: 001000000000001:--',
      [{ code: 'DUPLICATE_VALUE', message: 'duplicate value found: X__c on record with id: 001000000000001' }],
    ],
    ['STRING_TOO_LONG:data value too large:Name', [{ code: 'STRING_TOO_LONG', message: 'data value too large', fields: ['Name'] }]],
    ['SOME_CODE:invalid email: foo', [{ code: 'SOME_CODE', message: 'invalid email: foo' }]],
    [
      'FIRST_ERROR:one -- two:A__c --SECOND_ERROR:three:--',
      [
        { code: 'FIRST_ERROR', message: 'one -- two', fields: ['A__c'] },
        { code: 'SECOND_ERROR', message: 'three' },
      ],
    ],
    ['Something went wrong', [{ code: 'UNKNOWN', message: 'Something went wrong' }]],
    ['', [{ code: 'UNKNOWN', message: '' }]],
    [undefined, [{ code: 'UNKNOWN', message: '' }]],
  ])('reads %s', (text, expected) => {
    expect(parseBulkErrors(text)).toEqual(expected);
  });
});

describe('matching', () => {
  it('leaves records unmatched when a field of the key has no value the target could hold', async () => {
    const describes = [
      fakeDescribe('Item__c', 'a01', [
        { name: 'Name', nameField: true },
        { name: 'Amount__c', type: 'double' },
      ]),
    ];
    const source = new FakeOrg(fakeOrgInfo(SOURCE_ORG), describes);
    const target = new FakeOrg(fakeOrgInfo(TARGET_ORG), describes);
    source.seed('Item__c', [
      { Name: 'One', Amount__c: '$1,000' },
      { Name: 'Two', Amount__c: '$2,000' },
    ]);
    target.seed('Item__c', [{ Name: 'One', Amount__c: 1000 }]);
    const world: World = { ...buildWorld(), source, target };
    const controller = await createController(
      world,
      recipeFor('Item__c', {
        objects: { Item__c: { writeMode: 'update', matchKeys: [{ kind: 'fields', fields: ['Name', 'Amount__c'] }] } },
      }),
    );
    await controller.extract();
    await controller.load();
    expect(target.queries.join()).not.toContain('IN ()');
    expect(target.calls).toEqual([]);
  });

  it('offers only fields that are unique in the target as unique, and no masked ones', () => {
    const describe = fakeDescribe('Contact', '003', [
      { name: 'LastName', nameField: true },
      { name: 'Email', type: 'email' },
      { name: 'Phone', type: 'phone' },
      { name: 'External__c', externalId: true },
      { name: 'Key__c', externalId: true },
    ]);
    const withFlags = (flags: Record<string, { unique?: boolean; idLookup?: boolean }>) => ({
      ...describe,
      fields: describe.fields.map((field) => ({ ...field, ...flags[field.name] })),
    });
    // Unique in the source says nothing about the target
    const source = withFlags({ External__c: { unique: true } });
    const target = withFlags({ Key__c: { unique: true }, Email: { idLookup: true } });
    const options = getMatchFieldOptions(source, target);
    expect(options.filter(({ unique }) => unique).map(({ name }) => name)).toEqual(['Key__c']);
    expect(options.map(({ name }) => name)).toEqual(expect.arrayContaining(['Email', 'Phone', 'LastName']));

    const maskedNames = getMatchFieldOptions(source, target, { maskContactDetails: true }).map(({ name }) => name);
    expect(maskedNames).toContain('LastName');
    expect(maskedNames).not.toContain('Email');
    expect(maskedNames).not.toContain('Phone');
  });
});

describe('reference resolution', () => {
  function buildPricebookWorld(sourceProduct: object, targetProducts: object[]) {
    const describes = [
      ...buildDescribes(),
      fakeDescribe('Pricebook2', '01s', [
        { name: 'Name', nameField: true },
        { name: 'IsStandard', type: 'boolean' },
      ]),
      fakeDescribe('PricebookEntry', '01u', [
        { name: 'Name', nameField: true },
        { name: 'ProductCode' },
        { name: 'Pricebook2Id', type: 'reference', referenceTo: ['Pricebook2'] },
      ]),
      fakeDescribe('Line__c', 'a02', [
        { name: 'Name', nameField: true },
        { name: 'Entry__c', type: 'reference', referenceTo: ['PricebookEntry'] },
      ]),
    ];
    const source = new FakeOrg(fakeOrgInfo(SOURCE_ORG), describes);
    const target = new FakeOrg(fakeOrgInfo(TARGET_ORG), describes);
    const [sourceBook] = source.seed('Pricebook2', [{ Name: 'Standard', IsStandard: true }]);
    const [targetBook] = target.seed('Pricebook2', [{ Name: 'Standard Price Book', IsStandard: true }]);
    const [entry] = source.seed('PricebookEntry', [{ ...sourceProduct, Pricebook2Id: sourceBook }]);
    source.seed('Line__c', [{ Name: 'Line', Entry__c: entry }]);
    const targetEntries = target.seed(
      'PricebookEntry',
      targetProducts.map((product) => ({ ...product, Pricebook2Id: targetBook })),
    );
    return { world: { ...buildWorld(), source, target } as World, entry, targetEntries };
  }

  it('finds a price book entry by name when only the target has a product code', async () => {
    const { world, entry, targetEntries } = buildPricebookWorld({ Name: 'Widget', ProductCode: null }, [
      { Name: 'Widget', ProductCode: 'W-1' },
      { Name: 'Other', ProductCode: 'W-2' },
    ]);
    await (await createController(world, recipeFor('Line__c'))).extract();
    expect(world.ledger.references.get(entry)).toMatchObject({ state: 'resolved', targetId: targetEntries[0] });
  });

  it('does not pick between two products with the same name', async () => {
    const { world, entry, targetEntries } = buildPricebookWorld({ Name: 'Widget', ProductCode: null }, [
      { Name: 'Widget', ProductCode: 'W-1' },
      { Name: 'Widget', ProductCode: 'W-2' },
    ]);
    await (await createController(world, recipeFor('Line__c'))).extract();
    expect(world.ledger.references.get(entry)).toMatchObject({ state: 'ambiguous', candidateTargetIds: targetEntries });
  });

  it('pauses instead of treating every reference as not found when the same-Id query is cut short', async () => {
    const world = buildWorld();
    const controller = await createController(world);
    const queryPages = world.target.queryPages.bind(world.target);
    world.target.queryPages = async (soql, onPage) => {
      if (soql.includes('FROM User WHERE Id IN')) {
        controller.pause();
        throw new Error('canceled');
      }
      return queryPages(soql, onPage);
    };
    await expect(controller.extract()).rejects.toBeInstanceOf(MigrationPausedError);
    expect((await world.ledger.getRun()).status).toBe('paused');
  });

  it('finds the same Id when a package holds the 15 character form', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    const [targetUser] = world.target.rows('User');
    // The reference is only known by an Id, so nothing but that Id can find it
    editCsv(files, '_references.csv', (_header, rows) => rows.splice(0));
    editCsv(files, 'Account.csv', (header, rows) => rows.forEach((row) => (row[header.indexOf('OwnerId')] = targetUser.Id.slice(0, 15))));
    const controller = await importFiles(world.target, files);
    await controller.load();
    expect(byName(world.target, 'Account', 'Name', 'Acme 1').OwnerId).toBe(targetUser.Id);
    const { User } = await controller.ledger.listReferenceObjects();
    expect(User).toEqual({ resolved: 1 });
  });
});

describe('fields that were read', () => {
  const accountsAnd = (Account: MigrationRecipe['objects'][string], references: MigrationRecipe['references'] = {}) =>
    recipeFor('Contact', { objects: { Contact: Account }, references });

  it('removes an excluded field, and keeps the others when more records of other objects are read', async () => {
    const world = buildWorld();
    await (await createController(world, accountsAnd({}))).extract();
    const excluded = { fields: { mode: 'allExcept' as const, names: ['Email'] } };
    const references = { Account: { mode: 'bringAlong' as const } };
    await (await reopen(world, accountsAnd(excluded, references))).extractMore();
    expect(world.ledger.run.extract.readFields?.Contact).not.toContain('Email');
    expect(world.ledger.run.extract.readFields?.Contact).toContain('LastName');
    expect(world.ledger.run.extract.readFields?.Account).toContain('Industry');

    const { fields, dropped } = (await reopen(world, accountsAnd({}, references))).plan.objects.Contact;
    expect(fields.map(({ source }) => source)).not.toContain('Email');
    expect(dropped.find(({ field }) => field === 'Email')?.reason).toContain('Read the records again');
  });

  it('stops offering a field once records were read without it', async () => {
    const world = buildWorld();
    const recipe = (names: string[]) =>
      recipeFor('Contact', {
        roots: [root('Contact'), { ...root('Contact'), id: 'more' }],
        objects: { Contact: { fields: { mode: 'allExcept', names } } },
      });
    const [first] = world.ids.contacts;
    const withIds = (names: string[]) => {
      const { roots, ...rest } = recipe(names);
      return { ...rest, roots: [{ ...roots[0], via: { kind: 'root' as const, ids: [first] } }, roots[1]] };
    };
    const controller = await createController(world, withIds([]));
    const queryPages = world.source.queryPages.bind(world.source);
    // The second starting set cannot be read, which leaves one record that was read with every field
    world.source.queryPages = async (soql, onPage) => {
      if (soql.endsWith('FROM Contact')) {
        throw new Error('timeout');
      }
      return queryPages(soql, onPage);
    };
    await expect(controller.extract()).rejects.toThrow('timeout');
    expect(world.ledger.run.extract.readFields?.Contact).toContain('Email');

    world.source.queryPages = queryPages;
    await (await reopen(world, withIds(['Email']))).extract();
    expect(world.ledger.run.extract.readFields?.Contact).not.toContain('Email');
  });

  it('stores why a read stopped at the record limit', async () => {
    const world = buildWorld();
    const controller = await createController(world, buildRecipe({ options: { maxRecords: 2 } as MigrationRecipe['options'] }));
    await expect(controller.extract()).rejects.toMatchObject({ code: 'RECORD_LIMIT' });
  });
});

describe('packages', () => {
  it('does not take a column that is missing from a package for empty values', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    editCsv(files, 'Account.csv', (header, rows) => {
      const column = header.indexOf('Industry');
      header.splice(column, 1);
      rows.forEach((row) => row.splice(column, 1));
    });
    const controller = await importFiles(world.target, files);
    const { fields, dropped } = controller.plan.objects.Account;
    expect(fields.map(({ source }) => source)).not.toContain('Industry');
    expect(dropped.find(({ field }) => field === 'Industry')?.reason).toContain('was not read from the source');
  });

  it('stores nothing when a later file has a problem', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    editCsv(files, 'Detail__c.csv', (header, rows) => (rows[1][header.indexOf('Id')] = ''));
    const ledger = new MemoryLedger('import');
    const staging = new MemoryStagingStore();
    await expect(importFiles(world.target, files, { ledger, staging })).rejects.toThrow('Detail__c.csv, row 3');
    expect(ledger.records.size).toBe(0);
    expect(staging.chunks.size).toBe(0);
  });

  it('ties rows together when their Ids are written with 15 and 18 characters', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    editCsv(files, 'Contact.csv', (header, rows) => {
      const column = header.indexOf('AccountId');
      rows.forEach((row) => (row[column] = row[column].slice(0, 15)));
    });
    await (await importFiles(world.target, files)).load();
    expect(world.target.rows('Contact')).toHaveLength(6);
    world.target.rows('Contact').forEach(({ AccountId }) => expect(world.target.table('Account').has(AccountId)).toBe(true));
  });

  it('leaves out what identifies users when contact details are masked, but not their name', async () => {
    const setIdentity = (world: World) =>
      Object.assign(world.source.rows('User')[1], { FederationIdentifier: 'fed-77', EmployeeNumber: 'emp-77' });
    const plainWorld = buildWorld();
    setIdentity(plainWorld);
    const plainFiles = await exportFiles(plainWorld);
    expect(plainFiles.get('_references.csv')).toMatch(/gone@example\.com\.full[\s\S]*fed-77/);

    const maskedWorld = buildWorld();
    setIdentity(maskedWorld);
    const files = await exportFiles(maskedWorld, buildRecipe({ options: { maskContactDetails: true } as MigrationRecipe['options'] }));
    expect(files.get('_references.csv')).toContain('Gone User');
    // The label can be the username of whoever connected the org
    const getSourceLabel = (packageFiles: typeof files) => JSON.parse(packageFiles.get('manifest.json') ?? '{}').source.label;
    expect(getSourceLabel(plainFiles)).toBe('00Dsrc000000001');
    expect(getSourceLabel(files)).toBe('full');
    files.forEach((text) => expect(text).not.toMatch(/@example\.com|fed-77|emp-77/));
  });

  it('describes the buttons the app has', async () => {
    const readme = (await exportFiles(buildWorld())).get('README.txt');
    expect(readme).toContain('"Download package"');
    expect(readme).toContain('"Load package"');
  });
});

describe('plan messages', () => {
  const plan = (recipe: MigrationRecipe, source: ReturnType<typeof buildDescribes>, target = source) => {
    const byObject = (describes: typeof source) => Object.fromEntries(describes.map((describe) => [describe.name, describe]));
    return compilePlan(normalizeRecipe(recipe), byObject(source), byObject(target), []);
  };

  it('warns when records are matched on a field that is masked', () => {
    const matchOn = (field: string, writeMode: 'create' | 'upsert' = 'upsert') =>
      plan(
        recipeFor('Contact', {
          objects: { Contact: { writeMode, matchKeys: [{ kind: 'fields', fields: [field] }] } },
          options: { maskContactDetails: true } as MigrationRecipe['options'],
        }),
        buildDescribes(),
      ).problems;
    expect(matchOn('Email')).toEqual([expect.objectContaining({ severity: 'warning', sobject: 'Contact', field: 'Email' })]);
    expect(matchOn('LastName')).toEqual([]);
    expect(matchOn('Email', 'create')).toEqual([]);
  });

  it('says why a field is not copied in words an admin knows', () => {
    const describe = (type: string) => [
      fakeDescribe('Item__c', 'a01', [
        { name: 'Name', nameField: true },
        { name: 'Address__c', type: 'address' },
        { name: 'Body__c', type: 'base64' },
        { name: 'Kind__c', type },
      ]),
    ];
    const { dropped } = plan(recipeFor('Item__c'), describe('string'), describe('multipicklist')).objects.Item__c;
    const reasons = Object.fromEntries(dropped.map(({ field, reason }) => [field, reason]));
    expect(reasons.Address__c).toContain('Compound field');
    expect(reasons.Body__c).toBe('Binary fields are not supported');
    expect(reasons.Kind__c).toBe('Field type differs (Text in the source, Multi-select picklist in the target)');
  });

  it('names the objects that really require each other, once', () => {
    const requires = (name: string, prefix: string, label: string, referenced: string) =>
      fakeDescribe(name, prefix, [{ name: 'Link__c', type: 'reference', referenceTo: [referenced], nillable: false }], { label });
    // A__c only leads to the circle of the other three
    const describes = [
      requires('A__c', 'a01', 'Entry', 'B__c'),
      requires('B__c', 'a02', 'Building', 'C__c'),
      requires('C__c', 'a03', 'City', 'D__c'),
      requires('D__c', 'a04', 'District', 'B__c'),
    ];
    const { problems, order } = plan(buildRecipe({ roots: describes.map(({ name }) => root(name)) }), describes);
    expect(problems).toHaveLength(1);
    expect(problems[0].message).toContain('Building, City, District require each other');
    expect(problems[0].message).not.toContain('Entry');
    expect(order).toHaveLength(4);
  });
});
