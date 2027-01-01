import type { MigrationController } from '../controller';
import type { MatchKey, MigrationRecipe, ObjectSettings, SfRecord } from '../types';
import { FakeNetworkError } from './fake-org';
import type { World } from './world';
import { addChildRelationships, approveAndLoad, buildRecipe, buildWorld, byName, child, createController, ledgerRows } from './world';

const SOMEBODY = '005tgt000000099AAA';
const byField = (field: string): Partial<ObjectSettings> => ({
  writeMode: 'upsert',
  matchKeys: [{ kind: 'fields', fields: [field] } as MatchKey],
});
const MATCHING = { Account: byField('Name'), Contact: byField('LastName') } as MigrationRecipe['objects'];

interface Run {
  world: World;
  controller: MigrationController;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 5, 12) });
});

afterEach(() => {
  vi.useRealTimers();
});

const anHourLater = () => vi.setSystemTime(Date.now() + 3_600_000);

async function migrate(world: World, recipe: Partial<MigrationRecipe> = {}): Promise<Run> {
  anHourLater();
  const controller = await createController(world, buildRecipe({ objects: MATCHING, ...recipe }));
  await controller.extract();
  await approveAndLoad(controller);
  return { world, controller };
}

/** Another migration between the same orgs, that knows what the first one did */
const next = (world: World): World => ({ ...buildWorld(0), source: world.source, target: world.target, idMap: world.idMap });

function buildLinkedWorld(accountCount = 2) {
  const world = buildWorld(accountCount);
  world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
  addChildRelationships(world.target);
  return world;
}

function hide({ target }: World, ...ids: string[]) {
  target.canViewAllData = false;
  target.isHidden = (_, { Id }) => ids.includes(Id);
}

const show = ({ target }: World) => {
  target.isHidden = () => false;
};
const contact = ({ target }: World, name = 'Lead 0') => byName(target, 'Contact', 'LastName', name);
const accountId = ({ target }: World, name: string) => target.rows('Account').find(({ Name }) => Name === name)?.Id;
const code = ({ world }: Run, name: string) => ledgerRows(world).find((row) => row.name === name)?.error?.code;

/** The next update is applied, but the answer has nothing in it */
function withoutResults({ target }: World) {
  const collections = target.collections.bind(target);
  target.collections = async (op, sobject, records) => {
    const results = await collections(op, sobject, records);
    if (op !== 'update') {
      return results;
    }
    target.collections = collections;
    return [];
  };
}

