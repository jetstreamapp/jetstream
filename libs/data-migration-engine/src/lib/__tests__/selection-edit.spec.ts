import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import { normalizeRecipe } from '../recipe';
import type { LedgerRun, MigrationRecipe, ObjectSettings, ScopeNode, ScopeVia, SfRecord } from '../types';
import { FakeOrg, fakeDescribe, fakeOrgInfo } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildDescribes, buildRecipe, buildWorld, byName, createController, ledgerRows } from './world';

const UPSERT: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] };

function childNode(sobject: string, via: Omit<Extract<ScopeVia, { kind: 'child' }>, 'kind'>, children: ScopeNode[] = []): ScopeNode {
  return { id: `${sobject}.${via.field}`, sobject, via: { kind: 'child', ...via }, children };
}
function parentNode(sobject: string, field: string, children: ScopeNode[] = []): ScopeNode {
  return { id: `${sobject}<${field}`, sobject, via: { kind: 'parent', field }, children };
}
function accounts(via: Omit<Extract<ScopeVia, { kind: 'root' }>, 'kind'>, children: ScopeNode[] = []): ScopeNode {
  return { id: 'accounts', sobject: 'Account', via: { kind: 'root', ...via }, children };
}
const ACME = { where: "Name LIKE 'Acme%'" };
const CONTACTS = childNode('Contact', { field: 'AccountId' });
const CASES = childNode('Case', { field: 'AccountId' });

/** Contacts have a name that is put together from its parts, and some look up to a contact outside the selection */
function buildSelectionWorld(accountCount = 4): World {
  const world = buildWorld(accountCount);
  const contact = fakeDescribe('Contact', '003', [
    { name: 'Name', nameField: true, createable: false, updateable: false },
    { name: 'FirstName' },
    { name: 'LastName', nillable: false },
    { name: 'Email', type: 'email' },
    { name: 'AccountId', type: 'reference', referenceTo: ['Account'] },
    { name: 'ReportsToId', type: 'reference', referenceTo: ['Contact'] },
  ]);
  [world.source, world.target].forEach((org) => org.describes.set('Contact', contact));
  world.source
    .rows('Contact')
    .forEach((record, i) => Object.assign(record, { FirstName: `First${i}`, Name: `First${i} ${record.LastName}` }));
  const [other] = world.source.rows('Account').filter(({ Name }) => Name === 'Other company');
  const [outsider] = world.source.seed('Contact', [
    { FirstName: 'Out', LastName: 'Sider', Name: 'Out Sider', Email: 'out@example.com', AccountId: other.Id },
  ]);
  world.source.table('Contact').get(world.ids.contacts[0])!.ReportsToId = outsider;
  return world;
}

const withStore = (world: World, id = 'run-2'): World => ({ ...world, ledger: new MemoryLedger(id), staging: new MemoryStagingStore() });

async function read(world: World, recipe: MigrationRecipe) {
  const controller = await createController(world, recipe);
  await controller.extract();
  return controller;
}

/** What "Read records" does after a selection was edited */
async function edit(world: World, recipe: MigrationRecipe, options: { readsAgain?: boolean; target?: FakeOrg; source?: FakeOrg } = {}) {
  const { readsAgain, ...orgs } = options;
  const next = { ...withStore(world), ...orgs };
  next.ledger.run.replaces = { runId: 'run', readsAgain };
  const controller = await createController(next, recipe);
  next.source.queries = [];
  await controller.extract({ previous: { ledger: world.ledger, staging: world.staging } });
  return { next, controller, queries: next.source.queries, report: next.ledger.run.carriedOver! };
}

/** Everything a stage after reading works with, whatever chunk it is in */
async function getResult({ ledger, staging }: World) {
  const rows = Array.from(ledger.records.values()).sort((rowA, rowB) => rowA.sourceId.localeCompare(rowB.sourceId));
  const records: unknown[] = [];
  for (const { chunk, row, attempts: _attempts, ...rest } of rows) {
    records.push({ ...rest, values: (await staging.readChunk('source', rest.sobject, chunk))[row] });
  }
  const { stats, extract, phase, status } = ledger.run;
  return {
    records,
    references: Array.from(ledger.references.values()).sort((refA, refB) => refA.sourceId.localeCompare(refB.sourceId)),
    stats: Object.fromEntries(Object.entries(stats).filter(([, { staged }]) => staged)),
    readFields: Object.fromEntries(Object.entries(extract.readFields ?? {}).map(([sobject, fields]) => [sobject, [...fields].sort()])),
    masked: extract.masked,
    done: extract.done,
    phase,
    status,
  };
}

/** The objects whose records were read. What identifies a record that is only referenced (its name) does not count. */
function getObjectsRead(queries: string[]) {
  const objects = queries.flatMap((query) => {
    const [, fields, sobject] = /^SELECT (.+?) FROM (\w+)/.exec(query) ?? [];
    return fields === 'Id, Name' || sobject === 'User' ? [] : [sobject];
  });
  return Array.from(new Set(objects)).sort();
}

