import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import type { MigrationControllerOptions } from '../controller';
import { MigrationController } from '../controller';
import { parseCsv, toCsv } from '../csv';
import type { PackageManifest } from '../package';
import { readPackageManifest } from '../package';
import { getPackageRecipe } from '../package-action';
import { assertPackageTarget } from '../package-history';
import type { LoadPreview } from '../preview';
import type { MigrationRecipe } from '../types';
import { FakeNetworkError, FakeOrg, fakeOrgInfo } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildDescribes, buildRecipe, buildWorld, byName, confirmNewRecords, createController, SOURCE_ORG } from './world';

type Files = Map<string, string>;

/** To the history every opened package is a migration of its own */
let packageCount = 0;

async function exportFiles(world: World, recipe?: MigrationRecipe): Promise<Files> {
  const controller = await createController(world, recipe);
  await controller.extract();
  return exportFrom(controller);
}

async function exportFrom(controller: MigrationController): Promise<Files> {
  const files: Files = new Map();
  await controller.exportPackage({ writeText: async (name, text) => void files.set(name, text) });
  return files;
}

function editManifest(files: Files, change: Partial<PackageManifest>) {
  files.set('manifest.json', JSON.stringify({ ...JSON.parse(files.get('manifest.json')!), ...change }));
}

function editCsv(files: Files, name: string, edit: (rows: string[][], column: (field: string) => number) => string[][]) {
  const [header, ...rows] = parseCsv(files.get(name)!);
  files.set(
    name,
    toCsv(
      header,
      edit(rows, (field) => header.indexOf(field)),
    ),
  );
}

const getReader = (files: Files) => ({ readText: async (name: string) => files.get(name) ?? null });

/** One opened package. `reopen` builds the controller again from what is stored, as the app does. */
async function preparePackage(world: World, files: Files, target: FakeOrg = world.target) {
  const reader = getReader(files);
  const { manifest, sourceDescribes } = await readPackageManifest(reader);
  const ledger = new MemoryLedger(`package-${++packageCount}`, manifest.recipe);
  const staging = new MemoryStagingStore();
  const reopen = async (options: Partial<MigrationControllerOptions> = {}) =>
    MigrationController.create({
      recipe: (await ledger.getRun()).recipe,
      source: null,
      sourceInfo: manifest.source as MigrationControllerOptions['sourceInfo'],
      sourceDescribes,
      keyPrefixes: manifest.keyPrefixes,
      target,
      ledger,
      staging,
      idMap: world.idMap,
      ...options,
    });
  return { ledger, manifest, reader, reopen };
}

async function openPackage(world: World, files: Files, target?: FakeOrg) {
  const prepared = await preparePackage(world, files, target);
  const controller = await prepared.reopen();
  await controller.importPackage(prepared.reader, prepared.manifest);
  return { ...prepared, controller };
}

const countInserts = (preview: LoadPreview[]) =>
  Object.fromEntries(preview.filter(({ insert }) => insert).map(({ sobject, insert }) => [sobject, insert]));
const ALL_INSERTED = { Account: 3, Contact: 6, Case: 3, Detail__c: 3 };
const countRows = (org: FakeOrg) =>
  Object.fromEntries(['Account', 'Contact', 'Case', 'Detail__c'].map((sobject) => [sobject, org.rows(sobject).length]));