describe('undo and records that nobody can see', () => {
  it.each([false, true])(
    'keeps the account of a contact it inserted, that was edited and hidden since (overwrite %s)',
    async (overwriteChanges) => {
      const world = buildLinkedWorld();
      const run = await migrate(world);
      anHourLater();
      const { Id } = Object.assign(contact(world), {
        Email: 'mine@x.com',
        LastModifiedById: SOMEBODY,
        LastModifiedDate: new Date().toISOString(),
      });
      await run.controller.undo({ confirmed: await run.controller.previewUndo() });
      expect(code(run, 'Lead 0')).toBe('CHANGED_SINCE');
      hide(world, Id);
      const plan = await run.controller.previewUndo();
      expect(plan).toMatchObject({ notFound: 1, heldBackWithOverwrite: 1 });
      await run.controller.undo({ confirmed: plan, overwriteChanges });
      expect(world.target.table('Contact').get(Id)).toMatchObject({ Email: 'mine@x.com', AccountId: accountId(world, 'Acme 0') });
      expect(code(run, 'Lead 0')).toBe('NOT_VISIBLE');
      show(world);
      await run.controller.undo({ overwriteChanges: true });
      expect(world.target.rows('Account')).toEqual([]);
      expect(world.ledger.run.phase).toBe('undone');
    },
  );

  it('keeps the parent when the hidden child is in the same request', async () => {
    const world = buildWorld(2);
    const run = await migrate(world, {
      roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    });
    const { Id, ParentId } = byName(world.target, 'Account', 'Name', 'Acme 1');
    hide(world, Id);
    await run.controller.undo({ confirmed: await run.controller.previewUndo() });
    expect(world.target.table('Account').get(Id)?.ParentId).toBe(ParentId);
    expect(ParentId).toBe(accountId(world, 'Acme 0'));
  });

  it('deletes the account after all when the contact turns out to be deleted', async () => {
    const world = buildLinkedWorld();
    const run = await migrate(world);
    world.target.table('Contact').delete(contact(world).Id);
    hide(world);
    const plan = await run.controller.previewUndo();
    expect(plan).toMatchObject({ notFound: 1, heldBack: 1 });
    await run.controller.undo({ confirmed: plan });
    expect(world.target.rows('Account')).toEqual([]);
    expect(world.ledger.run.phase).toBe('undone');
  });

  /** The first migration points the contact at Acme 0, the second one moves it to Acme 1. The first inserted both. */
  async function moveContact() {
    const world = buildLinkedWorld();
    const [Id] = world.target.seed('Contact', [{ LastName: 'Lead 0', Email: 'old@x.com', AccountId: null }]);
    const first = await migrate(world);
    expect(contact(world).AccountId).toBe(accountId(world, 'Acme 0'));
    byName(world.source, 'Contact', 'LastName', 'Lead 0').AccountId = byName(world.source, 'Account', 'Name', 'Acme 1').Id;
    const second = await migrate(next(world), { name: 'Second' });
    expect(contact(world).AccountId).toBe(accountId(world, 'Acme 1'));
    anHourLater();
    return { world, first, second, Id };
  }

  it.each([false, true])(
    'keeps every account and contact a hidden contact can have been pointed at by a later migration (overwrite %s)',
    async (overwriteChanges) => {
      const { world, first, second, Id } = await moveContact();
      hide(world, Id);
      const plan = await first.controller.previewUndo();
      expect(plan).toMatchObject({ hiddenLater: { count: 1, migrations: ['Second'] }, heldBackWithOverwrite: 5 });
      await first.controller.undo({ confirmed: plan, overwriteChanges });
      expect(world.target.table('Contact').get(Id)?.AccountId).toBe(accountId(world, 'Acme 1'));
      show(world);
      await second.controller.undo();
      await first.controller.undo();
      expect(world.target.table('Contact').get(Id)).toMatchObject({ Email: 'old@x.com', AccountId: null });
      expect(world.target.rows('Account')).toEqual([]);
    },
  );

  it('keeps the account of a contact that only a later migration inserted', async () => {
    const world = buildLinkedWorld(1);
    const roots = (children: string[][]) => [
      {
        id: 'accounts',
        sobject: 'Account',
        via: { kind: 'root' as const, where: "Name LIKE 'Acme%'" },
        children: children.map(([sobject, field]) => child(sobject, field)),
      },
    ];
    const first = await migrate(world, { roots: roots([]) });
    await migrate(next(world), { roots: roots([['Contact', 'AccountId']]) });
    const { Id } = contact(world);
    hide(world, Id);
    await first.controller.undo({ confirmed: await first.controller.previewUndo(), overwriteChanges: true });
    expect(world.target.table('Contact').get(Id)?.AccountId).toBe(accountId(world, 'Acme 0'));
    first.world.target.canViewAllData = true;
    expect(await first.controller.previewUndo()).toMatchObject({ hiddenLater: { count: 0, migrations: [] }, heldBackWithOverwrite: 0 });
  });

  it('keeps the account that a later migration may have moved a contact to without getting an answer', async () => {
    const world = buildLinkedWorld();
    const [Id] = world.target.seed('Contact', [{ LastName: 'Lead 0', Email: 'old@x.com', AccountId: null }]);
    const first = await migrate(world);
    byName(world.source, 'Contact', 'LastName', 'Lead 0').AccountId = byName(world.source, 'Account', 'Name', 'Acme 1').Id;
    withoutResults(world);
    const second = await migrate(next(world), { name: 'Second' });
    expect(code(second, 'Lead 0')).toBe('NO_RESULT');
    hide(world, Id);
    const plan = await first.controller.previewUndo();
    expect(plan).toMatchObject({ hiddenLater: { count: 1, migrations: ['Second'] } });
    await first.controller.undo({ confirmed: plan });
    expect(world.target.table('Contact').get(Id)?.AccountId).toBe(accountId(world, 'Acme 1'));
  });

  it('does not count what an earlier migration wrote', async () => {
    const world = buildLinkedWorld(1);
    await migrate(next(world), { objects: { ...MATCHING, Account: { ...byField('Name') } as ObjectSettings } });
    const earlierIds = world.target.rows('Contact').map(({ Id }) => Id as string);
    world.source.seed('Account', [{ Name: 'Acme new' }]);
    const second = await migrate(world, {
      roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name = 'Acme new'" }, children: [] }],
    });
    hide(world, ...earlierIds);
    const plan = await second.controller.previewUndo();
    expect(plan).toMatchObject({ deletes: 1, heldBack: 0, hiddenLater: { count: 0 } });
  });

  it('keeps the account that a lost insert may have put a hidden contact under', async () => {
    const world = buildLinkedWorld(1);
    let isLost = false;
    world.target.afterWrite = (op, sobject) => {
      if (op === 'insert' && sobject === 'Contact' && !isLost) {
        isLost = true;
        world.target.canViewAllData = false;
        world.target.isHidden = (name) => name === 'Contact';
        throw new FakeNetworkError('socket hang up');
      }
    };
    const run = await migrate(world);
    await run.controller.undo({ confirmed: await run.controller.previewUndo() });
    expect(world.target.rows('Contact').map(({ AccountId }) => AccountId)).toEqual([
      accountId(world, 'Acme 0'),
      accountId(world, 'Acme 0'),
    ]);
    expect(accountId(world, 'Acme 0')).toBeTruthy();
  });

  it('keeps the account when the lookup of an updated contact cannot be read any more', async () => {
    const world = buildLinkedWorld(1);
    const [Id] = world.target.seed('Contact', [{ LastName: 'Lead 0', Email: 'old@x.com', AccountId: null }]);
    const run = await migrate(world);
    const describe = world.target.describes.get('Contact')!;
    const { fields } = describe;
    world.target.describes.set('Contact', { ...describe, fields: fields.filter(({ name }) => name !== 'AccountId') });
    const reopened = await createController(world, buildRecipe({ objects: MATCHING }));
    const plan = await reopened.previewUndo();
    expect(plan).toMatchObject({ hiddenUpdates: 1, heldBackWithOverwrite: 1 });
    await reopened.undo({ confirmed: plan, overwriteChanges: true });
    expect(world.target.table('Contact').get(Id)?.AccountId).toBe(accountId(world, 'Acme 0'));
    expect(ledgerRows(world).find(({ targetId }) => targetId === Id)?.error).toMatchObject({
      code: 'NOT_VISIBLE',
      message: expect.stringContaining('AccountId'),
    });
    world.target.describes.set('Contact', describe);
    await run.controller.undo();
    expect(world.target.table('Contact').get(Id)).toMatchObject({ AccountId: null, Email: 'old@x.com' });
    expect(world.ledger.run.phase).toBe('undone');
  });

  it('keeps the account when access to its contact is lost while the undo runs', async () => {
    const world = buildLinkedWorld(1);
    const run = await migrate(world);
    const plan = await run.controller.previewUndo();
    const { Id } = contact(world);
    world.target.canViewAllData = false;
    world.target.beforeWrite = (op, sobject) => {
      if (op === 'delete' && sobject === 'Contact') {
        world.target.isHidden = (_, record: SfRecord) => record.Id === Id;
      }
    };
    await run.controller.undo({ confirmed: { ...plan, mayHideOthers: true } });
    expect(world.target.table('Contact').get(Id)?.AccountId).toBe(accountId(world, 'Acme 0'));
  });

  it('warns that records of others may be hidden, and asks again when that was not said', async () => {
    const world = buildLinkedWorld(1);
    const run = await migrate(world);
    const plan = await run.controller.previewUndo();
    expect(plan.mayHideOthers).toBe(false);
    world.target.canViewAllData = false;
    expect((await run.controller.previewUndo()).mayHideOthers).toBe(true);
    await expect(run.controller.undo({ confirmed: plan })).rejects.toThrow('confirm again');
    expect(world.target.rows('Account')).toHaveLength(1);
  });
});