const BASE = buildRecipe({ roots: [accounts(ACME, [CONTACTS, CASES])] });
const withRoots = (...roots: ScopeNode[]) => ({ ...BASE, roots });
const withObjects = (objects: MigrationRecipe['objects'], base = BASE) => ({ ...base, objects });

describe('editing the selection', () => {
  const EDITS: [string, MigrationRecipe, MigrationRecipe, string[]][] = [
    ['nothing', BASE, BASE, []],
    ['the name', BASE, { ...BASE, name: 'Renamed' }, []],
    ['node ids only', BASE, withRoots({ ...accounts(ACME, [CASES, CONTACTS]), id: 'new-id' }), []],
    ['a removed child', BASE, withRoots(accounts(ACME, [CONTACTS])), []],
    ['an added child', BASE, withRoots(accounts(ACME, [CONTACTS, CASES, childNode('Detail__c', { field: 'Account__c' })])), ['Detail__c']],
    ['an added starting object', BASE, withRoots(...BASE.roots, { ...accounts({}), id: 'users', sobject: 'Detail__c' }), ['Detail__c']],
    [
      'the filter of a child',
      BASE,
      withRoots(accounts(ACME, [CONTACTS, childNode('Case', { field: 'AccountId', where: "Subject = 'Case 1'" })])),
      ['Case'],
    ],
    ['the filter at the start', BASE, withRoots(accounts({ where: "Name = 'Acme 1'" }, [CONTACTS, CASES])), ['Account', 'Case', 'Contact']],
    ['a limit at the start', BASE, withRoots(accounts({ ...ACME, limit: 2 }, [CONTACTS, CASES])), ['Account', 'Case', 'Contact']],
    [
      'a limit per parent',
      BASE,
      withRoots(accounts(ACME, [childNode('Contact', { field: 'AccountId', limitPerParent: 1 }), CASES])),
      ['Contact'],
    ],
    ['an order that decides nothing', BASE, withRoots(accounts({ ...ACME, orderBy: 'Name DESC' }, [CONTACTS, CASES])), []],
    [
      'the order of a limit',
      withRoots(accounts({ ...ACME, limit: 2 })),
      withRoots(accounts({ ...ACME, limit: 2, orderBy: 'Name DESC' })),
      ['Account'],
    ],
    ['an excluded field', BASE, withObjects({ Contact: { fields: { mode: 'allExcept', names: ['Email', 'FirstName'] } } }), []],
    ['an excluded lookup', BASE, withObjects({ Contact: { fields: { mode: 'allExcept', names: ['ReportsToId'] } } }), []],
    ['an included field', withObjects({ Contact: { fields: { mode: 'allExcept', names: ['Email'] } } }), BASE, ['Contact']],
    [
      'an added mask',
      BASE,
      withObjects({
        Contact: {
          masks: [
            { field: 'Email', kind: 'fakeEmail' },
            { field: 'LastName', kind: 'fakeName' },
          ],
        },
      }),
      [],
    ],
    ['a removed mask', withObjects({ Contact: { masks: [{ field: 'Email', kind: 'fakeEmail' }] } }), BASE, ['Contact']],
    [
      'another mask',
      withObjects({ Contact: { masks: [{ field: 'Email', kind: 'fakeEmail' }] } }),
      withObjects({ Contact: { masks: [{ field: 'Email', kind: 'blank' }] } }),
      ['Contact'],
    ],
    [
      'a mask next to one that stays',
      withObjects({ Contact: { masks: [{ field: 'LastName', kind: 'scramble' }] } }),
      withObjects({
        Contact: {
          masks: [
            { field: 'LastName', kind: 'scramble' },
            { field: 'FirstName', kind: 'scramble' },
          ],
        },
      }),
      [],
    ],
    [
      'referenced records that are brought along',
      withRoots(accounts(ACME, [CONTACTS])),
      { ...withRoots(accounts(ACME, [CONTACTS])), references: { Contact: { mode: 'bringAlong' } } },
      ['Contact'],
    ],
    [
      'referenced records that no longer are',
      { ...withRoots(accounts(ACME, [CONTACTS])), references: { Contact: { mode: 'bringAlong' }, Account: { mode: 'bringAlong' } } },
      { ...withRoots(accounts(ACME, [CONTACTS])), references: {} },
      [],
    ],
    [
      'parents of a child that is read again',
      withRoots({ ...accounts({ where: "Subject LIKE 'Case%'" }, [parentNode('Account', 'AccountId')]), id: 'cases', sobject: 'Case' }),
      withRoots({ ...accounts({ where: "Subject = 'Case 1'" }, [parentNode('Account', 'AccountId')]), id: 'cases', sobject: 'Case' }),
      ['Case'],
    ],
  ];

  it.each(EDITS)('gives the same as a fresh read for %s, and reads only what changed', async (_name, before, after, expectedObjects) => {
    const world = buildSelectionWorld();
    await read(world, before);
    const { next, queries } = await edit(world, after);
    const fresh = withStore(buildSelectionWorld());
    await read(fresh, after);
    expect(await getResult(next)).toEqual(await getResult(fresh));
    expect(getObjectsRead(queries)).toEqual(expectedObjects);
  });

  it('reads only the record Ids that were added', async () => {
    const world = buildSelectionWorld();
    const [first, second, third] = world.ids.accounts;
    await read(world, withRoots(accounts({ ids: [first, second] })));
    const after = withRoots(accounts({ ids: [third, second] }));
    const { next, queries } = await edit(world, after);
    const accountQueries = queries.filter((query) => query.includes('FROM Account'));
    expect(accountQueries.filter((query) => query.includes('Industry'))).toEqual([expect.stringContaining(`IN ('${third}')`)]);
    expect(
      ledgerRows(next)
        .map(({ sourceId }) => sourceId)
        .sort(),
    ).toEqual([second, third].sort());
    const fresh = withStore(buildSelectionWorld());
    await read(fresh, after);
    expect(await getResult(next)).toEqual(await getResult(fresh));
  });

  it('gives the same as a fresh read for any combination of edits', async () => {
    let seed = 7;
    const pick = <T>(options: T[]): T => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return options[(seed >>> 16) % options.length];
    };
    const build = (ids: string[]): MigrationRecipe => {
      const contacts = () =>
        childNode(
          'Contact',
          { field: 'AccountId', where: pick([undefined, "LastName LIKE 'Lead%'"]), limitPerParent: pick([undefined, undefined, 1]) },
          [...pick([[], [childNode('Case', { field: 'ContactId' })]]), ...pick([[], [parentNode('Contact', 'ReportsToId')]])],
        );
      const root = accounts(
        pick([ACME, ACME, { ...ACME, limit: 2 }, { ids: ids.slice(0, 2) }, { ids: ids.slice(1, 3) }]),
        pick([[], [contacts()], [contacts(), CASES], [parentNode('Account', 'ParentId', [CONTACTS])]]),
      );
      const cases = {
        ...accounts({ where: pick(["Subject = 'Case 1'", '']) }, pick([[], [parentNode('Account', 'AccountId')]])),
        id: 'cases',
        sobject: 'Case',
      };
      const masks = [
        ...pick([[], [{ field: 'Email', kind: 'fakeEmail' as const }]]),
        ...pick([[], [{ field: 'LastName', kind: pick(['scramble' as const, 'fakeName' as const]) }]]),
        ...pick([[], [{ field: 'Name', kind: 'scramble' as const }]]),
      ];
      return {
        ...withRoots(root, ...pick([[], [cases]])),
        objects: { Contact: { masks, fields: { mode: 'allExcept', names: pick([[], ['Email'], ['FirstName'], ['ReportsToId']]) } } },
        references: pick<MigrationRecipe['references']>([{}, { Contact: { mode: 'bringAlong' } }, { Account: { mode: 'bringAlong' } }]),
      };
    };
    let reusedRuns = 0;
    for (let i = 0; i < 300; i++) {
      const world = buildSelectionWorld();
      const [before, after] = [build(world.ids.accounts), build(world.ids.accounts)];
      await read(world, before);
      const { next } = await edit(world, after);
      reusedRuns += next.ledger.run.extract.reused ? 1 : 0;
      const fresh = withStore(buildSelectionWorld());
      await read(fresh, after);
      expect(await getResult(next), JSON.stringify({ before, after })).toEqual(await getResult(fresh));
    }
    expect(reusedRuns).toBeGreaterThan(100);
  });

  it('does not keep unmasked values of a field that is masked now', async () => {
    const world = buildSelectionWorld();
    await read(world, BASE);
    const { next } = await edit(world, withObjects({ Contact: { masks: [{ field: 'LastName', kind: 'fakeName' }] } }));
    const stored = JSON.stringify([Array.from(next.staging.chunks), next.ledger.run, ledgerRows(next), Array.from(next.ledger.references)]);
    expect(stored).not.toMatch(/Lead \d|Report \d|Sider/);
  });

  it('continues from what was read when the limit stopped the first read', async () => {
    const world = buildSelectionWorld();
    const limited = { ...BASE, options: { ...BASE.options, maxRecords: 5 } as MigrationRecipe['options'] };
    await expect(read(world, limited)).rejects.toThrow('limited to 5');
    const { next, queries } = await edit(world, { ...limited, roots: [accounts(ACME)] });
    expect(getObjectsRead(queries)).toEqual([]);
    expect(ledgerRows(next)).toHaveLength(4);
  });

  it('counts reused records towards the limit', async () => {
    const world = buildSelectionWorld();
    await read(world, BASE);
    await expect(edit(world, { ...BASE, options: { maxRecords: 5 } as MigrationRecipe['options'] })).rejects.toThrow('limited to 5');
  });

  it('reads the children again when the same parents are no longer found', async () => {
    const world = buildSelectionWorld();
    const [first, second] = world.ids.accounts;
    const missing = world.source.table('Account').get(second)!;
    world.source.table('Account').delete(second);
    const recipe = withRoots(accounts({ ids: [first, second] }, [CONTACTS]));
    await read(world, recipe);
    expect(ledgerRows(world, 'Contact')).toHaveLength(2);
    world.source.table('Account').set(second, missing);
    const { next } = await edit(world, recipe);
    expect(ledgerRows(next, 'Contact')).toHaveLength(4);
  });

  it('keeps the values and the time of the first read, unless everything is read again', async () => {
    const world = buildSelectionWorld();
    await read(world, BASE);
    world.ledger.run.extract.readAt = 1000;
    world.source.table('Account').get(world.ids.accounts[0])!.Name = 'Acme changed';
    const reused = await edit(world, BASE);
    expect(ledgerRows(reused.next, 'Account').map(({ name }) => name)).toContain('Acme 0');
    expect(reused.next.ledger.run.extract).toMatchObject({ readAt: 1000, reused: { Account: 4, Contact: 8, Case: 4 } });
    const again = await edit(world, BASE, { readsAgain: true });
    expect(ledgerRows(again.next, 'Account').map(({ name }) => name)).toContain('Acme changed');
    expect(again.next.ledger.run.extract.reused).toBeUndefined();
    expect(again.next.ledger.run.extract.readAt).toBeGreaterThan(1000);
  });

  it.each<[string, (run: LedgerRun, world: World) => void]>([
    ['another user', (_run, world) => Object.assign(world.source.orgInfo, { userId: '005src000000009AAA' })],
    ['a version that did not say who read it', (run) => delete run.extract.readBy],
    ['a version that did not say what is masked', (run) => delete run.extract.masked],
    ['values that are being rewritten', (run) => (run.extract.rewrites = BASE_REWRITES)],
  ])('reads everything again after a read by %s', async (_name, change) => {
    const world = buildSelectionWorld();
    await read(world, BASE);
    change(world.ledger.run, world);
    const { next, queries } = await edit(world, BASE);
    expect(getObjectsRead(queries)).toEqual(expect.arrayContaining(['Account', 'Case', 'Contact']));
    expect(next.ledger.run.extract.reused).toBeUndefined();
  });
});

