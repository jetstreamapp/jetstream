import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import { MigrationController } from '../controller';
import { getMaskKinds, getMaskProblem, hashText, maskValue } from '../mask';
import { readPackageManifest } from '../package';
import { compilePlan } from '../plan';
import { normalizeRecipe } from '../recipe';
import { getMatchFieldOptions, getReferenceMatchOptions, getSortFieldOptions } from '../scope';
import { getLimitOrder } from '../soql';
import { getOutdatedMasks } from '../stored-fields';
import type { MaskRule, MigrationRecipe, ObjectSettings, SfRecord } from '../types';
import { fakeDescribe } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, byName, child, confirmNewRecords, createController, ledgerRows } from './world';

const PEOPLE = [
  { FirstName: 'Philippa', LastName: 'Vandermeer', Email: 'pv@secret.example', Phone: '415-7731', Notes__c: 'likes sailing' },
  { FirstName: 'Bartholomew', LastName: 'Quackenbush', Email: 'bq@secret.example', Phone: '415-7732', Notes__c: 'likes chess' },
];

/** Contacts with a compound name, one of which looks up to a contact that is not migrated */
function buildPeopleWorld(): World {
  const world = buildWorld(2);
  const contact = fakeDescribe('Contact', '003', [
    { name: 'Name', nameField: true, createable: false, updateable: false },
    { name: 'FirstName' },
    { name: 'LastName', nillable: false },
    { name: 'Email', type: 'email' },
    { name: 'Phone', type: 'phone' },
    { name: 'Level__c', type: 'picklist', picklistValues: ['Gold', 'Silver'] },
    { name: 'Notes__c', type: 'textarea' },
    { name: 'AccountId', type: 'reference', referenceTo: ['Account'] },
    { name: 'ReportsToId', type: 'reference', referenceTo: ['Contact'] },
    { name: 'OwnerId', type: 'reference', referenceTo: ['User'] },
  ]);
  [world.source, world.target].forEach((org) => org.describes.set('Contact', contact));
  world.source.data.set('Contact', new Map());
  const [ada, gone] = world.source.rows('User').map(({ Id }) => Id);
  const [outside] = world.source.seed('Contact', [{ Name: 'Zebedee Outsider', FirstName: 'Zebedee', LastName: 'Outsider' }]);
  world.source.seed(
    'Contact',
    PEOPLE.map((person, i) => ({
      ...person,
      Name: `${person.FirstName} ${person.LastName}`,
      Level__c: i ? 'Silver' : 'Gold',
      AccountId: world.ids.accounts[i],
      ReportsToId: i ? null : outside,
      OwnerId: i ? gone : ada,
    })),
  );
  return world;
}

function peopleRecipe(
  contact: Partial<ObjectSettings> = {},
  { maskContactDetails = false, ...others }: { maskContactDetails?: boolean; references?: MigrationRecipe['references'] } = {},
): MigrationRecipe {
  return buildRecipe({
    roots: [
      { id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [child('Contact', 'AccountId')] },
    ],
    objects: { Contact: contact },
    options: { maskContactDetails } as MigrationRecipe['options'],
    ...others,
  });
}

const without = (...names: string[]): Partial<ObjectSettings> => ({ fields: { mode: 'allExcept', names } });

async function reopen(world: World, recipe: MigrationRecipe) {
  await world.ledger.patchRun({ recipe: normalizeRecipe(recipe) });
  return createController(world, recipe);
}

async function exportFiles(controller: MigrationController) {
  const files = new Map<string, string>();
  await controller.exportPackage({ writeText: async (name, text) => void files.set(name, text) });
  return files;
}

/** Everything the migration keeps on the device, as text */
function getStored({ ledger, staging }: Pick<World, 'ledger' | 'staging'>) {
  return JSON.stringify([
    ledger.run,
    Array.from(ledger.records.values()),
    Array.from(ledger.references.values()),
    Array.from(staging.chunks.entries()),
  ]).replaceAll('\\', '');
}

function expectNowhere(texts: string[], values: string[]) {
  texts.forEach((text) => values.forEach((value) => expect(text.toLowerCase()).not.toContain(value.toLowerCase())));
}

async function getStagedContacts(world: World): Promise<SfRecord[]> {
  const chunks = await world.staging.listChunks('source', 'Contact');
  const records = await Promise.all(chunks.map((chunk) => world.staging.readChunk('source', 'Contact', chunk)));
  return records.flat();
}

describe('fields chosen before reading', () => {
  it('neither asks for an excluded field nor stores or exports it', async () => {
    const world = buildPeopleWorld();
    const controller = await createController(world, peopleRecipe(without('Email', 'Notes__c', 'Level__c')));
    await controller.extract();
    const files = await exportFiles(controller);
    world.source.queries.filter((soql) => /FROM Contact/.test(soql)).forEach((soql) => expect(soql).not.toMatch(/Email|Notes__c|Level__c/));
    expectNowhere([getStored(world), ...files.values()], ['@secret.example', 'likes ', 'Silver']);
    expect(world.ledger.run.stats.Contact.fields).not.toHaveProperty('Level__c');
    await controller.load();
    expect(byName(world.target, 'Contact', 'LastName', 'Vandermeer').Email ?? null).toBeNull();
  });

  it('leaves the full name out when a part of it is excluded', async () => {
    const world = buildPeopleWorld();
    const controller = await createController(world, peopleRecipe(without('FirstName')));
    await controller.extract();
    expectNowhere([getStored(world), ...(await exportFiles(controller)).values()], ['Philippa', 'Bartholomew']);
    expect(ledgerRows(world, 'Contact').map(({ name }) => name)).toEqual(['Vandermeer', 'Quackenbush']);
  });

  it('says which excluded fields are read anyway', async () => {
    const world = buildPeopleWorld();
    const matchKeys: ObjectSettings['matchKeys'] = [{ kind: 'fields', fields: ['Email'] }];
    const getStillRead = async (settings: Partial<ObjectSettings>) => {
      const { plan } = await createController({ ...world, ledger: new MemoryLedger('other') }, peopleRecipe(settings));
      return plan.objects.Contact.dropped.filter(({ stillRead }) => stillRead).map(({ field, stillRead }) => [field, stillRead]);
    };
    expect(await getStillRead({ ...without('Email', 'Notes__c', 'AccountId'), writeMode: 'upsert', matchKeys })).toEqual([
      ['Email', 'used to match records'],
      ['AccountId', 'used to find related records'],
    ]);
    // Match fields of an action that does not match are not needed
    expect(await getStillRead({ ...without('Email'), writeMode: 'create', matchKeys })).toEqual([]);
  });
});