describe('opening a package again', () => {
  it('matches the records it created before, in this instance and after a reopen', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    await approveAndLoad((await openPackage(world, files)).controller);
    const { controller, ledger, reopen } = await openPackage(world, files);

    expect(countInserts(await controller.preview())).toEqual({});
    expect(countInserts(await (await reopen()).preview())).toEqual({});
    const run = await ledger.getRun();
    expect(run.packageHistory?.Account).toMatchObject({ matched: 3, linked: 0, unrecognized: 0 });
    expect(run.recipe.objects.Account).toMatchObject({ writeMode: 'upsert', matchKeys: [{ kind: 'previousRun', writtenOnly: true }] });
    expect(controller.recipe).toEqual(run.recipe);

    await approveAndLoad(controller);
    expect(countRows(world.target)).toEqual(ALL_INSERTED);
  });

  it('does not go by the record Ids of the orgs it was made for', async () => {
    const world = buildWorld();
    const matchKeys = [{ kind: 'sameId' as const }];
    const files = await exportFiles(world, buildRecipe({ objects: { Account: { writeMode: 'insertIfAbsent', matchKeys } }, setup: {} }));
    const { manifest, reader } = await preparePackage(world, files);
    const { sourceDescribes } = await readPackageManifest(reader);
    const recipe = await getPackageRecipe(world.target, reader, manifest, sourceDescribes);
    expect(recipe.objects.Account).toMatchObject({ writeMode: 'insertIfAbsent', matchKeys: [] });
  });

  it('keeps the choice to insert again, also when the import is resumed', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    await approveAndLoad((await openPackage(world, files)).controller);
    const { ledger, reopen, reader, manifest } = await openPackage(world, files);
    const { recipe } = await ledger.getRun();
    await ledger.patchRun({
      recipe: { ...recipe, objects: { ...recipe.objects, Account: { ...recipe.objects.Account, writeMode: 'create' } } },
    });
    const controller = await reopen();
    await controller.importPackage(reader, manifest);
    expect(controller.recipe.objects.Account.writeMode).toBe('create');
    expect(countInserts(await controller.preview()).Account).toBe(3);
  });

  it('updates values that were edited in the package, and binds new children to existing parents', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    await approveAndLoad((await openPackage(world, files)).controller);
    editCsv(files, 'Account.csv', (rows, column) =>
      rows.map((row) => row.map((cell, i) => (i === column('Industry') && row[column('Name')] === 'Acme 1' ? 'Retail' : cell))),
    );
    editCsv(files, 'Contact.csv', (rows, column) => {
      const added = rows[0].map(() => '');
      added[column('Id')] = 'my new contact';
      added[column('LastName')] = 'Added';
      added[column('AccountId')] = world.ids.accounts[1];
      return [...rows, added];
    });

    const { controller, ledger } = await openPackage(world, files);
    expect((await ledger.getRun()).packageHistory?.Contact).toMatchObject({ matched: 6, unrecognized: 1 });
    await expect(controller.preview()).rejects.toThrow('1 of 7 Contact records were not migrated before');
    await confirmNewRecords(controller);
    expect(countInserts(await controller.preview())).toEqual({ Contact: 1 });
    await approveAndLoad(controller);
    const account = byName(world.target, 'Account', 'Name', 'Acme 1');
    expect(account.Industry).toBe('Retail');
    expect(byName(world.target, 'Contact', 'LastName', 'Added').AccountId).toBe(account.Id);
    expect(countRows(world.target)).toEqual({ ...ALL_INSERTED, Contact: 7 });
  });

  it('creates only what is missing after a load that failed for some records', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    world.target.validate = (op, sobject, record) =>
      sobject === 'Contact' && record.LastName === 'Lead 1' ? { code: 'CUSTOM_VALIDATION', message: 'No' } : null;
    await approveAndLoad((await openPackage(world, files)).controller);
    expect(world.target.rows('Contact')).toHaveLength(5);
    world.target.validate = () => null;

    const { controller } = await openPackage(world, files);
    await confirmNewRecords(controller);
    expect(countInserts(await controller.preview()).Contact).toBe(1);
    await approveAndLoad(controller);
    expect(countRows(world.target)).toEqual(ALL_INSERTED);
    expect(byName(world.target, 'Contact', 'LastName', 'Lead 1').AccountId).toBe(byName(world.target, 'Account', 'Name', 'Acme 1').Id);
  });

  it('inserts into another target, a refreshed sandbox, and after an undo', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    const first = (await openPackage(world, files)).controller;
    await approveAndLoad(first);

    const otherTarget = new FakeOrg(fakeOrgInfo('00Doth000000001'), buildDescribes());
    const other = await openPackage(world, files, otherTarget);
    expect(countInserts(await other.controller.preview())).toEqual(ALL_INSERTED);
    expect((await other.ledger.getRun()).recipe.objects).toEqual({});

    const refreshed = new FakeOrg(world.target.orgInfo, buildDescribes());
    expect(countInserts(await (await openPackage(world, files, refreshed)).controller.preview())).toEqual(ALL_INSERTED);

    await first.undo();
    expect(world.idMap.map.size).toBe(0);
    expect(countInserts(await (await openPackage(world, files)).controller.preview())).toEqual(ALL_INSERTED);
  });

  it.each(['reading the rows', 'looking up what was written before', 'matching the lookups'])(
    'behaves the same when it was interrupted while %s',
    async (moment) => {
      const world = buildWorld();
      const files = await exportFiles(world);
      await approveAndLoad((await openPackage(world, files)).controller);

      const { ledger, manifest, reader, reopen } = await preparePackage(world, files);
      const interrupted = await reopen();
      const stop = () => {
        throw new Error('stopped');
      };
      const spy =
        moment === 'reading the rows'
          ? vi.spyOn(ledger, 'putReferences').mockImplementation(stop)
          : moment === 'looking up what was written before'
            ? vi.spyOn(world.idMap, 'getEntries').mockImplementation(stop)
            : vi.spyOn(ledger, 'iterateReferences').mockImplementation(stop);
      await expect(interrupted.importPackage(reader, manifest)).rejects.toThrow('stopped');
      spy.mockRestore();

      const resumed = await reopen();
      await resumed.importPackage(reader, manifest);
      expect(countInserts(await resumed.preview())).toEqual({});
      expect((await ledger.getRun()).packageHistory?.Account.matched).toBe(3);
    },
  );

  it('falls back on history when a chosen match field was edited, without overruling the field', async () => {
    const world = buildWorld();
    const recipe = buildRecipe({
      roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
      objects: { Account: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] } },
    });
    const files = await exportFiles(world, recipe);
    await approveAndLoad((await openPackage(world, files)).controller);
    editCsv(files, 'Account.csv', (rows, column) =>
      rows.map((row) => row.map((cell, i) => (i === column('Name') && cell === 'Acme 1' ? 'Renamed' : cell))),
    );
    const { controller } = await openPackage(world, files);
    expect(controller.recipe.objects.Account.matchKeys).toEqual([
      { kind: 'fields', fields: ['Name'] },
      { kind: 'previousRun', writtenOnly: true },
    ]);
    await approveAndLoad(controller);
    expect(
      world.target
        .rows('Account')
        .map(({ Name }) => Name)
        .sort(),
    ).toEqual(['Acme 0', 'Acme 2', 'Renamed']);
  });

  it('links to records of an object that cannot be edited in the target', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    world.target.describes.get('Detail__c')!.updateable = false;
    await approveAndLoad((await openPackage(world, files)).controller);
    const { controller } = await openPackage(world, files);
    expect(controller.recipe.objects.Detail__c.writeMode).toBe('insertIfAbsent');
    await approveAndLoad(controller);
    expect(world.target.rows('Detail__c')).toHaveLength(3);
  });

  it('does not take a made-up Id of the right length for a record of an earlier package', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    const addAccount = (name: string) =>
      editCsv(files, 'Account.csv', (rows, column) => {
        const added = rows[0].map(() => '');
        added[column('Id')] = 'NEWACCOUNT00001';
        added[column('Name')] = name;
        return [...rows.filter((row) => !row[column('Id')].startsWith('NEW')), added];
      });
    addAccount('First');
    await approveAndLoad((await openPackage(world, files)).controller);
    addAccount('Second');
    const { controller } = await openPackage(world, files);
    await confirmNewRecords(controller);
    await approveAndLoad(controller);
    expect(byName(world.target, 'Account', 'Name', 'First')).toBeTruthy();
    expect(byName(world.target, 'Account', 'Name', 'Second')).toBeTruthy();
  });
});

