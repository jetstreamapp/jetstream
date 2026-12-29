import type { AmbiguousRule, MatchKey, ObjectSettings } from '../types';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, byName, createController, ledgerRows } from './world';

const byNameThenHistory: MatchKey[] = [{ kind: 'fields', fields: ['Name'] }, { kind: 'previousRun' }];

const recipeFor = (Account: Partial<ObjectSettings> = {}) =>
  buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account: { writeMode: 'upsert', matchKeys: byNameThenHistory, ...Account } },
  });

/** A migration of its own, that remembers what the earlier ones did */
async function migrate(world: World, settings: Partial<ObjectSettings> = {}) {
  const next = { ...buildWorld(0), source: world.source, target: world.target, idMap: world.idMap };
  const controller = await createController(next, recipeFor(settings));
  await controller.extract();
  const previews = await approveAndLoad(controller);
  return { world: next, controller, previews };
}

/** Acme 0 was migrated, then got the name of a record in the target that has nothing to do with it */
async function renamed() {
  const world = buildWorld(1);
  Object.assign(
    world.source.rows('Account').find(({ Name }) => Name === 'Acme 0')!,
    { ParentId: null, OwnerId: null },
  );
  await migrate(world);
  const own = byName(world.target, 'Account', 'Name', 'Acme 0').Id as string;
  const [unrelated] = world.target.seed('Account', [{ Name: 'Acme new', Industry: 'Theirs' }]);
  byName(world.source, 'Account', 'Name', 'Acme 0').Name = 'Acme new';
  return { world, own, unrelated };
}

const industry = (world: World, id: string) => world.target.table('Account').get(id)?.Industry;

describe('a name that finds another record than the one an earlier migration wrote', () => {
  it('is a question with both records', async () => {
    const { world, own, unrelated } = await renamed();
    const second = await migrate(world);
    expect(second.previews).toMatchObject([{ insert: 0, update: 0, needsDecision: 1 }]);
    const [row] = ledgerRows(second.world, 'Account');
    expect(row).toMatchObject({ state: 'needsDecision', candidateTargetIds: [unrelated, own] });
    expect(row.candidateOrigins).toEqual({
      [unrelated]: { isFromHistory: false, matchedBy: 'Name' },
      [own]: { isFromHistory: true, matchedBy: 'Previous migration' },
    });
    expect(row.error?.message).toContain('Name');
    expect(row.error?.message).toContain('earlier migration');
    expect(industry(world, unrelated)).toBe('Theirs');

    await second.controller.decide([row.sourceId], { kind: 'target', targetId: own });
    await approveAndLoad(second.controller);
    expect(world.target.table('Account').get(own)?.Name).toBe('Acme new');
    expect(industry(world, unrelated)).toBe('Theirs');
    // From then on both have the name, and history says which one it is
    expect((await migrate(world)).previews).toMatchObject([{ insert: 0, update: 0, needsDecision: 0 }]);
  });

  it('does not come up without a review either', async () => {
    const { world, unrelated } = await renamed();
    const next = { ...buildWorld(0), source: world.source, target: world.target, idMap: world.idMap };
    const controller = await createController(next, recipeFor());
    await controller.extract();
    await controller.load();
    expect(ledgerRows(next, 'Account')).toMatchObject([{ state: 'needsDecision' }]);
    expect(industry(world, unrelated)).toBe('Theirs');
  });

  it.each([
    ['skip', 'Acme 0', 1],
    ['createNew', 'Acme new', 0],
    ['oldest', 'Acme new', 0],
    ['mostRecentlyModified', 'Acme new', 0],
  ] as [AmbiguousRule, string, number][])('never writes to the other record with the rule %s', async (onAmbiguous, ownName, skip) => {
    const { world, own, unrelated } = await renamed();
    const { previews } = await migrate(world, { onAmbiguous });
    expect(previews).toMatchObject([{ insert: 0, skip, update: 1 - skip }]);
    expect(world.target.table('Account').get(own)?.Name).toBe(ownName);
    expect(industry(world, unrelated)).toBe('Theirs');
    expect(world.target.rows('Account')).toHaveLength(2);
  });

  it.each(['insertIfAbsent', 'update'] as const)('is a question with the action %s too', async (writeMode) => {
    const { world } = await renamed();
    expect((await migrate(world, { writeMode })).previews).toMatchObject([{ needsDecision: 1 }]);
  });

  it('is no question once the earlier record is gone', async () => {
    const { world, own, unrelated } = await renamed();
    world.target.table('Account').delete(own);
    expect((await migrate(world)).previews).toMatchObject([{ update: 1, needsDecision: 0 }]);
    expect(industry(world, unrelated)).toBe('Energy');
  });

  it('is a question when the earlier record may only be hidden', async () => {
    const { world, own, unrelated } = await renamed();
    world.target.canViewAllData = false;
    world.target.isHidden = (_, { Id }) => Id === own;
    const second = await migrate(world);
    expect(second.previews).toMatchObject([{ update: 0, needsDecision: 1 }]);
    expect(ledgerRows(second.world, 'Account')[0].candidateOrigins).toEqual({ [unrelated]: { isFromHistory: false, matchedBy: 'Name' } });
    expect(industry(world, unrelated)).toBe('Theirs');
  });

  it.each(['unique', 'externalId'] as const)('is no question when the field is %s', async (property) => {
    const { world, unrelated } = await renamed();
    world.target.describes.get('Account')!.fields.find(({ name }) => name === 'Name')![property] = true;
    expect((await migrate(world)).previews).toMatchObject([{ update: 1, needsDecision: 0 }]);
    expect(industry(world, unrelated)).toBe('Energy');
  });

  it('asks about records that swapped their names', async () => {
    const world = buildWorld(2);
    world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
    await migrate(world);
    const [first, second] = ['Acme 0', 'Acme 1'].map((name) => byName(world.source, 'Account', 'Name', name));
    Object.assign(first, { Name: 'Acme 1' });
    Object.assign(second, { Name: 'Acme 0' });
    expect((await migrate(world)).previews).toMatchObject([{ update: 0, insert: 0, needsDecision: 2 }]);
  });

  it('does not come up for a tree that did not change', async () => {
    const world = buildWorld(3);
    await migrate(world);
    expect((await migrate(world)).previews).toMatchObject([{ insert: 0, update: 0, needsDecision: 0 }]);
  });
});

