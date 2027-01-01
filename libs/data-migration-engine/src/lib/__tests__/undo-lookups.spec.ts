import type { MigrationController } from '../controller';
import type { MatchKey, MigrationRecipe, ObjectSettings, SfRecord, UserPolicy } from '../types';
import type { World } from './world';
import { addChildRelationships, approveAndLoad, buildRecipe, buildWorld, byName, createController, ledgerRows } from './world';

const byField = (field: string): Partial<ObjectSettings> => ({
  writeMode: 'upsert',
  matchKeys: [{ kind: 'fields', fields: [field] } as MatchKey],
});
const MATCHING = { Account: byField('Name'), Contact: byField('LastName') } as MigrationRecipe['objects'];
const ONLY_ACCOUNTS = {
  roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root' as const, where: "Name LIKE 'Acme%'" }, children: [] }],
};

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

async function open(world: World, recipe: Partial<MigrationRecipe> = {}): Promise<Run> {
  vi.setSystemTime(Date.now() + 3_600_000);
  const controller = await createController(world, buildRecipe({ objects: MATCHING, ...recipe }));
  await controller.extract();
  return { world, controller };
}

async function migrate(world: World, recipe: Partial<MigrationRecipe> = {}): Promise<Run> {
  const run = await open(world, recipe);
  await approveAndLoad(run.controller);
  return run;
}

const next = (world: World): World => ({ ...buildWorld(0), source: world.source, target: world.target, idMap: world.idMap });
const rowOf = ({ world }: Run, name: string) => ledgerRows(world).find((row) => row.name === name);
const account = ({ target }: World, name: string) => byName(target, 'Account', 'Name', name);
const contact = ({ target }: World, name: string) => byName(target, 'Contact', 'LastName', name);