const BASE_REWRITES = ['Account', 'Contact', 'Case'].map((sobject) => ({
  sobject,
  removedFields: [],
  masks: [],
  composedFields: {},
  firstNewChunk: 1,
}));

describe('choices made before the selection was edited', () => {
  const RECIPE = withObjects({ Account: UPSERT });

  /** Acme 0 to 2 match two target records each and are decided, and the outsider is matched by hand */
  async function buildDecidedWorld(recipe = RECIPE) {
    const world = buildSelectionWorld();
    const twins = [0, 1, 2].flatMap((i) => world.target.seed('Account', [{ Name: `Acme ${i}` }, { Name: `Acme ${i}` }]));
    const [chosenContact] = world.target.seed('Contact', [{ LastName: 'Somebody', Name: 'Somebody' }]);
    const controller = await read(world, recipe);
    await controller.preview();
    const [first, second, third] = world.ids.accounts;
    await controller.decide([first], { kind: 'target', targetId: twins[1] });
    await controller.decide([second], { kind: 'create' });
    await controller.decide([third], { kind: 'skip' });
    const outsider = byName(world.source, 'Contact', 'LastName', 'Sider').Id;
    await controller.overrideReference(outsider, { id: chosenContact, label: 'Somebody' });
    return { world, twins, chosenContact, outsider };
  }

  it('are kept while they apply, and followed when the records are written', async () => {
    const { world, twins, chosenContact, outsider } = await buildDecidedWorld();
    const { next, controller, report } = await edit(world, { ...RECIPE, roots: [accounts(ACME, [CONTACTS])] });
    expect(report).toEqual({ kept: 4, lostCount: 0, lost: [] });
    const [first, second, third] = await next.ledger.getRecords(world.ids.accounts);
    expect(first).toMatchObject({ state: 'pending', decision: { kind: 'target', targetId: twins[1] } });
    expect(second).toMatchObject({ state: 'pending', decision: { kind: 'create' } });
    expect(third).toMatchObject({ state: 'skipped', decision: { kind: 'skip' } });
    expect(next.ledger.references.get(outsider)).toMatchObject({ method: 'override', targetId: chosenContact, targetLabel: 'Somebody' });
    await approveAndLoad(controller);
    const rows = await next.ledger.getRecords(world.ids.accounts);
    expect(rows.map((row) => row?.state)).toEqual(['updated', 'created', 'skipped', 'created']);
    expect(rows[0]?.targetId).toBe(twins[1]);
  });

  it('are kept when the records are read again', async () => {
    const { world } = await buildDecidedWorld();
    expect((await edit(world, RECIPE, { readsAgain: true })).report).toEqual({ kept: 4, lostCount: 0, lost: [] });
  });

  it('are listed when their record is not part of the selection any more', async () => {
    const { world, twins, chosenContact, outsider } = await buildDecidedWorld();
    const [first, , third] = world.ids.accounts;
    const { next, report } = await edit(world, { ...RECIPE, roots: [accounts({ where: "Name = 'Acme 1'" })] });
    expect(report.kept).toBe(1);
    expect(report.lostCount).toBe(3);
    expect(report.lost).toEqual([
      {
        kind: 'lookup',
        sobject: 'Contact',
        sourceId: outsider,
        name: 'Out Sider',
        targetId: chosenContact,
        targetLabel: 'Somebody',
        reason: 'notSelected',
      },
      {
        kind: 'decision',
        sobject: 'Account',
        sourceId: world.ids.accounts[0],
        name: 'Acme 0',
        decision: 'target',
        targetId: twins[1],
        reason: 'notSelected',
      },
      {
        kind: 'decision',
        sobject: 'Account',
        sourceId: world.ids.accounts[2],
        name: 'Acme 2',
        decision: 'skip',
        targetId: undefined,
        reason: 'notSelected',
      },
    ]);
    expect(ledgerRows(next)).toHaveLength(1);
  });

  it('are listed when the settings they were made for changed', async () => {
    const { world } = await buildDecidedWorld();
    const { next, report } = await edit(world, withObjects({ Account: { ...UPSERT, onAmbiguous: 'oldest' } }));
    expect(report.kept).toBe(1);
    expect(report.lost.map(({ name, reason }) => [name, reason])).toEqual(
      ['Acme 0', 'Acme 1', 'Acme 2'].map((name) => [name, 'matchSettingsChanged']),
    );
    expect(ledgerRows(next).every(({ decision, state }) => !decision && state === 'pending')).toBe(true);
  });

  it('are listed when the referenced record is migrated itself now', async () => {
    const { world } = await buildDecidedWorld();
    const { report } = await edit(world, { ...RECIPE, references: { Contact: { mode: 'bringAlong' } } });
    expect(report.lost).toEqual([expect.objectContaining({ kind: 'lookup', name: 'Out Sider', reason: 'nowMigrated' })]);
  });

  it('are listed when the target record is gone', async () => {
    const { world, twins, chosenContact, outsider } = await buildDecidedWorld();
    world.target.table('Account').delete(twins[1]);
    world.target.table('Contact').delete(chosenContact);
    const { next, report } = await edit(world, RECIPE);
    expect(report.kept).toBe(2);
    expect(report.lost.map(({ name, reason }) => [name, reason])).toEqual([
      ['Out Sider', 'targetGone'],
      ['Acme 0', 'targetGone'],
    ]);
    expect(next.ledger.references.get(outsider)?.method).not.toBe('override');
  });

  it('are listed when the target org changed, which keeps the records', async () => {
    const { world, twins } = await buildDecidedWorld({
      ...RECIPE,
      objects: { ...RECIPE.objects, Case: { constants: { ParentId: '500tgt000000001AAA' } } },
      references: { Account: { onUnresolved: 'fixed', fixedTargetId: '001tgt000000001AAA' } },
    });
    const target = new FakeOrg(fakeOrgInfo('00Dnew000000001', { sandboxName: 'new' }), buildDescribes());
    target.describes.set('Contact', world.target.describes.get('Contact')!);
    const { next, queries, report } = await edit(world, RECIPE, { target });
    // The fixed value took the place of a field, which was not read for that reason
    expect(getObjectsRead(queries)).toEqual(['Case']);
    expect(report.kept).toBe(0);
    expect(report.lost.every(({ reason }) => reason === 'targetOrgChanged')).toBe(true);
    expect(report.lost.map(({ kind, name, targetId }) => [kind, name, targetId])).toEqual([
      ['fixed', '', '001tgt000000001AAA'],
      ['fixed', 'ParentId', '500tgt000000001AAA'],
      ['lookup', 'Out Sider', expect.any(String)],
      ['decision', 'Acme 0', twins[1]],
      ['decision', 'Acme 1', undefined],
      ['decision', 'Acme 2', undefined],
    ]);
    expect(ledgerRows(next).some(({ decision }) => decision)).toBe(false);
    expect(Array.from(next.ledger.references.values()).some(({ method }) => method === 'override')).toBe(false);
  });

  it('are listed when the source org changed, which reuses nothing', async () => {
    const { world } = await buildDecidedWorld();
    const source = new FakeOrg(fakeOrgInfo('00Dnew000000001'), Array.from(world.source.describes.values()));
    // Even when the other org has records with the same Ids
    source.data = world.source.data;
    const { next, report } = await edit(world, RECIPE, { source });
    expect(next.ledger.run.extract.reused).toBeUndefined();
    expect(report).toMatchObject({ kept: 0, lostCount: 4 });
    expect(report.lost.every(({ reason }) => reason === 'sourceOrgChanged')).toBe(true);
  });

  it.each<[string, ObjectSettings['masks'], ObjectSettings['fields'] | undefined, boolean]>([
    ['the name', [{ field: 'LastName', kind: 'fakeName' }], undefined, true],
    ['a part of the name that is excluded', [], { mode: 'allExcept', names: ['LastName'] }, true],
    ['another field', [{ field: 'Email', kind: 'fakeEmail' }], undefined, false],
  ])('hide both names when what is masked is %s, from the start or later', async (_name, masks, fields, isHidden) => {
    const { world, outsider, chosenContact } = await buildDecidedWorld();
    // The record that was chosen is often the same person
    await world.ledger.putReferences([{ ...world.ledger.references.get(outsider)!, targetLabel: 'Out Sider' }]);
    const unmasked = { ...RECIPE, roots: [accounts({ where: "Name = 'Acme 1'" })] };
    const masked = { ...unmasked, objects: { ...RECIPE.objects, Contact: { masks, ...(fields ? { fields } : {}) } } };
    const expected = isHidden
      ? { kind: 'lookup', sourceId: outsider, name: outsider, targetId: chosenContact, targetLabel: undefined }
      : { kind: 'lookup', sourceId: outsider, name: 'Out Sider', targetId: chosenContact, targetLabel: 'Out Sider' };

    const fromTheStart = await edit(world, masked);
    expect(fromTheStart.report.lost[0]).toMatchObject(expected);
    expect(await fromTheStart.controller.hasStoredFieldChanges()).toBe(false);

    const { next, controller, report } = await edit(world, unmasked);
    expect(report.lost[0]).toMatchObject({ name: 'Out Sider', targetLabel: 'Out Sider' });
    expect(await controller.hasStoredFieldChanges()).toBe(false);
    await next.ledger.patchRun({ recipe: normalizeRecipe(masked) });
    const reopened = await createController(next, masked);
    expect(await reopened.hasStoredFieldChanges()).toBe(isHidden);
    await reopened.preview();
    expect(await reopened.hasStoredFieldChanges()).toBe(false);
    expect(next.ledger.run.carriedOver?.lost[0]).toMatchObject(expected);
    expect(next.ledger.run.carriedOver).toMatchObject({ kept: report.kept, lostCount: report.lostCount });
    // The names of the other objects are not masked
    expect(next.ledger.run.carriedOver?.lost.slice(1)).toEqual(report.lost.slice(1));
  });

  it('are reported as unknown when the previous migration is not there any more', async () => {
    const { world } = await buildDecidedWorld();
    const next = withStore(world);
    next.ledger.run.replaces = { runId: 'run' };
    await (await createController(next, RECIPE)).extract();
    expect(next.ledger.run.carriedOver).toEqual({ isPreviousMissing: true, kept: 0, lostCount: 0, lost: [] });
    expect(ledgerRows(next, 'Account')).toHaveLength(4);
  });

  it('leaves the previous migration as it was, and ends up the same wherever it is interrupted', async () => {
    const { world } = await buildDecidedWorld();
    const after: MigrationRecipe = {
      ...withObjects({ Account: UPSERT, Contact: { masks: [{ field: 'Email', kind: 'fakeEmail' }] } }),
      roots: [accounts(ACME, [CONTACTS, childNode('Detail__c', { field: 'Account__c' })])],
      references: { Contact: { mode: 'bringAlong' } },
    };
    const getPrevious = () =>
      JSON.stringify([
        Array.from(world.staging.chunks),
        Array.from(world.ledger.records),
        Array.from(world.ledger.references),
        world.ledger.run,
      ]);
    const previousState = getPrevious();
    const previous = { ledger: world.ledger, staging: world.staging };

    async function run(stopAt: number | null) {
      const next = withStore(world);
      next.ledger.run.replaces = { runId: 'run' };
      const controller = await createController(next, after);
      let calls = 0;
      // Rows, references and counts are saved as one, so an interruption cannot come in between
      let isCommitting = false;
      const step = () => {
        if (!isCommitting && ++calls === stopAt) {
          throw new Error('tab closed');
        }
      };
      const restore: (() => void)[] = [];
      const interrupt = (store: object, method: string) => {
        const spied = store as Record<string, (...args: unknown[]) => Promise<unknown>>;
        const original = spied[method];
        spied[method] = async (...args) => {
          step();
          const isCommit = method === 'commitStaged';
          isCommitting ||= isCommit;
          // Copied, as a database does: counts that go up in memory must not show in what is stored
          const result = await original.apply(store, structuredClone(args));
          isCommitting &&= !isCommit;
          step();
          return result;
        };
        restore.push(() => (spied[method] = original));
      };
      interrupt(next.staging, 'writeChunk');
      ['patchRun', 'commitStaged', 'updateRecords', 'putReferences', 'deleteReferences'].forEach((method) =>
        interrupt(next.ledger, method),
      );
      const reading = controller.extract({ previous });
      await (stopAt ? expect(reading).rejects.toThrow('tab closed') : reading);
      restore.forEach((undoSpy) => undoSpy());
      return { next, calls };
    }

    const complete = await run(null);
    const expected = { ...(await getResult(complete.next)), carriedOver: complete.next.ledger.run.carriedOver };
    expect(expected.carriedOver).toMatchObject({ kept: 3, lostCount: 1 });
    expect(complete.calls).toBeGreaterThan(30);
    for (let stopAt = 1; stopAt <= complete.calls; stopAt++) {
      const { next } = await run(stopAt);
      await (await createController(next, after)).extract({ previous });
      expect({ ...(await getResult(next)), carriedOver: next.ledger.run.carriedOver }, `stopped at ${stopAt}`).toEqual(expected);
      const { extract, stats } = next.ledger.run;
      expect(Object.values(stats).reduce((sum, { staged }) => sum + staged, 0)).toBe(ledgerRows(next).length);
      expect(extract.reused).toEqual(complete.next.ledger.run.extract.reused);
    }
    expect(getPrevious()).toBe(previousState);
  });

  it('can be edited again, from what the edited one holds', async () => {
    const { world } = await buildDecidedWorld();
    const { next } = await edit(world, { ...RECIPE, name: 'Second' });
    const { next: last, queries, report } = await edit(next, { ...RECIPE, name: 'Third' });
    expect(queries).toEqual([]);
    expect(report).toEqual({ kept: 4, lostCount: 0, lost: [] });
    expect((await getResult(last)).records as SfRecord[]).toHaveLength(16);
  });
});