describe('several records with the name, none of which is the one an earlier migration wrote', () => {
  async function renamedToMany() {
    const setup = await renamed();
    const [second] = setup.world.target.seed('Account', [{ Name: 'Acme new', Industry: 'Theirs' }]);
    return { ...setup, others: [setup.unrelated, second] };
  }
  const rules: AmbiguousRule[] = ['ask', 'skip', 'createNew', 'oldest', 'mostRecentlyModified'];

  it.each(rules)('writes to none of them while the earlier one is hidden (%s)', async (onAmbiguous) => {
    const { world, own, others } = await renamedToMany();
    world.target.canViewAllData = false;
    world.target.isHidden = (_, { Id }) => Id === own;
    const { previews } = await migrate(world, { onAmbiguous });
    expect(previews).toMatchObject([{ insert: 0, update: 0, [onAmbiguous === 'skip' ? 'skip' : 'needsDecision']: 1 }]);
    expect(others.map((id) => industry(world, id))).toEqual(['Theirs', 'Theirs']);
  });

  it.each(rules)('goes to the earlier one when that can be seen (%s)', async (onAmbiguous) => {
    const { world, own, others } = await renamedToMany();
    const { previews, world: next } = await migrate(world, { onAmbiguous });
    expect(others.map((id) => industry(world, id))).toEqual(['Theirs', 'Theirs']);
    expect(world.target.rows('Account')).toHaveLength(3);
    if (onAmbiguous === 'ask') {
      expect(previews).toMatchObject([{ needsDecision: 1 }]);
      const [row] = ledgerRows(next, 'Account');
      expect(row).toMatchObject({ error: { code: 'HISTORY_CONFLICT' }, candidateTargetIds: [...others, own] });
      expect(row.candidateOrigins?.[own]).toMatchObject({ isFromHistory: true });
      expect(row.candidateOrigins?.[others[1]]).toMatchObject({ isFromHistory: false, matchedBy: 'Name' });
    } else {
      expect(previews).toMatchObject([onAmbiguous === 'skip' ? { skip: 1 } : { insert: 0, update: 1 }]);
    }
  });
});