describe('users that are not found or inactive', () => {
  /** Acme 1 is owned by a user who left. In the target that user is there, but inactive, unless `isMissing`. */
  function buildLeftWorld({ isMissing = false } = {}) {
    const world = buildWorld(2);
    world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null }));
    const [gone, other] = world.target.seed('User', [
      { Name: 'Gone User', Username: isMissing ? 'x@example.com' : 'gone@example.com.partial', IsActive: false },
      { Name: 'Other User', Username: 'other@example.com', IsActive: true },
    ]);
    const [accountId] = world.target.seed('Account', [{ Name: 'Acme 1', Industry: 'Old', OwnerId: gone }]);
    world.target.validate = (_, __, { OwnerId }) =>
      OwnerId && world.target.table('User').get(OwnerId)?.IsActive === false
        ? { code: 'INACTIVE_OWNER_OR_USER', message: 'operation performed with inactive user' }
        : null;
    return { world, gone, other, accountId };
  }

  it.each([
    ['runningUser', false],
    ['runningUser', true],
    ['fixed', false],
    ['empty', false],
  ] as const)(
    'keeps the owner of an existing record, and undo brings everything back (%s, missing %s)',
    async (onUnresolved, isMissing) => {
      const { world, gone, other, accountId } = buildLeftWorld({ isMissing });
      const users: UserPolicy = {
        onUnresolved,
        onInactive: 'treatAsUnresolved',
        ...(onUnresolved === 'fixed' ? { fixedTargetId: other } : {}),
      };
      const run = await open(world, { ...ONLY_ACCOUNTS, users });
      const [preview] = await run.controller.preview();
      expect(preview).toMatchObject({ insert: 1, update: 1, ownersReplaced: 0, lookupsEmpty: 1 });
      expect(preview.samples.update[0].notes).toEqual([`OwnerId: ${isMissing ? 'user not found' : 'user is inactive'}, not copied`]);
      await run.controller.load();
      expect(world.target.table('Account').get(accountId)).toMatchObject({ Industry: 'Energy', OwnerId: gone });
      expect(await run.controller.verify()).toMatchObject({ mismatchCount: 0 });
      await run.controller.undo();
      expect(world.target.rows('Account')).toMatchObject([{ Id: accountId, Industry: 'Old', OwnerId: gone }]);
      expect(world.ledger.run.phase).toBe('undone');
    },
  );

  it('keeps an owner that was corrected in the target', async () => {
    const { world, other, accountId } = buildLeftWorld({ isMissing: true });
    world.target.table('Account').get(accountId)!.OwnerId = other;
    await migrate(world, ONLY_ACCOUNTS);
    expect(world.target.table('Account').get(accountId)?.OwnerId).toBe(other);
  });

  it('changes nothing when the target has the inactive user that may be used', async () => {
    const { world, accountId } = buildLeftWorld();
    world.target.table('Account').get(accountId)!.Industry = 'Energy';
    const run = await open(world, { ...ONLY_ACCOUNTS, users: { onUnresolved: 'runningUser', onInactive: 'keep' } });
    expect((await run.controller.preview())[0]).toMatchObject({ insert: 1, update: 0, unchanged: 1, ownersReplaced: 0, lookupsEmpty: 0 });
  });

  it('gives a new record the fallback, and says that the user is inactive', async () => {
    const { world, accountId } = buildLeftWorld();
    world.target.table('Account').delete(accountId);
    const run = await migrate(world, ONLY_ACCOUNTS);
    expect(account(world, 'Acme 1').OwnerId).toBe(world.target.orgInfo.userId);
    expect(rowOf(run, 'Acme 1')?.droppedLookups).toEqual(['OwnerId: user is inactive, replaced with the user running the migration']);
    expect(await run.controller.verify()).toMatchObject({ mismatchCount: 0 });
  });

  it('only blocks a new record when the field is required', async () => {
    const { world, gone, accountId } = buildLeftWorld();
    for (const org of [world.source, world.target]) {
      const describe = org.describes.get('Account')!;
      org.describes.set('Account', {
        ...describe,
        fields: describe.fields.map((field) =>
          field.name === 'OwnerId' ? { ...field, nillable: false, defaultedOnCreate: false } : field,
        ),
      });
    }
    const [created] = world.source.seed('Account', [
      { ...account({ ...world, target: world.source }, 'Acme 1'), Id: undefined, Name: 'Acme 7' },
    ]);
    const run = await migrate(world, { ...ONLY_ACCOUNTS, users: { onUnresolved: 'empty', onInactive: 'treatAsUnresolved' } });
    expect(ledgerRows(world).find(({ sourceId }) => sourceId === created)).toMatchObject({
      state: 'blocked',
      error: { code: 'LOOKUP_NOT_FOUND' },
    });
    expect(world.target.table('Account').get(accountId)).toMatchObject({ Industry: 'Energy', OwnerId: gone });
    expect(rowOf(run, 'Acme 1')?.state).toBe('updated');
  });

  it('blocks existing records as well when that was chosen', async () => {
    const { world, accountId } = buildLeftWorld();
    const run = await migrate(world, { ...ONLY_ACCOUNTS, users: { onUnresolved: 'block', onInactive: 'treatAsUnresolved' } });
    expect(rowOf(run, 'Acme 1')).toMatchObject({ state: 'blocked', error: { message: 'User is inactive in the target org (OwnerId)' } });
    expect(world.target.table('Account').get(accountId)?.Industry).toBe('Old');
  });

  it('restores everything but an owner who is inactive by now, and names that one', async () => {
    const { world, gone, accountId } = buildLeftWorld();
    // The source has an owner who can be used, so the owner does change
    byName(world.source, 'Account', 'Name', 'Acme 1').OwnerId = byName(world.source, 'Account', 'Name', 'Acme 0').OwnerId;
    const run = await migrate(world, ONLY_ACCOUNTS);
    const ada = byName(world.target, 'User', 'Name', 'Ada Owner').Id;
    expect(world.target.table('Account').get(accountId)?.OwnerId).toBe(ada);
    for (let i = 0; i < 2; i++) {
      await run.controller.undo();
      expect(world.target.table('Account').get(accountId)).toMatchObject({ Industry: 'Old', OwnerId: ada });
      expect(rowOf(run, 'Acme 1')).toMatchObject({
        state: 'undoFailed',
        error: {
          code: 'INACTIVE_OWNER_OR_USER',
          message: 'Not restored: OwnerId (Gone User is inactive in the target org). The other fields have their previous values.',
        },
      });
    }
    world.target.table('User').get(gone)!.IsActive = true;
    await run.controller.undo();
    expect(world.target.table('Account').get(accountId)?.OwnerId).toBe(gone);
    expect(world.ledger.run.phase).toBe('undone');
  });
});