describe('a package that does not say where it came from', () => {
  it('remembers what it created, also once it is edited or downloaded again', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    editManifest(files, { source: null });
    const { controller: first, ledger } = await openPackage(world, files);
    await approveAndLoad(first);
    expect(world.idMap.map.size).toBe(15);
    expect((await ledger.getRun()).sourceOrgId).toMatch(/^pkg-/);

    editCsv(files, 'Account.csv', (rows) => rows.slice(1));
    const { controller, reopen } = await openPackage(world, files);
    expect(countInserts(await controller.preview())).toEqual({});
    expect((await reopen()).canMatchPreviousRun).toBe(true);
    const downloadedAgain = await exportFrom(controller);
    expect(countInserts(await (await openPackage(world, downloadedAgain)).controller.preview())).toEqual({});

    await first.undo();
    expect(world.idMap.map.size).toBe(0);
  });

  it('does not share history with another such package', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    editManifest(files, { source: null });
    await approveAndLoad((await openPackage(world, files)).controller);
    editManifest(files, { createdAt: '2020-01-01T00:00:00.000Z' });
    expect(countInserts(await (await openPackage(world, files)).controller.preview())).toEqual(ALL_INSERTED);
  });

  it('is refused by the org that has its records, before anything is stored', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    editManifest(files, { source: null });
    const { ledger, manifest, reader, reopen } = await preparePackage(world, files, world.source);
    await expect((await reopen()).importPackage(reader, manifest)).rejects.toThrow(/already in the target org with the same Ids/);
    expect(ledger.records.size).toBe(0);
    expect(world.source.calls).toEqual([]);
  });

  it('treats an empty source org Id as unknown', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    editManifest(files, { source: { orgId: '', label: '' } });
    await expect(openPackage(world, files, world.source)).rejects.toThrow(/already in the target org/);
    const { controller } = await openPackage(world, files);
    await approveAndLoad(controller);
    expect(countInserts(await (await openPackage(world, files)).controller.preview())).toEqual({});
  });
});