/** Accounts without lookups, so that only their names tell them apart */
function buildPlain(count: number) {
  const world = buildWorld(count);
  world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
  return world;
}
const sourceOf = (world: World, name: string) => byName(world.source, 'Account', 'Name', name);
const targetIdOf = (world: World, name: string) => byName(world.target, 'Account', 'Name', name).Id as string;
const nameOf = (world: World, id: string) => world.target.table('Account').get(id)?.Name;

describe('a record that takes over the name of another one that is migrated too', () => {
  it.each(['createNew', 'oldest', 'mostRecentlyModified'] as const)('leaves each its own record (%s)', async (onAmbiguous) => {
    const world = buildPlain(2);
    await migrate(world);
    const [first, second] = [targetIdOf(world, 'Acme 0'), targetIdOf(world, 'Acme 1')];
    sourceOf(world, 'Acme 1').Name = 'Acme other';
    sourceOf(world, 'Acme 0').Name = 'Acme 1';
    expect((await migrate(world, { onAmbiguous })).previews).toMatchObject([{ insert: 0, update: 2, needsDecision: 0 }]);
    expect([nameOf(world, first), nameOf(world, second)]).toEqual(['Acme 1', 'Acme other']);
    expect(world.target.rows('Account')).toHaveLength(2);
  });

  it.each([
    [true, 'createNew', { insert: 1, update: 1 }],
    [true, 'ask', { update: 1, needsDecision: 1 }],
    [true, 'oldest', { update: 1, needsDecision: 1 }],
    [true, 'skip', { update: 1, skip: 1 }],
    [false, 'createNew', { insert: 1, update: 1 }],
    [false, 'ask', { update: 1, needsDecision: 1 }],
    [false, 'skip', { update: 1, skip: 1 }],
  ] as [boolean, AmbiguousRule, object][])(
    'does not get the record when it was never migrated (written before: %s, %s)',
    async (isWritten, onAmbiguous, expected) => {
      const world = buildPlain(1);
      await migrate(world);
      const own = targetIdOf(world, 'Acme 0');
      if (!isWritten) {
        world.idMap.written.clear();
      }
      sourceOf(world, 'Acme 0').Name = 'Acme other';
      world.source.seed('Account', [{ Name: 'Acme 0', Industry: 'New' }]);
      expect((await migrate(world, { onAmbiguous })).previews).toMatchObject([expected]);
      expect(nameOf(world, own)).toBe('Acme other');
      expect(industry(world, own)).toBe('Energy');
    },
  );
});