describe('masks', () => {
  const MASK_NAMES: MaskRule[] = [
    { field: 'FirstName', kind: 'fakeName' },
    { field: 'LastName', kind: 'fakeName' },
    { field: 'Notes__c', kind: 'scramble' },
  ];
  const SECRETS = [
    'Philippa',
    'Bartholomew',
    'Vandermeer',
    'Quackenbush',
    'Zebedee',
    'Outsider',
    '@secret.example',
    '415-773',
    'sailing',
    'chess',
    'ada@example.com',
    'gone@example.com',
  ];

  it('are applied to everything that is stored or exported', async () => {
    const world = buildPeopleWorld();
    const controller = await createController(world, peopleRecipe({ masks: MASK_NAMES }, { maskContactDetails: true }));
    await controller.extract();
    await controller.preview();
    expectNowhere([getStored(world), ...(await exportFiles(controller)).values()], SECRETS);
    const [contact] = await getStagedContacts(world);
    expect(contact.Name).toBe(`${contact.FirstName} ${contact.LastName}`);
    expect(ledgerRows(world, 'Contact')[0].name).toBe(contact.Name);
    // Masked names never leave the source org either
    expect(world.source.queries.filter((soql) => /SELECT [^(]*\bName\b.* FROM Contact WHERE AccountId/.test(soql))).toEqual([]);

    await approveAndLoad(controller);
    expect(world.target.rows('Contact').map(({ LastName }) => LastName)).toContain(contact.LastName);
    expectNowhere([getStored(world), JSON.stringify(world.target.rows('Contact'))], SECRETS);
  });

  it('can leave one field as it is when contact details are masked', async () => {
    const world = buildPeopleWorld();
    const controller = await createController(
      world,
      peopleRecipe({ masks: [{ field: 'Phone', kind: 'none' }] }, { maskContactDetails: true }),
    );
    await controller.extract();
    expect(getStored(world)).toContain('415-7731');
    expectNowhere([getStored(world)], ['@secret.example']);
  });

  it('are limited to what the field accepts', () => {
    const target = { nillable: false, length: 20, unique: false, externalId: false };
    expect(getMaskKinds({ name: 'LastName', type: 'string' }, target as never)).toEqual(['fakeName', 'fakePhone', 'scramble', 'constant']);
    expect(getMaskKinds({ name: 'Code__c', type: 'string' }, { ...target, length: 80, unique: true, nillable: true } as never)).toEqual([
      'fakeEmail',
      'blank',
    ]);
    ['reference', 'id', 'boolean'].forEach((type) => expect(getMaskKinds({ name: 'Any', type: type as never })).toEqual([]));
    expect(getMaskProblem({ field: 'Kind__c', kind: 'scramble' }, { name: 'Kind__c', type: 'picklist' })).toContain('does not accept');
    expect(getMaskProblem({ field: 'Kind__c', kind: 'constant' }, { name: 'Kind__c', type: 'picklist' })).toContain('no replacement');
  });

  it('that give invalid values stop the migration before anything is read', async () => {
    const world = buildPeopleWorld();
    const controller = await createController(world, peopleRecipe({ masks: [{ field: 'LastName', kind: 'blank' }] }));
    await expect(controller.extract()).rejects.toThrow();
    expect(world.staging.chunks.size).toBe(0);
  });

  it('keep masked fields, and the name made of them, from being offered to match on', () => {
    const contact = buildPeopleWorld().source.describes.get('Contact')!;
    const getNames = (masks: MaskRule[]) => getMatchFieldOptions(contact, contact, { masks }).map(({ name }) => name);
    expect(getNames([])).toEqual(expect.arrayContaining(['Name', 'LastName']));
    expect(getNames([{ field: 'LastName', kind: 'scramble' }])).not.toEqual(expect.arrayContaining(['LastName']));
    expect(getNames([{ field: 'LastName', kind: 'scramble' }])).not.toContain('Name');
  });

  it('are not applied again to the values of a package', async () => {
    const world = buildPeopleWorld();
    const exporter = await createController(world, peopleRecipe({ masks: MASK_NAMES }, { maskContactDetails: true }));
    await exporter.extract();
    const files = await exportFiles(exporter);
    files.set('Contact.csv', files.get('Contact.csv')!.replace(/user\S*?@[^",\s]+|[^",\s]+@example\.\w+/, 'typed@by.hand'));
    const reader = { readText: async (name: string) => files.get(name) ?? null };
    const { manifest, sourceDescribes } = await readPackageManifest(reader);
    const stored = { ledger: new MemoryLedger('import'), staging: new MemoryStagingStore() };
    const controller = await MigrationController.create({
      ...stored,
      recipe: manifest.recipe,
      source: null,
      sourceDescribes,
      keyPrefixes: manifest.keyPrefixes,
      target: world.target,
    });
    await controller.importPackage(reader, manifest);
    await controller.preview();
    expect(getStored(stored)).toContain('typed@by.hand');
  });
});

describe('what identifies referenced records', () => {
  const getOwner = (world: World) => Array.from(world.ledger.references.values()).find(({ identity }) => identity.Name === 'Ada Owner')!;

  it('is only used in memory when contact details are masked', async () => {
    const world = buildPeopleWorld();
    const recipe = peopleRecipe({}, { maskContactDetails: true });
    await (await createController(world, recipe)).extract();
    expect(getOwner(world)).toMatchObject({ state: 'resolved', matchedBy: 'Username', identityHidden: true });
    expectNowhere([getStored(world)], ['ada@example.com', 'gone@example.com']);

    // Looked for again after a reload, with the source connected
    world.target.table('User').forEach((user) => (user.Username = 'renamed@example.com'));
    world.target.table('User').forEach((user) => (user.Email = 'other@example.com'));
    const reopened = await reopen(world, recipe);
    await reopened.resolve();
    expect(getOwner(world).state).toBe('unresolved');
    world.target.table('User').forEach((user) => (user.Username = 'ada@example.com.partial'));
    await reopened.resolve();
    expect(getOwner(world).state).toBe('resolved');
    expectNowhere([getStored(world)], ['ada@example.com', 'gone@example.com']);
  });

  it('keeps what was found while the source is not connected, as long as the target record exists', async () => {
    const world = buildPeopleWorld();
    const recipe = peopleRecipe({}, { maskContactDetails: true });
    await (await createController(world, recipe)).extract();
    const { targetId } = getOwner(world);
    const { source, target, ledger, staging } = world;
    const sourceDescribes = Object.fromEntries(source.describes);
    const offline = await MigrationController.create({ recipe, source: null, sourceDescribes, target, ledger, staging });
    await offline.resolve();
    expect(getOwner(world)).toMatchObject({ targetId, state: 'resolved' });
    target.data.set('User', new Map());
    await offline.resolve();
    expect(getOwner(world)).toMatchObject({ targetId: null, state: 'unresolved' });
  });
});

describe('fields excluded or masked after reading', () => {
  const EXCLUDED = ['@secret.example', 'likes ', 'Silver'];
  const excluding = peopleRecipe(without('Email', 'Notes__c', 'Level__c', 'ReportsToId'));

  it('removes the values, and needs a new read to copy the field again', async () => {
    const world = buildPeopleWorld();
    const controller = await createController(world, peopleRecipe());
    await controller.extract();
    await controller.preview();
    expect(await controller.hasStoredFieldChanges()).toBe(false);
    const changed = await reopen(world, excluding);
    expect(await changed.hasStoredFieldChanges()).toBe(true);
    await changed.applyStoredFieldChanges();
    expect(await changed.hasStoredFieldChanges()).toBe(false);
    expectNowhere([getStored(world)], EXCLUDED);
    expect(world.ledger.run.review?.state).toBe('outdated');
    // The contact only the removed lookup pointed at
    expect(Array.from(world.ledger.references.values()).some(({ sobject }) => sobject === 'Contact')).toBe(false);

    const reincluded = await reopen(world, peopleRecipe());
    const { fields, dropped } = reincluded.plan.objects.Contact;
    expect(fields.map(({ source }) => source)).not.toContain('Email');
    expect(dropped.find(({ field }) => field === 'Email')?.reason).toContain('Read the records again');
    await reincluded.load();
    expect(byName(world.target, 'Contact', 'LastName', 'Vandermeer')).toMatchObject({ FirstName: 'Philippa' });
  });

  it('masks what is stored, and its names, when a mask is added', async () => {
    const world = buildPeopleWorld();
    await (await createController(world, peopleRecipe())).extract();
    const masks: MaskRule[] = [
      { field: 'LastName', kind: 'scramble' },
      { field: 'Email', kind: 'fakeEmail' },
    ];
    const controller = await reopen(world, peopleRecipe({ masks }));
    await controller.applyStoredFieldChanges();
    expectNowhere([getStored(world)], ['Vandermeer', 'Quackenbush', 'Outsider', '@secret.example']);
    const once = await getStagedContacts(world);
    await controller.preview();
    expect(await getStagedContacts(world)).toEqual(once);

    // The original is gone, so another mask takes a new read
    const other = await reopen(world, peopleRecipe({ masks: [masks[0]] }));
    expect(getOutdatedMasks(other.plan.objects.Contact, world.ledger.run)).toEqual(['Email']);
    expect(getOutdatedMasks(controller.plan.objects.Contact, world.ledger.run)).toEqual([]);
  });

  it('masks a package made before the change was applied', async () => {
    const world = buildPeopleWorld();
    await (await createController(world, peopleRecipe())).extract();
    const controller = await reopen(world, peopleRecipe({ masks: [{ field: 'LastName', kind: 'scramble' }] }));
    expectNowhere(Array.from((await exportFiles(controller)).values()), ['Vandermeer', 'Quackenbush', 'Outsider']);
  });

  it('leaves what is stored alone once records were written', async () => {
    const world = buildPeopleWorld();
    await (await createController(world, peopleRecipe())).load().catch(() => undefined);
    const controller = await createController(world, peopleRecipe());
    await controller.extract();
    await controller.load();
    const chunks = Array.from(world.staging.chunks.entries());
    const changed = await reopen(world, excluding);
    expect(await changed.hasStoredFieldChanges()).toBe(false);
    await changed.preview();
    expect(Array.from(world.staging.chunks.entries())).toEqual(chunks);
    await changed.undo();
    expect(world.target.rows('Contact')).toHaveLength(0);
  });

  it('does not write unmasked values when a mask is added after records were written', async () => {
    const world = buildPeopleWorld();
    const controller = await createController(world, peopleRecipe());
    await controller.extract();
    world.target.validate = (_op, sobject) => (sobject === 'Contact' ? { code: 'NO', message: 'rejected' } : null);
    await controller.load();
    world.target.validate = () => null;
    const masked = await reopen(world, peopleRecipe({ masks: [{ field: 'LastName', kind: 'scramble' }] }));
    await expect(masked.retry()).rejects.toThrow('after records were written');
    expect(world.target.rows('Contact')).toHaveLength(0);
    // Leaving a field out still works for the rest
    await (await reopen(world, peopleRecipe(without('FirstName')))).retry();
    expect(world.target.rows('Contact')).toHaveLength(2);
  });

  describe('interrupted', () => {
    const masks: MaskRule[] = [
      { field: 'LastName', kind: 'scramble' },
      { field: 'Email', kind: 'fakeEmail' },
    ];
    const changedRecipe = peopleRecipe({ ...without('Notes__c', 'Level__c'), masks });

    async function runChange(stopAt: number | null) {
      const world = buildPeopleWorld();
      await (await createController(world, peopleRecipe())).extract();
      const controller = await reopen(world, changedRecipe);
      let calls = 0;
      const restore: (() => void)[] = [];
      const interrupt = (store: object, method: string, isAfter: boolean) => {
        const spied = store as Record<string, (...args: unknown[]) => Promise<unknown>>;
        const original = spied[method];
        const step = () => {
          calls++;
          if (calls === stopAt) {
            throw new Error('tab closed');
          }
        };
        spied[method] = async (...args) => {
          step();
          const result = await original.apply(store, args);
          if (isAfter) {
            step();
          }
          return result;
        };
        restore.push(() => (spied[method] = original));
      };
      ['writeChunk', 'deleteChunk'].forEach((method) => interrupt(world.staging, method, true));
      ['patchRun', 'updateRecords', 'putReferences', 'deleteReferences'].forEach((method) => interrupt(world.ledger, method, true));
      const change = controller.applyStoredFieldChanges();
      if (stopAt) {
        await expect(change).rejects.toThrow('tab closed');
      } else {
        await change;
      }
      restore.forEach((undoSpy) => undoSpy());
      return { world, calls };
    }

    it('ends up the same wherever it stopped', async () => {
      const complete = await runChange(null);
      const getResult = async (world: World) => ({
        contacts: await getStagedContacts(world),
        rows: ledgerRows(world, 'Contact').map(({ sourceId, name, row }) => ({ sourceId, name, row })),
        references: Array.from(world.ledger.references.values()),
        stats: world.ledger.run.stats,
        extract: { ...world.ledger.run.extract, rewrites: [], readAt: 0 },
      });
      const expected = await getResult(complete.world);
      expect(complete.calls).toBeGreaterThan(10);
      for (let stopAt = 1; stopAt <= complete.calls; stopAt++) {
        const { world } = await runChange(stopAt);
        // Whatever is left, every record still finds its values
        for (const { chunk, row, sourceId } of ledgerRows(world, 'Contact')) {
          expect((await world.staging.readChunk('source', 'Contact', chunk))[row].Id).toBe(sourceId);
        }
        const controller = await createController(world, changedRecipe);
        await controller.preview();
        expect(await getResult(world), `stopped at ${stopAt}`).toEqual(expected);
        expectNowhere([getStored(world)], ['Vandermeer', 'Quackenbush', 'Outsider', '@secret.example', 'likes ', 'Silver']);
      }
    });
  });
});

describe('sort order', () => {
  it('ends in the Id, so a limit always picks the same records', () => {
    expect(getLimitOrder(undefined)).toBe('Id');
    expect(getLimitOrder('CreatedDate DESC')).toBe('CreatedDate DESC, Id');
    expect(getLimitOrder('CreatedDate DESC, Id DESC')).toBe('CreatedDate DESC, Id DESC');
    expect(getLimitOrder('Paid__c')).toBe('Paid__c, Id');
  });

  it('offers sortable fields, the most recent ones first', () => {
    const contact = buildPeopleWorld().source.describes.get('Contact')!;
    const fields = contact.fields.map((field) => ({ ...field, sortable: field.type !== 'textarea' }));
    const names = getSortFieldOptions({ fields }).map(({ name }) => name);
    expect(names.slice(0, 2)).toEqual(['CreatedDate', 'LastModifiedDate']);
    ['Notes__c', 'Id', 'AccountId'].forEach((name) => expect(names).not.toContain(name));
  });
});

describe('match fields of records that are not migrated', () => {
  const recipe = (matchFields: string[]) =>
    peopleRecipe({}, { references: { Contact: { mode: 'resolve', matchFields } } as unknown as MigrationRecipe['references'] });
  const getOutside = (world: World) => Array.from(world.ledger.references.values()).find(({ sobject }) => sobject === 'Contact')!;

  it('are used instead of the name, and keep what was chosen by hand', async () => {
    const world = buildPeopleWorld();
    const [outside] = world.source.rows('Contact');
    outside.Phone = '555-0199';
    const [byPhone] = world.target.seed('Contact', [{ Name: 'Renamed', LastName: 'Renamed', Phone: '555-0199' }]);
    await (await createController(world, recipe([]))).extract();
    expect(getOutside(world)).toMatchObject({ state: 'unresolved' });

    const controller = await reopen(world, recipe(['Phone']));
    await controller.resolve(['Contact']);
    expect(getOutside(world)).toMatchObject({ state: 'resolved', targetId: byPhone, matchedBy: 'Phone' });

    const [chosen] = world.target.seed('Contact', [{ Name: 'Chosen', LastName: 'Chosen' }]);
    await controller.overrideReference(outside.Id, { id: chosen });
    await (await reopen(world, recipe([]))).resolve(['Contact']);
    expect(getOutside(world)).toMatchObject({ method: 'override', targetId: chosen });
  });

  it('match nothing when one of them cannot be used in the target', async () => {
    const world = buildPeopleWorld();
    world.target.seed('Contact', [{ Name: 'Zebedee Outsider', LastName: 'Outsider' }]);
    await (await createController(world, recipe(['Name', 'Gone__c']))).extract();
    expect(getOutside(world)).toMatchObject({ state: 'unresolved' });
  });

  it('are offered when both orgs can filter on them', () => {
    const source = buildPeopleWorld().source.describes.get('Contact')!;
    const target = { ...source, fields: source.fields.map((field) => ({ ...field, filterable: field.name !== 'Phone' })) };
    const names = getReferenceMatchOptions(source, target).map(({ name }) => name);
    expect(names).toContain('Email');
    ['Phone', 'Id', 'AccountId'].forEach((name) => expect(names).not.toContain(name));
  });
});

it('reports a mask on a field the source org does not have', () => {
  const describes = Object.fromEntries(buildPeopleWorld().source.describes);
  const recipe = normalizeRecipe(peopleRecipe({ masks: [{ field: 'Gone__c', kind: 'blank' }] }));
  expect(compilePlan(recipe, describes, describes, []).problems).toEqual([
    expect.objectContaining({ severity: 'error', field: 'Gone__c', message: expect.stringContaining('does not exist') }),
  ]);
});

describe('values a mask must not leave as they are', () => {
  const mask = (kind: MaskRule['kind'], value: string, field = 'Notes__c') => maskValue({ field, kind }, value) as string;

  it('replaces the letters and digits of every script', () => {
    ['田中太郎', 'Иванов', 'محمد', 'Müller', 'Mu\u0308ller', 'हिन्दी', '٣٤٥', '𠮷野', '🙂🇩🇪', 'Ng', 'A', '7', '---'].forEach((value) => {
      const masked = mask('scramble', value);
      Array.from(value.normalize('NFC')).forEach((char) => expect(masked, value).not.toContain(char));
      expect(masked.length, value).toBeGreaterThan(0);
      expect(masked.length, value).toBeLessThanOrEqual(value.length);
      expect(mask('scramble', value)).toBe(masked);
    });
    expect(mask('scramble', 'Иван Müller-42, Łódź')).toMatch(/^[A-Z][a-z]{3} [A-Z][a-z]{5}-\d{2}, [A-Z][a-z]{3}$/);
  });

  it('never gives a person their own name', () => {
    const names = Array.from({ length: 400 }, (_, i) => mask('fakeName', `Person ${i}`, 'LastName'));
    new Set(names).forEach((name) => expect(mask('fakeName', name, 'LastName')).not.toBe(name));
  });

  it('gives different addresses different replacements', () => {
    const masked = new Set(
      Array.from({ length: 200_000 }, (_, i) => mask('fakeEmail', `${hashText(`${i}`)}.${i}@company.example`, 'Email')),
    );
    expect(masked.size).toBe(200_000);
  });
});

describe('matching on masked fields', () => {
  const upsertOn = (fields: string[], masks: MaskRule[] = [], maskContactDetails = false) =>
    peopleRecipe({ writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields }], masks }, { maskContactDetails });
  const getSeverities = async (recipe: MigrationRecipe) =>
    (await createController(buildPeopleWorld(), recipe)).plan.problems.filter(({ field }) => field).map(({ severity }) => severity);

  it('is refused, because the replacement can be the real value of another record', async () => {
    const masks: MaskRule[] = [{ field: 'LastName', kind: 'fakeName' }];
    const world = buildPeopleWorld();
    const fake = maskValue(masks[0], 'Vandermeer');
    const [stranger] = world.target.seed('Contact', [{ Name: `Real ${fake}`, FirstName: 'Real', LastName: fake }]);
    const run = async () => {
      const controller = await createController(world, upsertOn(['LastName'], masks));
      await controller.extract();
      await controller.load();
    };
    await expect(run()).rejects.toThrow(/Contact\.LastName is masked.*Match on another field/);
    expect(world.target.data.get('Contact')!.get(stranger)).toMatchObject({ FirstName: 'Real', LastName: fake });

    expect(await getSeverities(upsertOn(['Name'], masks))).toEqual(['error']);
    expect(await getSeverities(upsertOn(['Email'], [{ field: 'Email', kind: 'invalidEmail' }]))).toEqual(['error']);
    expect(await getSeverities(upsertOn(['Phone'], [], true))).toEqual(['error']);
    expect(await getSeverities(peopleRecipe({ masks }))).toEqual([]);
  });

  it('is possible on fake addresses, which only a masked migration can have written', async () => {
    const world = buildPeopleWorld();
    const recipe = upsertOn(['Email'], [], true);
    expect(await getSeverities(recipe)).toEqual(['warning']);
    for (const name of ['first', 'second']) {
      const controller = await createController({ ...world, ledger: new MemoryLedger(name), staging: new MemoryStagingStore() }, recipe);
      await controller.extract();
      // The fake addresses only find what an earlier migration masked, so the first one has to be told that all are new
      const gaps = await controller.getHistoryGaps();
      expect(gaps.map(({ missing }) => missing)).toEqual(name === 'first' ? [2] : []);
      await confirmNewRecords(controller);
      await controller.load();
    }
    expect(world.target.rows('Contact')).toHaveLength(2);
  });

  it('is refused while the masked values are still stored', async () => {
    const world = buildPeopleWorld();
    await (await createController(world, peopleRecipe({ masks: [{ field: 'LastName', kind: 'fakeName' }] }))).extract();
    const controller = await reopen(world, upsertOn(['LastName']));
    await expect(controller.preview()).rejects.toThrow(/LastName was masked when it was read/);
    await expect(controller.load()).rejects.toThrow(/LastName was masked when it was read/);
    expect(world.target.rows('Contact')).toHaveLength(0);
    await (await reopen(world, upsertOn(['Phone']))).preview();
  });

  it('finds records that are not migrated by their original value only', async () => {
    const world = buildPeopleWorld();
    const rule: MaskRule = { field: 'LastName', kind: 'fakeName' };
    const [, original] = world.target.seed('Contact', [
      { Name: 'Stranger', LastName: maskValue(rule, 'Outsider') },
      { Name: 'Zebedee Outsider', LastName: 'Outsider' },
    ]);
    const references = { Contact: { mode: 'resolve', matchFields: ['LastName'] } } as unknown as MigrationRecipe['references'];
    const recipe = peopleRecipe({ masks: [rule] }, { references });
    await (await createController(world, recipe)).extract();
    const getOutside = () => Array.from(world.ledger.references.values()).find(({ sobject }) => sobject === 'Contact')!;
    expect(getOutside()).toMatchObject({ state: 'resolved', targetId: original, identityHidden: true });
    expect(getOutside().identity).not.toHaveProperty('LastName');
  });
});