describe('what undo puts back when somebody saved the record between two requests', () => {
  const ONLY_ACCOUNTS = {
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root' as const, where: "Name LIKE 'Acme%'" }, children: [] }],
  };
  const industry = ({ target }: World) => target.rows('Account')[0].Industry;

  /** The first update gets no answer and never arrived. Then `change` happens, and the user has the record updated anyway. */
  async function updateTwice(world: World, kind: 'lost' | 'noResult', change: () => Promise<unknown> | void) {
    const collections = world.target.collections.bind(world.target);
    world.target.collections = async (op, sobject, records) => {
      if (op !== 'update') {
        return collections(op, sobject, records);
      }
      world.target.collections = collections;
      if (kind === 'noResult') {
        return [];
      }
      await change();
      throw new FakeNetworkError('socket hang up');
    };
    const run = await migrate(world, ONLY_ACCOUNTS);
    if (kind === 'noResult') {
      anHourLater();
      await change();
    } else {
      const [row] = ledgerRows(world);
      expect(row).toMatchObject({ state: 'unknown', error: { code: 'CHANGED_MEANWHILE' } });
      await run.controller.decide([row.sourceId], { kind: 'target', targetId: row.targetId! });
    }
    await approveAndLoad(run.controller);
    expect(industry(world)).toBe('Energy');
    return run;
  }

  function edit(world: World, userId: string) {
    Object.assign(world.target.rows('Account')[0], {
      Industry: 'Theirs',
      LastModifiedById: userId,
      LastModifiedDate: new Date().toISOString(),
    });
  }

  it.each(['lost', 'noResult'] as const)('is the edit of a colleague (%s)', async (kind) => {
    const world = buildLinkedWorld(1);
    world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const run = await updateTwice(world, kind, () => edit(world, SOMEBODY));
    anHourLater();
    await run.controller.undo({ confirmed: await run.controller.previewUndo() });
    expect(industry(world)).toBe('Theirs');
  });

  it('is the edit of the same user, once the request was over', async () => {
    const world = buildLinkedWorld(1);
    world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const run = await updateTwice(world, 'noResult', () => edit(world, world.target.orgInfo.userId));
    await run.controller.undo();
    expect(industry(world)).toBe('Theirs');
  });

  it('is what the undo of another migration put back in the meantime', async () => {
    const world = buildLinkedWorld(1);
    world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Original' }]);
    const account = world.source.rows('Account')[0];
    account.Industry = 'From B';
    const other = await migrate(next(world), ONLY_ACCOUNTS);
    account.Industry = 'Energy';
    const run = await updateTwice(world, 'lost', () => other.controller.undo());
    await run.controller.undo();
    expect(industry(world)).toBe('Original');
  });

  /** The first migration writes the account without an answer, a second one writes it too, and then the first one again */
  async function writeInTurns(afterFirst: (world: World) => void, beforeRepeat: (second: Run) => Promise<unknown> | void) {
    const world = buildLinkedWorld(1);
    world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Original' }]);
    withoutResults(world);
    const first = await migrate(world, ONLY_ACCOUNTS);
    expect(industry(world)).toBe('Energy');
    afterFirst(world);
    const [account] = world.source.rows('Account');
    account.Industry = 'From second';
    const second = await migrate(next(world), { ...ONLY_ACCOUNTS, name: 'Second' });
    account.Industry = 'Energy';
    await beforeRepeat(second);
    vi.setSystemTime(Date.now() + 3000);
    await approveAndLoad(first.controller);
    expect(industry(world)).toBe('Energy');
    return { world, first, second };
  }

  it('is not what another migration wrote seconds before, that was undone first', async () => {
    const { world, first, second } = await writeInTurns(
      () => undefined,
      () => undefined,
    );
    await first.controller.undo();
    expect(industry(world)).toBe('Energy');
    expect(code(first, 'Acme 0')).toBe('WRITTEN_LATER');
    await second.controller.undo();
    await first.controller.undo();
    expect(industry(world)).toBe('Original');
  });

  it('is not known when a colleague saved the record after another migration, and is asked', async () => {
    const { world, first, second } = await writeInTurns(
      () => undefined,
      ({ world: current }) => {
        anHourLater();
        Object.assign(current.target.rows('Account')[0], {
          Phone: '555',
          LastModifiedById: SOMEBODY,
          LastModifiedDate: new Date().toISOString(),
        });
      },
    );
    await second.controller.undo();
    await first.controller.undo();
    expect(industry(world)).toBe('Energy');
    expect(ledgerRows(first.world)[0].error).toMatchObject({
      code: 'CHANGED_SINCE',
      message: expect.stringContaining('it is not known which values to put back'),
    });
    await first.controller.undo({ overwriteChanges: true });
    expect(industry(world)).toBe('Original');
  });

  it('is the edit that another migration wrote over and put back', async () => {
    const { world, first } = await writeInTurns(
      (current) => {
        anHourLater();
        edit(current, SOMEBODY);
      },
      ({ controller }) => controller.undo(),
    );
    await first.controller.undo();
    expect(industry(world)).toBe('Theirs');
  });
});