describe('reading after something was written', () => {
  it.each<[string, (world: World) => void]>([
    ['a finished migration', () => undefined],
    ['one whose phase does not say so', (world) => (world.ledger.run.phase = 'resolved')],
    [
      'one with a request nobody knows the outcome of',
      (world) => {
        world.ledger.run.phase = 'resolved';
        world.ledger.records.forEach((row) => (row.state = 'pending'));
        world.ledger.batches.forEach((batch) => (batch.state = 'sent'));
      },
    ],
  ])('is refused for %s, and changes nothing', async (_name, change) => {
    const world = buildSelectionWorld();
    const controller = await read(world, BASE);
    await approveAndLoad(controller);
    change(world);
    const getState = () => JSON.stringify([world.ledger.run, Array.from(world.ledger.records), Array.from(world.staging.chunks)]);
    const before = getState();
    await expect(controller.extract()).rejects.toThrow('already written');
    await expect(controller.extractMore()).rejects.toThrow('already written');
    await expect(controller.importPackage(null as never, null as never)).rejects.toThrow('already written');
    expect(getState()).toBe(before);
  });
});

describe('a source that changes between two reads', () => {
  /** Acme 0 no longer matches the filter, and another account with a contact does */
  function changeAccounts(world: World) {
    world.source.table('Account').get(world.ids.accounts[0])!.Name = 'Renamed';
    const [account] = world.source.seed('Account', [{ Name: 'Acme new' }]);
    world.source.seed('Contact', [{ LastName: 'Newcomer', Name: 'Newcomer', AccountId: account }]);
  }

  async function expectOwnChildren(world: World) {
    const accountIds = new Set(ledgerRows(world, 'Account').map(({ sourceId }) => sourceId));
    const { records } = await getResult(world);
    const contacts = (records as { sobject: string; values: SfRecord }[]).filter(({ sobject }) => sobject === 'Contact');
    expect(accountIds).toEqual(new Set(world.ids.accounts));
    expect(contacts).toHaveLength(8);
    expect(contacts.every(({ values }) => accountIds.has(values.AccountId as string))).toBe(true);
  }

  it('gives reused records the children that belong to them', async () => {
    const world = buildSelectionWorld();
    await read(world, withRoots(accounts(ACME)));
    changeAccounts(world);
    const { next } = await edit(world, withRoots(accounts(ACME, [CONTACTS])));
    await expectOwnChildren(next);
  });

  it('has no children for parents that were not there', async () => {
    const world = buildSelectionWorld();
    const none = { where: "Name = 'Acme new'" };
    await read(world, withRoots(accounts(none)));
    changeAccounts(world);
    const { next } = await edit(world, withRoots(accounts(none, [CONTACTS])));
    expect(ledgerRows(next)).toEqual([]);
  });

  it('gives records that were read before an interruption the children that belong to them', async () => {
    const world = buildSelectionWorld();
    const { source } = world;
    const queryPages = source.queryPages;
    source.queryPages = async (soql, ...rest) => {
      if (soql.includes('FROM Contact')) {
        throw Object.assign(new Error('offline'), { code: 'OFFLINE' });
      }
      return queryPages.call(source, soql, ...rest);
    };
    const recipe = withRoots(accounts(ACME, [CONTACTS]));
    await expect(read(world, recipe)).rejects.toThrow('offline');
    source.queryPages = queryPages;
    changeAccounts(world);
    await read(world, recipe);
    await expectOwnChildren(world);
  });

  it('counts the lookups to records that the reused ones do not include', async () => {
    const world = buildSelectionWorld();
    await read(world, withRoots(accounts(ACME, [CONTACTS])));
    const [accountId] = world.ids.accounts;
    const [created] = world.source.seed('Contact', [{ LastName: 'Newcomer', Name: 'Newcomer', AccountId: accountId }]);
    world.source.seed('Case', [
      { Subject: 'Case new', AccountId: accountId, ContactId: created },
      { Subject: 'Case new too', AccountId: accountId, ContactId: created },
    ]);
    // The contact outside of the selection was known already, so nothing is said of that one
    const { report } = await edit(world, BASE);
    expect(report.unknownReferences).toEqual({ Contact: 1 });
    expect((await edit(world, BASE, { readsAgain: true })).report.unknownReferences).toBeUndefined();
  });
});