describe('person accounts', () => {
  const MASK: MaskRule = { field: 'LastName', kind: 'scramble' };

  function buildPersonWorld() {
    const world = buildPeopleWorld();
    const account = fakeDescribe('Account', '001', [
      { name: 'Name', nameField: true },
      { name: 'FirstName' },
      { name: 'LastName' },
      { name: 'IsPersonAccount', type: 'boolean', createable: false, updateable: false },
      { name: 'ParentId', type: 'reference', referenceTo: ['Account'] },
    ]);
    [world.source, world.target].forEach((org) => org.describes.set('Account', account));
    world.source.table('Account').forEach((row) => Object.assign(row, { FirstName: null, LastName: null, IsPersonAccount: false }));
    const [outside] = world.source.seed('Account', [
      { Name: 'Wilhelmina Oxenford', FirstName: 'Wilhelmina', LastName: 'Oxenford', IsPersonAccount: true },
    ]);
    world.source.seed('Account', [
      { Name: 'Acme Peregrine Tolliver', FirstName: 'Peregrine', LastName: 'Tolliver', IsPersonAccount: true, ParentId: outside },
    ]);
    world.target.seed('Account', [{ Name: 'Wilhelmina Oxenford', FirstName: 'Wilhelmina', LastName: 'Oxenford', IsPersonAccount: true }]);
    return world;
  }

  const accountRecipe = (settings: Partial<ObjectSettings>, references?: MigrationRecipe['references']) =>
    buildRecipe({
      roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
      objects: { Account: settings },
      ...(references ? { references } : {}),
    });

  async function getAccounts({ staging }: Pick<World, 'staging'>) {
    const chunks = await staging.listChunks('source', 'Account');
    return (await Promise.all(chunks.map((chunk) => staging.readChunk('source', 'Account', chunk)))).flat();
  }

  it('that are not migrated keep no name when a part of it is masked or excluded', async () => {
    for (const settings of [{ masks: [MASK] }, without('LastName')]) {
      const world = buildPersonWorld();
      const controller = await createController(world, accountRecipe(settings));
      await controller.extract();
      expect(Array.from(world.ledger.references.values()).find(({ sobject }) => sobject === 'Account')).toMatchObject({
        state: 'resolved',
        identityHidden: true,
      });
      expectNowhere([getStored(world), ...(await exportFiles(controller)).values()], ['Oxenford', 'Tolliver']);
    }
  });

  it('cannot be matched on a name with a masked part', async () => {
    const recipe = accountRecipe({ masks: [MASK], writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] });
    const { plan } = await createController(buildPersonWorld(), recipe);
    expect(plan.problems).toContainEqual(expect.objectContaining({ severity: 'error', field: 'Name' }));
  });

  it('leave the names of businesses alone when it is not known which accounts they are', async () => {
    const exported = buildPersonWorld();
    const exporter = await createController(exported, accountRecipe({}));
    await exporter.extract();
    const files = await exportFiles(exporter);
    // As if the column was deleted by hand
    const [header, ...lines] = files.get('Account.csv')!.split(/\r?\n/);
    const column = header.split(',').findIndex((name) => name.includes('IsPersonAccount'));
    files.set(
      'Account.csv',
      [header, ...lines]
        .map((line) =>
          line
            .split(',')
            .filter((_, i) => i !== column)
            .join(','),
        )
        .join('\n'),
    );
    const reader = { readText: async (name: string) => files.get(name) ?? null };
    const { manifest, sourceDescribes } = await readPackageManifest(reader);
    const stored = { ledger: new MemoryLedger('import'), staging: new MemoryStagingStore() };
    const shared = { ...stored, source: null, sourceDescribes, keyPrefixes: manifest.keyPrefixes, target: exported.target };
    await (await MigrationController.create({ ...shared, recipe: manifest.recipe })).importPackage(reader, manifest);
    const recipe = normalizeRecipe(accountRecipe({ masks: [MASK] }));
    await stored.ledger.patchRun({ recipe });
    const masked = await MigrationController.create({ ...shared, recipe });
    await masked.applyStoredFieldChanges();
    const names = (await getAccounts(stored)).map(({ Name }) => Name);
    expect(names.filter((name) => /^Acme \S+$/.test(String(name)))).toHaveLength(2);
    expectNowhere([getStored(stored)], ['Tolliver']);
  });

  it('do not make the name of a business masked twice', async () => {
    const nameMask: MaskRule = { field: 'Name', kind: 'scramble' };
    const world = buildPersonWorld();
    await (await createController(world, accountRecipe({ masks: [nameMask] }))).extract();
    const before = (await getAccounts(world)).filter(({ IsPersonAccount }) => !IsPersonAccount);
    const controller = await reopen(world, accountRecipe({ masks: [nameMask, MASK] }));
    await controller.applyStoredFieldChanges();
    expect((await getAccounts(world)).filter(({ IsPersonAccount }) => !IsPersonAccount)).toEqual(before);
    expect(before).toHaveLength(2);
  });
});