it('still knows of an edit after a later migration was undone', async () => {
  const world = buildLinkedWorld(1);
  const roots = (children: ReturnType<typeof child>[]) => [
    { id: 'accounts', sobject: 'Account', via: { kind: 'root' as const, where: "Name LIKE 'Acme%'" }, children },
  ];
  const first = await migrate(world, { roots: roots([]) });
  world.source.rows('Account')[0].Industry = 'From second';
  const second = await migrate(next(world), { name: 'Second', roots: roots([]) });
  anHourLater();
  const [account] = world.target.rows('Account');
  Object.assign(account, { Description: 'Theirs', LastModifiedById: SOMEBODY, LastModifiedDate: new Date().toISOString() });
  anHourLater();
  await second.controller.undo();
  expect(world.target.rows('Account')).toMatchObject([{ Industry: 'Energy', Description: 'Theirs' }]);
  await first.controller.undo();
  expect(world.target.rows('Account')).toMatchObject([{ Description: 'Theirs' }]);
  expect(code(first, 'Acme 0')).toBe('CHANGED_SINCE');
});

it('does not list a record as uncertain that was never sent and was left alone during the undo', async () => {
  const world = buildLinkedWorld(1);
  world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
  const run = await migrate(world);
  const { sourceId } = ledgerRows(world).find(({ state }) => state === 'needsDecision')!;
  world.target.beforeWrite = () => {
    throw new FakeNetworkError('offline');
  };
  await run.controller.undo().catch(() => undefined);
  await world.ledger.patchRun({ phase: 'undoing' });
  await run.controller.decide([sourceId], { kind: 'skip' });
  expect((await run.controller.getOwnDecisions()).lost.count).toBe(0);
  expect(world.ledger.run.skippedOutcomes ?? 0).toBe(0);
});