describe('fixed target records after the target org changed', () => {
  const FIXED: MigrationRecipe = {
    ...BASE,
    objects: { Case: { constants: { ParentId: '500tgt000000001AAA' } } },
    references: { Contact: { onUnresolved: 'fixed', fixedTargetId: '003tgt000000001AAA' } },
    users: { ...BASE.users, fixedTargetId: '005tgt000000001AAA' },
  };
  const LOST = [
    ['Contact', '', '003tgt000000001AAA'],
    ['Case', 'ParentId', '500tgt000000001AAA'],
    ['User', '', '005tgt000000001AAA'],
  ];
  const getFixed = ({ lost }: { lost: { kind: string; sobject: string; name: string; targetId?: string }[] }) =>
    lost.filter(({ kind }) => kind === 'fixed').map(({ sobject, name, targetId }) => [sobject, name, targetId]);
  const buildOtherTarget = (world: World) => {
    const target = new FakeOrg(fakeOrgInfo('00Dnew000000001', { sandboxName: 'new' }), buildDescribes());
    target.describes.set('Contact', world.target.describes.get('Contact')!);
    return target;
  };

  it('are still listed after going back to the first org, until there is a value again', async () => {
    const world = buildSelectionWorld();
    await read(world, FIXED);
    const second = await edit(world, BASE, { target: buildOtherTarget(world) });
    expect(getFixed(second.report)).toEqual(LOST);
    const third = await edit(second.next, BASE, { target: world.target });
    expect(getFixed(third.report)).toEqual(LOST);
    expect(third.report.lostCount).toBe(3);
    const fourth = await edit(third.next, { ...FIXED, users: BASE.users }, { target: world.target });
    expect(getFixed(fourth.report)).toEqual([LOST[2]]);
  });

  it('are listed when the migration in between never finished reading', async () => {
    const world = buildSelectionWorld();
    await read(world, FIXED);
    expect(getFixed((await edit(world, BASE)).report)).toEqual(LOST);
  });
});