describe('an inserted record that a later migration moved a lookup away from', () => {
  /** The first migration inserts Acme 0 to 2 and puts an existing contact under Acme 0. Each later one moves it to the next. */
  async function moveOn(laterCount: number) {
    const world = buildWorld(3);
    world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
    addChildRelationships(world.target);
    const [contactId] = world.target.seed('Contact', [{ LastName: 'Lead 0', Email: 'old@x.com', AccountId: null }]);
    const runs = [await migrate(world)];
    for (let i = 1; i <= laterCount; i++) {
      Object.assign(byName(world.source, 'Contact', 'LastName', 'Lead 0'), {
        AccountId: byName(world.source, 'Account', 'Name', `Acme ${i}`).Id,
        Email: `mail${i}@x.com`,
      });
      runs.push(await migrate(next(world), { name: `Later ${i}` }));
    }
    vi.setSystemTime(Date.now() + 3_600_000);
    const isOriginal = () => {
      expect(world.target.rows('Contact')).toMatchObject([{ Id: contactId, Email: 'old@x.com', AccountId: null }]);
      expect(world.target.rows('Account')).toEqual([]);
      expect(runs.map((run) => run.world.ledger.run.phase)).toEqual(runs.map(() => 'undone'));
    };
    return { world, runs, contactId, isOriginal };
  }

  it('stays until that one is undone', async () => {
    const { world, runs, isOriginal } = await moveOn(1);
    const [first, second] = runs;
    const plan = await first.controller.previewUndo();
    expect(plan.neededByLater).toEqual(['Later 1']);
    await first.controller.undo({ confirmed: plan });
    expect(rowOf(first, 'Acme 0')?.error?.message).toContain('"Later 1"');
    expect(account(world, 'Acme 0')).toBeTruthy();
    await second.controller.undo();
    expect(rowOf(second, 'Lead 0')?.state).toBe('undone');
    await first.controller.undo();
    isOriginal();
  });

  it.each([
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ])('leads back to the start with three migrations, undone in the order %i, %i, %i', async (...order) => {
    const { runs, isOriginal } = await moveOn(2);
    for (const index of [...order, ...order, ...order]) {
      await runs[index].controller.undo();
    }
    isOriginal();
  });

  it('also stays when undoing the later one was refused for that record', async () => {
    const { world, runs, isOriginal } = await moveOn(1);
    const [first, second] = runs;
    world.target.validate = (_, sobject) => (sobject === 'Contact' ? { code: 'NOPE', message: 'No' } : null);
    await second.controller.undo();
    await first.controller.undo();
    expect(account(world, 'Acme 0')).toBeTruthy();
    world.target.validate = () => null;
    await second.controller.undo();
    await first.controller.undo();
    isOriginal();
  });

  it('does not wait for one whose change was left as it is', async () => {
    const { world, runs } = await moveOn(1);
    const [first, second] = runs;
    world.target.validate = (_, sobject) => (sobject === 'Contact' ? { code: 'NOPE', message: 'No' } : null);
    await second.controller.undo();
    const { sourceId } = rowOf(second, 'Lead 0')!;
    await second.controller.decide([sourceId], { kind: 'skip' });
    expect((await first.controller.previewUndo()).neededByLater).toEqual([]);
  });

  it('is named when it was deleted, and everything else is restored', async () => {
    const { world, runs, contactId } = await moveOn(1);
    const [, second] = runs;
    world.target.table('Account').delete(account(world, 'Acme 0').Id);
    await second.controller.undo();
    expect(contact(world, 'Lead 0')).toMatchObject({ Id: contactId, Email: 'lead0@example.com' } satisfies SfRecord);
    expect(rowOf(second, 'Lead 0')).toMatchObject({
      state: 'undoFailed',
      error: {
        code: 'INVALID_CROSS_REFERENCE_KEY',
        message: expect.stringContaining('Not restored: AccountId (the record it pointed at was deleted'),
      },
    });
  });
});