describe('the source org as the target', () => {
  it('is refused when only the package or the stored migration says where the records came from', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    const { ledger, manifest, reader, reopen } = await preparePackage(world, files, world.source);
    await expect((await reopen({ sourceInfo: null })).importPackage(reader, manifest)).rejects.toThrow(/Select another target org/);

    await ledger.patchRun({ sourceOrgId: SOURCE_ORG, targetOrgId: SOURCE_ORG });
    await expect(reopen({ sourceInfo: null })).rejects.toThrow('The target org must be different from the source org.');
  });

  it('is recognized in both the 15 and the 18 character form', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    editManifest(files, { source: { orgId: `${SOURCE_ORG}AAA`, label: 'Source' } });
    await expect(openPackage(world, files, world.source)).rejects.toThrow('The target org must be different from the source org.');
  });
});

const accountsOnly = (settings: MigrationRecipe['objects'][string] = {}, options: Partial<MigrationRecipe['options']> = {}) =>
  buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account: settings },
    options: options as MigrationRecipe['options'],
  });
const names = (org: FakeOrg) =>
  org
    .rows('Account')
    .map(({ Name }) => Name)
    .sort();
const NAMES = ['Acme 0', 'Acme 1', 'Acme 2'];

async function changeSettings(ledger: MemoryLedger, settings: MigrationRecipe['objects'][string]) {
  const { recipe } = await ledger.getRun();
  await ledger.patchRun({ recipe: { ...recipe, objects: { ...recipe.objects, Account: { ...recipe.objects.Account, ...settings } } } });
}

describe('history that is not stored', () => {
  it('is written before the outcome, so a crash in between does not lose it', async () => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly());
    const { controller, ledger } = await openPackage(world, files);
    const commitBatch = ledger.commitBatch.bind(ledger);
    const spy = vi.spyOn(ledger, 'commitBatch').mockImplementation(async (batch, changes) => {
      if (batch.state === 'settled') {
        throw new Error('crashed');
      }
      await commitBatch(batch, changes);
    });
    await expect(approveAndLoad(controller)).rejects.toThrow('crashed');
    spy.mockRestore();
    expect(world.idMap.map.size).toBe(3);
    expect(countInserts(await (await openPackage(world, files)).controller.preview())).toEqual({});
  });

  it('is completed by the next start when it could not be written, and never keeps known results from being stored', async () => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly({}, { canary: true, batchSize: 1 }));
    const { controller, ledger, reopen } = await openPackage(world, files);
    const spy = vi.spyOn(world.idMap, 'put').mockRejectedValue(new Error('no space'));
    await expect(approveAndLoad(controller)).rejects.toThrow(/first batch/);
    expect(await ledger.countRecords({ states: ['created'] })).toBe(1);
    expect(world.idMap.map.size).toBe(0);
    spy.mockRestore();
    await (await reopen()).load();
    expect(world.idMap.map.size).toBe(3);
    expect(world.idMap.written.size).toBe(3);
  });

  it('is completed at the end of the load', async () => {
    const world = buildWorld();
    const { controller } = await openPackage(world, await exportFiles(world, accountsOnly()));
    vi.spyOn(world.idMap, 'put').mockRejectedValueOnce(new Error('blocked'));
    await approveAndLoad(controller);
    expect(world.idMap.map.size).toBe(3);
  });

  it('does not take over an entry of a later migration', async () => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly());
    const { controller, reopen } = await openPackage(world, files);
    await approveAndLoad(controller);
    const [key] = world.idMap.map.keys();
    world.idMap.map.set(key, '001tgt000000099AAA');
    await (await reopen()).load();
    expect(world.idMap.map.get(key)).toBe('001tgt000000099AAA');
  });

  it('puts back what was remembered before when a batch was settled twice', async () => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly());
    await approveAndLoad((await openPackage(world, files)).controller);
    const remembered = new Map(world.idMap.map);

    // Inserts them again on purpose, and loses the outcome of a request Salesforce did answer
    const again = await openPackage(world, files);
    await changeSettings(again.ledger, { writeMode: 'create', matchKeys: [] });
    const controller = await again.reopen({ timing: { lostRequestMs: 0, lostRequestPollMs: 1 } });
    const commitBatch = again.ledger.commitBatch.bind(again.ledger);
    let crashes = 1;
    vi.spyOn(again.ledger, 'commitBatch').mockImplementation(async (batch, changes) => {
      if (batch.state === 'settled' && crashes-- > 0) {
        throw new Error('crashed');
      }
      await commitBatch(batch, changes);
    });
    await expect(approveAndLoad(controller)).rejects.toThrow('crashed');
    await controller.preview();
    await controller.retry(undefined, { approvedReview: (await again.ledger.getRun()).review!.id }).catch(() => undefined);
    const unknown = Array.from(again.ledger.records.values()).filter(({ state }) => state === 'unknown');
    expect(unknown).toHaveLength(3);
    await controller.decide(
      unknown.map(({ sourceId }) => sourceId),
      { kind: 'create' },
    );
    await approveAndLoad(controller);
    await controller.undo();
    // The records of the lost request stayed behind, the ones made after it are gone and what was known before is back
    expect(world.idMap.map).toEqual(remembered);
  });
});