describe('what is stored is purged', () => {
  const invalid = { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Gone__c'] }] } satisfies Partial<ObjectSettings>;

  it('also when the settings have an error', async () => {
    const world = buildPeopleWorld();
    await (await createController(world, peopleRecipe())).extract();
    const { status } = world.ledger.run;
    const controller = await reopen(world, peopleRecipe({ ...without('Email'), ...invalid }));
    await expect(controller.preview()).rejects.toThrow('Gone__c');
    expectNowhere([getStored(world)], ['@secret.example']);
    expect(await controller.hasStoredFieldChanges()).toBe(false);
    await expect(controller.load()).rejects.toThrow('Gone__c');
    expect(world.ledger.run.status).toBe(status);
  });

  it('before anything is exported, also when that was interrupted', async () => {
    const world = buildPeopleWorld();
    await (await createController(world, peopleRecipe())).extract();
    const recipe = peopleRecipe({ ...without('Email'), masks: [{ field: 'LastName', kind: 'scramble' }] });
    const interrupted = await reopen(world, recipe);
    const { writeChunk } = world.staging;
    world.staging.writeChunk = async () => {
      throw new Error('tab closed');
    };
    await expect(interrupted.applyStoredFieldChanges()).rejects.toThrow('tab closed');
    // Neither file may be made from what is left
    await expect(exportFiles(interrupted)).rejects.toThrow('tab closed');
    await expect(interrupted.exportResults({ writeText: async () => undefined })).rejects.toThrow('tab closed');
    world.staging.writeChunk = writeChunk;
    const results: string[] = [];
    await interrupted.exportResults({ writeText: async (_name, text) => void results.push(text) });
    expectNowhere([...results, ...(await exportFiles(interrupted)).values(), getStored(world)], ['Vandermeer', '@secret.example']);
  });

  it('of the emails of users, when no migrated object has such a field', async () => {
    const world = buildWorld(2);
    const onlyAccounts = (maskContactDetails: boolean) =>
      buildRecipe({
        roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: '' }, children: [] }],
        options: { maskContactDetails } as MigrationRecipe['options'],
      });
    await (await createController(world, onlyAccounts(false))).extract();
    expect(getStored(world)).toContain('@example.com');
    const controller = await reopen(world, onlyAccounts(true));
    expect(await controller.hasStoredFieldChanges()).toBe(true);
    await controller.applyStoredFieldChanges();
    expectNowhere([getStored(world)], ['@example.com']);
    expect(await controller.hasStoredFieldChanges()).toBe(false);
  });

  it('after a load that stopped before it sent anything', async () => {
    const world = buildPeopleWorld();
    const controller = await createController(world, peopleRecipe());
    await controller.extract();
    await world.ledger.patchRun({ phase: 'loading', status: 'failed' });
    const masked = await reopen(world, peopleRecipe({ masks: [{ field: 'LastName', kind: 'scramble' }] }));
    expect(await masked.hasStoredFieldChanges()).toBe(true);
    await masked.applyStoredFieldChanges();
    expectNowhere([getStored(world)], ['Vandermeer', 'Quackenbush']);
    expect(world.ledger.run.needsReview).toBe(true);
    await approveAndLoad(masked);
    expect(world.target.rows('Contact')).toHaveLength(2);
  });
});