it('undoes a record that a later migration wrote, also when the first one was started again in between', async () => {
  const world = buildWorld(1);
  const first = await migrate(world, ONLY_ACCOUNTS);
  byName(world.source, 'Account', 'Name', 'Acme 0').Industry = 'Newer';
  const second = await migrate(next(world), ONLY_ACCOUNTS);
  vi.setSystemTime(Date.now() + 3_600_000);
  await approveAndLoad(first.controller);
  await second.controller.undo();
  await first.controller.undo();
  expect(world.target.rows('Account')).toEqual([]);
});

describe('the choice between several matches', () => {
  const WITH_HISTORY: Partial<MigrationRecipe> = {
    ...ONLY_ACCOUNTS,
    objects: {
      Account: { writeMode: 'upsert', matchKeys: [{ kind: 'previousRun' }, { kind: 'fields', fields: ['Name'] }] },
    } as MigrationRecipe['objects'],
  };

  async function choose(world: World, targetId: string) {
    const run = await migrate(world, WITH_HISTORY);
    const { sourceId } = ledgerRows(world).find(({ state }) => state === 'needsDecision')!;
    await run.controller.decide([sourceId], { kind: 'target', targetId });
    await approveAndLoad(run.controller);
    return run;
  }

  function buildDuplicates() {
    const world = buildWorld(1);
    Object.assign(world.source.rows('Account')[0], { ParentId: null, OwnerId: null });
    const [, chosen] = world.target.seed('Account', [
      { Name: 'Acme 0', Industry: 'X' },
      { Name: 'Acme 0', Industry: 'Y' },
    ]);
    return { world, chosen };
  }

  it('is asked again after undo', async () => {
    const { world, chosen } = buildDuplicates();
    const run = await choose(world, chosen);
    expect(world.target.table('Account').get(chosen)?.Industry).toBe('Energy');
    const later = await open(next(world), WITH_HISTORY);
    expect((await later.controller.preview())[0]).toMatchObject({ unchanged: 1, needsDecision: 0 });
    await run.controller.undo();
    const again = await open(next(world), WITH_HISTORY);
    expect((await again.controller.preview())[0]).toMatchObject({ update: 0, needsDecision: 1 });
  });

  it.each([false, true])(
    'is asked again once a later migration that relied on it is undone too (newest first %s)',
    async (isNewestFirst) => {
      const { world, chosen } = buildDuplicates();
      const first = await choose(world, chosen);
      byName(world.source, 'Account', 'Name', 'Acme 0').Industry = 'Newer';
      const second = await migrate(next(world), WITH_HISTORY);
      expect(world.target.table('Account').get(chosen)?.Industry).toBe('Newer');
      const order = isNewestFirst ? [second, first] : [first, second, first];
      for (const run of order) {
        await run.controller.undo();
      }
      expect(world.target.table('Account').get(chosen)?.Industry).toBe('Y');
      const again = await open(next(world), WITH_HISTORY);
      expect((await again.controller.preview())[0]).toMatchObject({ needsDecision: 1 });
    },
  );

  it('does not take away what was the only match', async () => {
    const world = buildWorld(1);
    Object.assign(world.source.rows('Account')[0], { ParentId: null, OwnerId: null });
    world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'X' }]);
    const run = await migrate(world, WITH_HISTORY);
    await run.controller.undo();
    world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'New duplicate' }]);
    const again = await open(next(world), WITH_HISTORY);
    expect((await again.controller.preview())[0]).toMatchObject({ update: 1, needsDecision: 0 });
  });
});