describe('two copies of a package that are open at the same time', () => {
  it('updates what the other copy wrote after this one was opened', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    const first = await openPackage(world, files);
    const second = await openPackage(world, files);
    expect(second.controller.recipe.objects.Account?.writeMode ?? 'create').toBe('create');
    const { recipeRevision: before = 0 } = await second.ledger.getRun();
    await approveAndLoad(first.controller);

    expect(countInserts(await second.controller.preview())).toEqual({});
    const run = await second.ledger.getRun();
    expect(run.recipe).toEqual(second.controller.recipe);
    expect(run.recipeRevision).toBe(before + 1);
    expect(run.packageHistory?.Account.matched).toBe(3);
    // The review was made with the new settings, so it can be approved as it is, also after opening the migration again
    await (await second.reopen()).retry(undefined, { approvedReview: run.review!.id, requireReview: true });
    expect(countRows(world.target)).toEqual(ALL_INSERTED);
  });

  it('stops a start that was reviewed before the other copy wrote the records', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    const first = await openPackage(world, files);
    const second = await openPackage(world, files);
    const [{ reviewId }] = await second.controller.preview();
    await approveAndLoad(first.controller);

    await expect(second.controller.retry(undefined, { approvedReview: reviewId, requireReview: true })).rejects.toThrow(
      /no longer as reviewed/,
    );
    expect(countRows(world.target)).toEqual(ALL_INSERTED);
    expect((await second.ledger.getRun()).reviewDrift?.records[0].now).toMatchObject({ isMigratedAlready: true });

    expect(countInserts(await second.controller.preview())).toEqual({});
    await approveAndLoad(second.controller);
    expect(countRows(world.target)).toEqual(ALL_INSERTED);
  });

  it('matches the rest when the other copy finished while this one was paused', async () => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly({}, { canary: true, batchSize: 1 }));
    const first = await openPackage(world, files);
    await expect(approveAndLoad(first.controller)).rejects.toThrow(/first batch/);
    const second = await openPackage(world, files);
    await confirmNewRecords(second.controller);
    expect(countInserts(await second.controller.preview())).toEqual({ Account: 2 });
    // Its own first batch is a pause as well
    await approveAndLoad(second.controller).catch(() => undefined);
    await second.controller.load();
    expect(names(world.target)).toEqual(NAMES);

    const reopened = await first.reopen();
    await expect(reopened.load()).rejects.toThrow(/no longer as reviewed/);
    await approveAndLoad(reopened);
    expect(names(world.target)).toEqual(NAMES);
  });

  it('keeps Insert when the user chose it, says how many exist, and writes them once that was reviewed', async () => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly());
    const second = await openPackage(world, files);
    await changeSettings(second.ledger, { writeMode: 'upsert', matchKeys: [{ kind: 'previousRun' }] });
    await approveAndLoad((await openPackage(world, files)).controller);
    // The user has seen that they exist by the time they go back to Insert
    await (await second.reopen()).preview();
    await changeSettings(second.ledger, { writeMode: 'create' });
    const controller = await second.reopen();
    expect(countInserts(await controller.preview())).toEqual({ Account: 3 });
    expect((await second.ledger.getRun()).packageHistory?.Account.matched).toBe(3);
    await approveAndLoad(controller);
    expect(world.target.rows('Account')).toHaveLength(6);
  });

  it('also stops a migration between two orgs', async () => {
    const world = buildWorld();
    const first = await createController(world, accountsOnly());
    await first.extract();
    const other = { ...world, ledger: new MemoryLedger('other'), staging: new MemoryStagingStore() };
    const second = await createController(other, accountsOnly());
    await second.extract();
    const [{ reviewId }] = await second.preview();
    await approveAndLoad(first);
    await expect(second.retry(undefined, { approvedReview: reviewId })).rejects.toThrow(/no longer as reviewed/);
    expect(names(world.target)).toEqual(NAMES);
  });
});