it('says that the previous version cannot be used, and works without its records', async () => {
  const world = buildSelectionWorld();
  await read(world, BASE);
  const [key] = Array.from(world.staging.chunks.keys()).filter((name) => name.startsWith('source/Contact/'));
  world.staging.chunks.set(key, JSON.stringify([{ Id: 'other' }]));
  await expect(edit(world, BASE)).rejects.toMatchObject({ code: 'PREVIOUS_DAMAGED' });
  const [idsKey] = Array.from(world.staging.chunks.keys()).filter((name) => name.startsWith('ids/'));
  world.staging.chunks.delete(idsKey);
  await expect(edit(world, BASE)).rejects.toMatchObject({ code: 'PREVIOUS_DAMAGED' });
  const { next } = await edit(world, BASE, { readsAgain: true });
  expect(ledgerRows(next)).toHaveLength(16);
});

it('does not take the review of one migration for that of another', async () => {
  const worlds = [buildSelectionWorld(), buildSelectionWorld()];
  const ids: number[] = [];
  for (const world of worlds) {
    const [{ reviewId }] = await (await read(world, BASE)).preview();
    ids.push(reviewId);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  expect(ids[0]).not.toBe(ids[1]);
  await expect((await createController(worlds[1], BASE)).load({ approvedReview: ids[0] })).rejects.toThrow('Something changed');
});