describe('a new record with the name of one that was migrated earlier', () => {
  /** Only the new record is migrated from here on */
  async function replaced(count = 1) {
    const world = buildPlain(count);
    const earlier = await migrate(world);
    const own = targetIdOf(world, 'Acme 0');
    sourceOf(world, 'Acme 0').Name = 'Other now';
    const [added] = world.source.seed('Account', [{ Name: 'Acme 0', Industry: 'New' }]);
    return { world, own, added, earlier };
  }

  it.each([
    ['ask', { needsDecision: 1 }],
    ['oldest', { needsDecision: 1 }],
    ['mostRecentlyModified', { needsDecision: 1 }],
    ['skip', { skip: 1 }],
    ['createNew', { insert: 1 }],
  ] as [AmbiguousRule, object][])('does not overwrite it (%s)', async (onAmbiguous, expected) => {
    for (const matchKeys of [byNameThenHistory, [byNameThenHistory[1], byNameThenHistory[0]], [byNameThenHistory[0]]]) {
      const { world, own, added } = await replaced();
      const second = await migrate(world, { onAmbiguous, matchKeys });
      expect(second.previews).toMatchObject([{ insert: 0, update: 0, ...expected }]);
      expect(industry(world, own)).toBe('Energy');
      const [row] = ledgerRows(second.world, 'Account');
      expect(row.sourceId).toBe(added);
      if (onAmbiguous !== 'createNew') {
        expect(row.error).toMatchObject({ code: 'HISTORY_CONFLICT', message: expect.stringContaining('for another source record') });
      }
      if (onAmbiguous === 'ask') {
        expect(row).toMatchObject({
          candidateTargetIds: [own],
          matchedBy: 'Name',
          candidateOrigins: { [own]: { isFromHistory: false, isWrittenForOther: true, matchedBy: 'Name' } },
        });
      }
    }
  });

  it('is not overwritten without a review either', async () => {
    const { world, own } = await replaced();
    const next = { ...buildWorld(0), source: world.source, target: world.target, idMap: world.idMap };
    const controller = await createController(next, recipeFor());
    await controller.extract();
    await controller.load();
    expect(industry(world, own)).toBe('Energy');
  });

  it.each(['oldest', 'mostRecentlyModified'] as const)('is a question too when %s picks it out of several', async (onAmbiguous) => {
    const { world, own } = await replaced();
    const [other] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Theirs' }]);
    Object.assign(world.target.table('Account').get(own)!, {
      CreatedDate: '2001-01-01T00:00:00.000+0000',
      LastModifiedDate: '2099-01-01T00:00:00.000+0000',
    });
    expect((await migrate(world, { onAmbiguous })).previews).toMatchObject([{ needsDecision: 1 }]);
    expect([industry(world, own), industry(world, other)]).toEqual(['Energy', 'Theirs']);
  });

  it.each(['target', 'link'] as const)('is asked about once (%s)', async (kind) => {
    const { world, own, added } = await replaced();
    const second = await migrate(world);
    await second.controller.decide([added], { kind, targetId: own });
    await approveAndLoad(second.controller);
    expect(industry(world, own)).toBe(kind === 'target' ? 'New' : 'Energy');
    expect((await migrate(world)).previews).toMatchObject([{ insert: 0, update: 0, needsDecision: 0 }]);
    expect(industry(world, own)).toBe(kind === 'target' ? 'New' : 'Energy');
  });

  it('stays linked to a record that another one updates in the same migration', async () => {
    const { world, own, added } = await replaced();
    const second = await migrate(world);
    await second.controller.decide([added], { kind: 'link', targetId: own });
    await approveAndLoad(second.controller);
    const earlier = sourceOf(world, 'Other now');
    Object.assign(earlier, { Name: 'Acme 0', Industry: 'Changed' });
    for (const expected of [{ update: 1 }, { update: 0, unchanged: 1 }]) {
      expect((await migrate(world)).previews).toMatchObject([{ insert: 0, needsDecision: 0, link: 1, ...expected }]);
      expect(industry(world, own)).toBe('Changed');
    }
  });

  it('is only written for the one the user chose of two records it was written for, whatever the other one is called now', async () => {
    const { world, own, added } = await replaced();
    const second = await migrate(world);
    await second.controller.decide([added], { kind: 'target', targetId: own });
    await approveAndLoad(second.controller);
    world.target.seed('Account', [{ Name: 'Acme theirs', Industry: 'Theirs' }]);
    sourceOf(world, 'Other now').Name = 'Acme theirs';
    Object.assign(sourceOf(world, 'Acme 0'), { Name: 'Acme moved', Industry: 'Changed' });
    expect((await migrate(world)).previews).toMatchObject([{ insert: 0, update: 1, needsDecision: 1 }]);
    expect(industry(world, own)).toBe('Changed');
  });

  it('is no question once the earlier migration was undone', async () => {
    const { world, own, earlier } = await replaced();
    await earlier.controller.undo();
    expect(world.target.table('Account').has(own)).toBe(false);
    world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Theirs' }]);
    expect((await migrate(world)).previews).toMatchObject([{ update: 1, needsDecision: 0 }]);
  });

  it('is no question once an update of the earlier migration was undone', async () => {
    const world = buildPlain(1);
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Theirs' }]);
    const earlier = await migrate(world);
    sourceOf(world, 'Acme 0').Name = 'Other now';
    world.source.seed('Account', [{ Name: 'Acme 0', Industry: 'New' }]);
    await earlier.controller.undo();
    expect(industry(world, existing)).toBe('Theirs');
    expect((await migrate(world)).previews).toMatchObject([{ update: 1, needsDecision: 0 }]);
  });

  it('is still a question when the other source record was deleted', async () => {
    const { world, own } = await replaced();
    world.source.table('Account').delete(sourceOf(world, 'Other now').Id as string);
    expect((await migrate(world)).previews).toMatchObject([{ needsDecision: 1 }]);
    expect(industry(world, own)).toBe('Energy');
  });

  it.each(['unique', 'externalId'] as const)('is no question when the field is %s', async (property) => {
    const { world } = await replaced();
    world.target.describes.get('Account')!.fields.find(({ name }) => name === 'Name')![property] = true;
    expect((await migrate(world)).previews).toMatchObject([{ update: 1, needsDecision: 0 }]);
  });
});