describe('what a stopped import leaves', () => {
  it.each(['getEntries' as const, 'iterateReferences' as const])('is not ready to migrate when it stopped in %s', async (method) => {
    const world = buildWorld();
    const files = await exportFiles(world);
    const { ledger, manifest, reader, reopen } = await preparePackage(world, files);
    const controller = await reopen();
    let phase: string | undefined;
    const stop = async () => {
      phase = ledger.run.phase;
      throw new Error('stopped');
    };
    if (method === 'getEntries') {
      vi.spyOn(world.idMap, method).mockImplementation(stop);
    } else {
      vi.spyOn(ledger, method).mockImplementation(stop);
    }
    await expect(controller.importPackage(reader, manifest)).rejects.toThrow('stopped');
    expect(['extracting', 'resolving']).toContain(phase);
    expect(['extracting', 'resolving']).toContain((await ledger.getRun()).phase);
  });

  it('reports what it is doing while it looks for earlier records', async () => {
    const world = buildWorld();
    const { manifest, reader, reopen } = await preparePackage(world, await exportFiles(world));
    const onProgress = vi.fn();
    await (await reopen({ onProgress })).importPackage(reader, manifest);
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ step: 'history', sobject: 'Account', done: 3, total: 3 }));
  });
});

describe('matches that are not clear', () => {
  const matchByName = (onAmbiguous: 'createNew' | 'ask' | 'skip' | 'oldest') =>
    accountsOnly({ writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }], onAmbiguous });

  it.each(['createNew', 'ask', 'skip', 'oldest'] as const)('uses the record from before when several match (%s)', async (rule) => {
    const world = buildWorld();
    const files = await exportFiles(world, matchByName(rule));
    await approveAndLoad((await openPackage(world, files)).controller);
    const own = byName(world.target, 'Account', 'Name', 'Acme 1').Id;
    const [twin] = world.target.seed('Account', [{ Name: 'Acme 1', Industry: 'Other', CreatedDate: '2001-01-01T00:00:00.000Z' }]);
    editCsv(files, 'Account.csv', (rows, column) => rows.map((row) => row.map((cell, i) => (i === column('Industry') ? 'Retail' : cell))));
    await approveAndLoad((await openPackage(world, files)).controller);
    expect(world.target.rows('Account')).toHaveLength(4);
    expect(world.target.table('Account').get(own)?.Industry).toBe('Retail');
    expect(world.target.table('Account').get(twin)?.Industry).toBe('Other');
  });

  it.each(['createNew', 'ask', 'skip'] as const)('uses the records from before when rows share a match (%s)', async (rule) => {
    const world = buildWorld();
    const files = await exportFiles(world, matchByName(rule));
    await approveAndLoad((await openPackage(world, files)).controller);
    const ids = world.target.rows('Account').map(({ Id }) => Id);
    // Two rows get the name of a third, so all of them match one record
    editCsv(files, 'Account.csv', (rows, column) => rows.map((row) => row.map((cell, i) => (i === column('Name') ? 'Acme 1' : cell))));
    await approveAndLoad((await openPackage(world, files)).controller);
    expect(names(world.target)).toEqual(['Acme 1', 'Acme 1', 'Acme 1']);
    expect(world.target.rows('Account').map(({ Id }) => Id)).toEqual(ids);
  });
});