describe('values that are kept in more than one place', () => {
  /** A case of a person account, whose contact has the same name, email and phone */
  function buildCaseWorld() {
    const world = buildPeopleWorld();
    const account = fakeDescribe('Account', '001', [
      { name: 'Name', nameField: true },
      { name: 'FirstName' },
      { name: 'LastName' },
      { name: 'Phone', type: 'phone' },
      { name: 'PersonEmail', type: 'email' },
      { name: 'Hobby__pc' },
      { name: 'IsPersonAccount', type: 'boolean', createable: false, updateable: false },
    ]);
    const { fields } = world.source.describes.get('Contact')!;
    const contact = { ...world.source.describes.get('Contact')!, fields: [...fields, { ...fields[1], name: 'Hobby__c' }] };
    [world.source, world.target].forEach((org) => {
      org.describes.set('Account', account);
      org.describes.set('Contact', contact);
    });
    const person = { Name: 'Wilhelmina Oxenford', FirstName: 'Wilhelmina', LastName: 'Oxenford', Phone: '777-1234' };
    [world.source, world.target].forEach((org) => {
      const [accountId] = org.seed('Account', [
        { ...person, PersonEmail: 'wo@secret.example', Hobby__pc: 'falconry', IsPersonAccount: true },
      ]);
      const [contactId] = org.seed('Contact', [{ ...person, Email: 'wo@secret.example', Hobby__c: 'falconry', AccountId: accountId }]);
      if (org === world.source) {
        org.data.set('Case', new Map());
        org.seed('Case', [{ Subject: 'Leaking roof', AccountId: accountId, ContactId: contactId }]);
      }
    });
    return world;
  }

  const caseRecipe = (objects: MigrationRecipe['objects'], matchFields: Record<string, string[]>) =>
    buildRecipe({
      roots: [{ id: 'cases', sobject: 'Case', via: { kind: 'root', where: '' }, children: [] }],
      objects,
      references: Object.fromEntries(
        Object.entries(matchFields).map(([sobject, fields]) => [sobject, { mode: 'resolve', matchFields: fields }]),
      ) as unknown as MigrationRecipe['references'],
    });
  const mask = (...fields: string[]) => ({ masks: fields.map((field): MaskRule => ({ field, kind: 'blank' })) }) as ObjectSettings;

  it.each([
    ['Account' as const, mask('LastName'), ['Oxenford']],
    ['Account' as const, without('FirstName') as ObjectSettings, ['Wilhelmina']],
    ['Account' as const, mask('Phone', 'PersonEmail', 'Hobby__pc'), ['777-1234', 'wo@secret', 'falconry']],
    ['Contact' as const, mask('LastName'), ['Oxenford']],
    ['Contact' as const, mask('Phone', 'Email', 'Hobby__c'), ['777-1234', 'wo@secret', 'falconry']],
  ])('are hidden for a person account and its contact: %s %#', async (sobject, settings, secrets) => {
    const world = buildCaseWorld();
    const matchFields = { Contact: ['Email', 'Phone', 'Hobby__c'], Account: ['PersonEmail', 'Phone', 'Hobby__pc'] };
    const controller = await createController(world, caseRecipe({ [sobject]: settings }, matchFields));
    await controller.extract();
    expectNowhere([getStored(world), ...(await exportFiles(controller)).values()], secrets);
    const references = Array.from(world.ledger.references.values()).filter((reference) =>
      ['Account', 'Contact'].includes(reference.sobject),
    );
    expect(references).toHaveLength(2);
    references.forEach((reference) => expect(reference).toMatchObject({ state: 'resolved', identityHidden: true }));
  });

  it('stay for a contact when the org has no person accounts', async () => {
    const world = buildPeopleWorld();
    const recipe = peopleRecipe();
    recipe.objects.Account = without('LastName', 'Phone') as ObjectSettings;
    await (await createController(world, recipe)).extract();
    expect(Array.from(world.ledger.references.values()).find(({ sobject }) => sobject === 'Contact')?.identity.Name).toBe(
      'Zebedee Outsider',
    );
  });

  it('hides the label of a record chosen by hand, and keeps the choice', async () => {
    const world = buildPeopleWorld();
    const controller = await createController(world, peopleRecipe());
    await controller.extract();
    const getOutside = () => Array.from(world.ledger.references.values()).find(({ sobject }) => sobject === 'Contact')!;
    const [chosen] = world.target.seed('Contact', [{ Name: 'Zebedee Outsider', LastName: 'Outsider' }]);
    const target = { id: chosen, label: 'Zebedee Outsider' };
    await controller.overrideReference(getOutside().sourceId, target);
    const masked = await reopen(world, peopleRecipe({ masks: [{ field: 'LastName', kind: 'scramble' }] }));
    await masked.applyStoredFieldChanges();
    const expectHidden = () => {
      expect(getOutside()).toMatchObject({ method: 'override', targetId: chosen, state: 'resolved' });
      expectNowhere([getStored(world)], ['Outsider']);
    };
    expectHidden();
    await masked.overrideReference(getOutside().sourceId, target);
    expectHidden();
  });

  const buildDrift = (world: World, field: string) => {
    const [row] = ledgerRows(world, 'Contact');
    const { LastName, Notes__c } = PEOPLE[0];
    return {
      sobject: 'Contact',
      count: 1,
      records: [
        {
          sourceId: row.sourceId,
          name: row.name,
          reviewed: null,
          now: {
            action: 'update' as const,
            targetId: null,
            changes: [
              { field, from: 'likes rowing', to: field === 'LastName' ? LastName : Notes__c },
              { field: 'Level__c', from: null, to: 'Gold' },
            ],
          },
        },
      ],
    };
  };

  it.each([false, true])('go from what a stopped load found to differ (records written: %s)', async (isWritten) => {
    const world = buildPeopleWorld();
    const controller = await createController(world, peopleRecipe());
    await controller.extract();
    if (isWritten) {
      await controller.load();
    } else {
      await world.ledger.patchRun({ phase: 'loading' });
    }
    await world.ledger.patchRun({ needsReview: true, reviewDrift: buildDrift(world, 'Notes__c') });
    const changed = await reopen(world, peopleRecipe(without('Notes__c', 'FirstName')));
    expect(await changed.hasStoredFieldChanges()).toBe(true);
    await changed.applyStoredFieldChanges();
    expect(await changed.hasStoredFieldChanges()).toBe(false);
    expectNowhere([JSON.stringify(world.ledger.run.reviewDrift)], ['sailing', 'rowing', 'Philippa']);
    expect(world.ledger.run.reviewDrift).toMatchObject({ count: 1, records: [{ now: { changes: [{ field: 'Level__c', to: 'Gold' }] } }] });
    expect(world.ledger.run.needsReview).toBe(true);
    await expect(changed.load()).rejects.toThrow('have to be reviewed');
  });

  it('are left out of the results when they were excluded or masked after writing', async () => {
    for (const settings of [without('LastName'), { masks: [{ field: 'LastName', kind: 'fakeName' } as MaskRule] }]) {
      const world = buildPeopleWorld();
      const controller = await createController(world, peopleRecipe());
      await controller.extract();
      await controller.load();
      const [{ sourceId }] = ledgerRows(world, 'Contact');
      await world.ledger.updateRecords([
        { sourceId, patch: { error: { code: 'DUPLICATE', message: 'Vandermeer exists' }, droppedLookups: ['of Vandermeer'] } },
      ]);
      const before = JSON.stringify([ledgerRows(world), Array.from(world.staging.chunks.entries())]);
      const changed = await reopen(world, peopleRecipe(settings));
      const files: string[] = [];
      await changed.exportResults({ writeText: async (_name, text) => void files.push(text) });
      const rows: { name: string; sobject: string }[] = [];
      await changed.iterateResults(async (page) => void rows.push(...page));
      expectNowhere([...files, JSON.stringify(rows)], ['Vandermeer', 'Quackenbush']);
      expect(rows.filter(({ sobject }) => sobject === 'Contact').map(({ name }) => name)).toEqual([
        expect.stringContaining('Philippa'),
        expect.stringContaining('Bartholomew'),
      ]);
      expect(rows.filter(({ sobject }) => sobject === 'Account').map(({ name }) => name)).toEqual(['Acme 0', 'Acme 1']);
      const [{ targetId }] = ledgerRows(world, 'Contact');
      const removed = world.target.table('Contact').get(targetId!)!;
      world.target.table('Contact').delete(targetId!);
      const { missingRecords } = await changed.verify();
      expect(missingRecords).toEqual([expect.objectContaining({ name: expect.stringContaining('Philippa') })]);
      expectNowhere([JSON.stringify(missingRecords)], ['Vandermeer']);
      world.target.table('Contact').set(targetId!, removed);
      // Undo and verify still have what they need
      expect(JSON.stringify([ledgerRows(world), Array.from(world.staging.chunks.entries())])).toBe(before);
      await changed.undo();
      expect(world.target.rows('Contact')).toHaveLength(0);
    }
  });
});

it('checks a fixed value against the field', () => {
  const getProblem = (type: string, value: string, target = {}) =>
    getMaskProblem({ field: 'Any__c', kind: 'constant', value }, { name: 'Any__c', type: type as never }, {
      nillable: true,
      length: 40,
      unique: false,
      externalId: false,
      ...target,
    } as never);
  const picklistValues = ['Gold', 'Silver'].map((value) => ({ value, active: true }));
  const picklist = { restrictedPicklist: true, picklistValues };
  expect(getProblem('email', 'hello')).toContain('not an email address');
  expect(getProblem('email', 'nobody@example.invalid')).toBeNull();
  expect(getProblem('string', '   ')).toContain('no replacement');
  expect(getProblem('phone', '5'.repeat(41))).toContain('longer than 40');
  expect(getProblem('picklist', 'Bronze', picklist)).toContain('not in the picklist');
  expect(getProblem('picklist', 'Bronze', { picklistValues })).toBeNull();
  expect(getProblem('multipicklist', 'Gold;Silver', picklist)).toBeNull();
  expect(getProblem('multipicklist', 'Gold;Bronze', picklist)).toContain('not in the picklist');
});