describe('records an earlier migration only linked to', () => {
  const linkByName = accountsOnly({ writeMode: 'insertIfAbsent', matchKeys: [{ kind: 'fields', fields: ['Name'] }] });

  it('are not updated because a package is opened', async () => {
    const world = buildWorld();
    const [own] = world.target.seed('Account', [{ Name: 'Acme 1', Industry: 'Of the customer' }]);
    const linking = await createController(world, linkByName);
    await linking.extract();
    await approveAndLoad(linking);
    expect(world.idMap.map.size).toBe(3);

    const files = await exportFiles({ ...world, ledger: new MemoryLedger('export'), staging: new MemoryStagingStore() }, accountsOnly());
    const { controller, ledger } = await openPackage(world, files);
    expect((await ledger.getRun()).packageHistory?.Account).toMatchObject({ matched: 2, linked: 1 });
    await confirmNewRecords(controller);
    expect(countInserts(await controller.preview())).toEqual({ Account: 1 });
    await approveAndLoad(controller);
    expect(world.target.table('Account').get(own)?.Industry).toBe('Of the customer');
  });

  it('leave Insert as it is when there is nothing else, also for entries that do not say', async () => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly());
    await approveAndLoad((await openPackage(world, files)).controller);
    world.idMap.written.clear();
    const { controller, ledger } = await openPackage(world, files);
    expect((await ledger.getRun()).packageHistory?.Account).toMatchObject({ matched: 0, linked: 3 });
    expect(controller.recipe.objects.Account?.writeMode ?? 'create').toBe('create');
  });

  it('count as linked again once an update of them is undone, unless an earlier migration made them', async () => {
    const world = buildWorld();
    world.target.seed('Account', [{ Name: 'Acme 1', Industry: 'Of the customer' }]);
    const files = await exportFiles(world, accountsOnly({ writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] }));
    const first = (await openPackage(world, files)).controller;
    await approveAndLoad(first);
    expect(world.idMap.written.size).toBe(3);

    editCsv(files, 'Account.csv', (rows, column) => rows.map((row) => row.map((cell, i) => (i === column('Industry') ? 'Retail' : cell))));
    const second = (await openPackage(world, files)).controller;
    await approveAndLoad(second);
    await second.undo();
    expect(world.idMap.written.size).toBe(3);
    await first.undo();
    expect(Array.from(world.idMap.map.values())).toEqual([byName(world.target, 'Account', 'Name', 'Acme 1').Id]);
    expect(world.idMap.written.size).toBe(0);
  });
});

describe('Ids that were typed', () => {
  it('are not matched with an entry an earlier version remembered for a made-up Id', async () => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly());
    editCsv(files, 'Account.csv', (rows, column) => [rows[0].map((cell, i) => (i === column('Id') ? '001000000000NEW001' : cell))]);
    const [other] = world.target.seed('Account', [{ Name: 'Other', Industry: 'Other' }]);
    await world.idMap.put(SOURCE_ORG, (await world.target.info()).orgId, [
      { sourceId: '001000000000NEW001', targetId: other, sobject: 'Account', isWritten: true },
    ]);
    const { controller, ledger } = await openPackage(world, files);
    expect((await ledger.getRun()).packageHistory?.Account).toMatchObject({ matched: 0, unrecognized: 1 });
    await approveAndLoad(controller);
    expect(world.target.table('Account').get(other)?.Name).toBe('Other');
    expect(world.target.rows('Account')).toHaveLength(2);
  });

  it.each(['001000000000NEW001', '001000000000NEW'])('are not remembered for the next package (%s)', async (madeUpId) => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly());
    const original = new Map(files);
    const addAccount = (target: Files, name: string) =>
      editCsv(target, 'Account.csv', (rows, column) => {
        const added = rows[0].map(() => '');
        added[column('Id')] = madeUpId;
        added[column('Name')] = name;
        return [added];
      });
    addAccount(files, 'First');
    const first = await openPackage(world, files);
    const downloaded = await exportFrom(first.controller);
    await approveAndLoad(first.controller);
    // Downloading the package again must not make the Id look like a real one
    await approveAndLoad((await openPackage(world, downloaded)).controller);
    const later = new Map(original);
    addAccount(later, 'Second');
    const { controller, ledger } = await openPackage(world, later);
    expect((await ledger.getRun()).packageHistory?.Account).toMatchObject({ matched: 0, unrecognized: 1 });
    await approveAndLoad(controller);
    expect(names(world.target)).toEqual(['First', 'First', 'Second']);
    expect(world.idMap.map.size).toBe(0);
  });
});

describe('checking where a package without a source came from', () => {
  it('stops when the target cannot be asked, and ignores objects it does not have', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    editManifest(files, { source: null });
    const { manifest, reader } = await preparePackage(world, files, world.source);
    vi.spyOn(world.source, 'describeGlobal').mockRejectedValueOnce(new Error('503'));
    await expect(assertPackageTarget(world.source, reader, manifest)).rejects.toThrow(/Try again\. 503/);
    vi.spyOn(world.source, 'queryPages').mockRejectedValueOnce(new Error('timeout'));
    await expect(assertPackageTarget(world.source, reader, manifest)).rejects.toThrow(/Try again\. timeout/);

    const empty = new FakeOrg(fakeOrgInfo('00Dnew000000001'), []);
    await expect(assertPackageTarget(empty, reader, manifest)).resolves.toBeUndefined();
  });
});

describe('history when something goes wrong or changes in between', () => {
  const upsertByName = accountsOnly({ writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] });

  it('is taken back by the next undo when the first one could not', async () => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly());
    const { controller } = await openPackage(world, files);
    await approveAndLoad(controller);
    vi.spyOn(world.idMap, 'remove').mockRejectedValueOnce(new Error('no space'));
    await expect(controller.undo()).rejects.toThrow('no space');
    await controller.undo();
    expect((await controller.summary()).run.phase).toBe('undone');
    expect(world.target.rows('Account')).toHaveLength(0);
    expect(world.idMap.map.size).toBe(0);
  });

  it('says linked again after the next undo when the first one could not', async () => {
    const world = buildWorld();
    world.target.seed(
      'Account',
      NAMES.map((Name) => ({ Name, Industry: 'Old' })),
    );
    const { controller } = await openPackage(world, await exportFiles(world, upsertByName));
    await approveAndLoad(controller);
    expect(world.idMap.written.size).toBe(3);
    vi.spyOn(world.idMap, 'remove').mockRejectedValueOnce(new Error('no space'));
    await expect(controller.undo()).rejects.toThrow('no space');
    await controller.undo();
    expect((await controller.summary()).run.phase).toBe('undone');
    expect(world.idMap.map.size).toBe(3);
    expect(world.idMap.written.size).toBe(0);
  });

  it('knows the records of a lost insert that was confirmed as written, until undo deletes them', async () => {
    const world = buildWorld();
    const { ledger, reopen } = await openPackage(world, await exportFiles(world, accountsOnly()));
    const controller = await reopen({ timing: { lostRequestMs: 0, lostRequestPollMs: 1 } });
    vi.spyOn(world.target, 'afterWrite').mockImplementationOnce(() => {
      throw new FakeNetworkError('connection reset');
    });
    await approveAndLoad(controller);
    const rows = () => Array.from(ledger.records.values());
    expect(await controller.acceptSuggestedTargets(rows().map(({ sourceId }) => sourceId))).toBe(3);
    // Fills in the lookups the inserts had left out
    await approveAndLoad(controller);
    expect(rows().every(({ state }) => state === 'created')).toBe(true);
    expect(world.idMap.written.size).toBe(3);
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
    expect(world.idMap.map.size).toBe(0);
  });

  it.each(['skip', 'target'] as const)('keeps a decision made by hand when history is added to the settings (%s)', async (kind) => {
    const world = buildWorld();
    const files = await exportFiles(world, upsertByName);
    const [twin] = world.target.seed('Account', [{ Name: 'Acme 1' }, { Name: 'Acme 1' }]);
    const first = await openPackage(world, files);
    const second = await openPackage(world, files);
    await second.controller.preview();
    const { sourceId } = Array.from(second.ledger.records.values()).find(({ name }) => name === 'Acme 1')!;
    const decision = kind === 'skip' ? { kind } : { kind, targetId: twin };
    await second.controller.decide([sourceId], decision);
    await approveAndLoad(first.controller);
    await second.controller.preview();
    expect(second.controller.recipe.objects.Account.matchKeys).toHaveLength(2);
    expect(second.ledger.records.get(sourceId)?.decision).toEqual(decision);
  });

  it('gets the new record when the entry of the one before it could not be replaced', async () => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly());
    await approveAndLoad((await openPackage(world, files)).controller);
    const again = await openPackage(world, files);
    await changeSettings(again.ledger, { writeMode: 'create', matchKeys: [] });
    const controller = await again.reopen();
    const spy = vi.spyOn(world.idMap, 'put').mockRejectedValue(new Error('no space'));
    await approveAndLoad(controller);
    spy.mockRestore();
    await controller.load();
    const targetIds = Array.from(again.ledger.records.values()).map(({ targetId }) => targetId);
    expect(Array.from(world.idMap.map.values()).sort()).toEqual(targetIds.sort());
  });

  it('is applied to an object whose settings were changed before there was any', async () => {
    const world = buildWorld();
    const files = await exportFiles(world, accountsOnly());
    const second = await openPackage(world, files);
    await changeSettings(second.ledger, { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] });
    await (await second.reopen()).preview();
    await approveAndLoad((await openPackage(world, files)).controller);
    world.target.rows('Account').forEach((record) => (record.Name = `${record.Name} renamed`));
    const controller = await second.reopen();
    expect(countInserts(await controller.preview())).toEqual({});
    expect(controller.recipe.objects.Account.matchKeys).toContainEqual({ kind: 'previousRun', writtenOnly: true });
  });
});
