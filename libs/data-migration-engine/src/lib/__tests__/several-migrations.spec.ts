import { MemoryIdMapStore } from '../adapters/memory-adapters';
import type { MigrationController } from '../controller';
import type { LoggedKind, MatchKey, ObjectSettings, RecordDecision } from '../types';
import { getHistoryKey, planHistoryPut, type StoredWrite } from '../write-log';
import { FakeNetworkError } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, confirmNewRecords, createController, ledgerRows, SOURCE_ORG, TARGET_ORG } from './world';

const NAME: MatchKey = { kind: 'fields', fields: ['Name'] };
const HISTORY: MatchKey = { kind: 'previousRun' };
const ALWAYS_INSERT: Partial<ObjectSettings> = { writeMode: 'create', matchKeys: [] };
const SOMEBODY = '005tgt000000099AAA';

interface Run {
  world: World;
  controller: MigrationController;
}

class DeletableRuns extends MemoryIdMapStore {
  deleted = new Set<string>();

  protected override isRunStored(runId: string) {
    return super.isRunStored(runId) && !this.deleted.has(runId);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 5, 12) });
});

afterEach(() => {
  vi.useRealTimers();
});

const anHourLater = () => vi.setSystemTime(Date.now() + 3_600_000);

const addSource = (world: World, Name: string, Description: string) =>
  world.source.seed('Account', [{ Name, Description, Industry: 'Energy' }])[0];
const addTarget = (world: World, Name: string, Description: string) => world.target.seed('Account', [{ Name, Description }])[0];
const sourceRecord = (world: World, id: string) => world.source.table('Account').get(id)!;
const description = (world: World, id: string) => world.target.table('Account').get(id)?.Description;

function edit(world: World, id: string, values: Record<string, string>) {
  anHourLater();
  Object.assign(world.target.table('Account').get(id)!, {
    ...values,
    LastModifiedById: SOMEBODY,
    LastModifiedDate: new Date().toISOString(),
  });
}

/** A migration of its own, that remembers what the earlier ones did */
async function migrate(
  world: World,
  { where = "Industry = 'Energy'", name = 'Accounts', ...settings }: Partial<ObjectSettings> & { where?: string; name?: string } = {},
): Promise<Run> {
  anHourLater();
  const next = { ...buildWorld(0), source: world.source, target: world.target, idMap: world.idMap };
  const recipe = buildRecipe({
    name,
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where }, children: [] }],
    objects: { Account: { writeMode: 'upsert', matchKeys: [NAME, HISTORY], ...settings } },
  });
  const controller = await createController(next, recipe);
  await controller.extract();
  await confirmNewRecords(controller);
  await approveAndLoad(controller);
  return { world: next, controller };
}

async function undo({ controller }: Run, options: { overwriteChanges?: boolean } = {}) {
  anHourLater();
  const plan = await controller.previewUndo();
  await controller.undo({ confirmed: plan, ...options });
  return plan;
}

const outcomes = ({ world }: Run) => ledgerRows(world, 'Account').map(({ state, error }) => error?.code ?? state);
const targetIds = ({ world }: Run) => ledgerRows(world, 'Account').map(({ targetId }) => targetId);

async function answer(run: Run, getDecision: (candidateIds: string[]) => RecordDecision) {
  for (const { sourceId, candidateTargetIds = [] } of ledgerRows(run.world).filter(({ state }) => state === 'needsDecision')) {
    await run.controller.decide([sourceId], getDecision(candidateTargetIds));
  }
  await approveAndLoad(run.controller);
}

describe('undo of a migration when a later one wrote the same records', () => {
  /** A, then B from the first migration, C from a person, and B again from the second one */
  async function writeTwice() {
    const world = buildWorld(0);
    addSource(world, 'S', 'B');
    const target = addTarget(world, 'S', 'A');
    const first = await migrate(world);
    edit(world, target, { Description: 'C' });
    const second = await migrate(world, { name: 'Second try' });
    expect(description(world, target)).toBe('B');
    return { world, target, first, second };
  }

  it('keeps the record although it has the value of both, and says which one to undo first', async () => {
    const { world, target, first, second } = await writeTwice();
    const plan = await undo(first);
    expect(plan).toMatchObject({ restores: 1, restoresEditedSince: 1, writtenLater: { count: 1, migrations: ['Second try'] } });
    expect(outcomes(first)).toEqual(['WRITTEN_LATER']);
    expect(ledgerRows(first.world)[0].error?.message).toMatch(/^Also written by the migration "Second try" of .+\. Undo that one first\.$/);
    expect(description(world, target)).toBe('B');

    await undo(second);
    expect(outcomes(second)).toEqual(['undone']);
    expect(description(world, target)).toBe('C');
    // Free again, and by now the edit of the person is what keeps it
    await undo(first);
    expect(outcomes(first)).toEqual(['CHANGED_SINCE']);
    expect(description(world, target)).toBe('C');
  });

  it('puts it back anyway when the user asks to undo later changes too', async () => {
    const { world, target, first } = await writeTwice();
    await undo(first, { overwriteChanges: true });
    expect(outcomes(first)).toEqual(['undone']);
    expect(description(world, target)).toBe('A');
  });

  it('is not held up by a migration whose data was deleted', async () => {
    const world = { ...buildWorld(0), idMap: new DeletableRuns() };
    addSource(world, 'S', 'B');
    const target = addTarget(world, 'S', 'A');
    const first = await migrate(world);
    edit(world, target, { Description: 'C' });
    const second = await migrate(world);
    world.idMap.deleted.add((await second.world.ledger.getRun()).id);
    await undo(first);
    expect(outcomes(first)).toEqual(['undone']);
    expect(description(world, target)).toBe('A');
  });

  it('does not bring back a value that was undone', async () => {
    const world = buildWorld(0);
    const source = addSource(world, 'S', 'B');
    const target = addTarget(world, 'S', 'A');
    const first = await migrate(world);
    sourceRecord(world, source).Description = 'A';
    const second = await migrate(world);
    await undo(first);
    expect(outcomes(first)).toEqual(['WRITTEN_LATER']);
    await undo(second);
    expect(description(world, target)).toBe('B');
    await undo(first);
    expect(outcomes(first)).toEqual(['undone']);
    expect(description(world, target)).toBe('A');
  });

  /** The first migration inserts the record and the later ones update it */
  async function insertAndUpdate(updates: number, between?: (world: World, target: string) => void) {
    const world = buildWorld(0);
    const source = addSource(world, 'S', 'one');
    const first = await migrate(world);
    const [target] = targetIds(first) as string[];
    between?.(world, target);
    const later: Run[] = [];
    for (let i = 0; i < updates; i++) {
      sourceRecord(world, source).Description = `update ${i}`;
      later.push(await migrate(world));
    }
    return { world, target, first, later };
  }

  it('deletes an inserted record once every later migration was undone, the latest first', async () => {
    const { world, target, first, later } = await insertAndUpdate(3);
    for (const run of [...later].reverse()) {
      expect(await undo(first)).toMatchObject({ deletes: 1, editedSince: 1, writtenLater: { count: 1 } });
      expect(outcomes(first)).toEqual(['WRITTEN_LATER']);
      await undo(run);
      expect(outcomes(run)).toEqual(['undone']);
    }
    expect(description(world, target)).toBe('one');
    await undo(first);
    expect(outcomes(first)).toEqual(['undone']);
    expect(world.target.rows('Account')).toHaveLength(0);
    expect(world.idMap.map.size).toBe(0);
    expect(world.idMap.log.size).toBe(0);
  });

  it('still keeps an inserted record that somebody edited before the later migration', async () => {
    const { first, later } = await insertAndUpdate(1, (world, target) => edit(world, target, { Industry: 'Edited' }));
    await undo(later[0]);
    await undo(first);
    expect(outcomes(first)).toEqual(['CHANGED_SINCE']);
  });

  it('counts a later migration for an inserted record that was already kept because somebody edited it', async () => {
    const world = buildWorld(0);
    const source = addSource(world, 'S', 'one');
    const first = await migrate(world);
    edit(world, (targetIds(first) as string[])[0], { Phone: '555' });
    await undo(first);
    expect(outcomes(first)).toEqual(['CHANGED_SINCE']);
    sourceRecord(world, source).Description = 'two';
    const second = await migrate(world, { name: 'Second try' });
    const plan = await first.controller.previewUndo();
    expect(plan).toMatchObject({ editedSince: 1, writtenLater: { count: 1, migrations: ['Second try'] } });
    await undo(second);
    expect(await first.controller.previewUndo()).toMatchObject({ editedSince: 1, writtenLater: { count: 0, migrations: [] } });
  });

  it.each(['answered', 'lost'])(
    'still keeps one that somebody edited after the later migration (response of the undo %s)',
    async (response) => {
      const { world, target, first, later } = await insertAndUpdate(1);
      edit(world, target, { Phone: '555' });
      if (response === 'lost') {
        world.target.afterWrite = () => {
          world.target.afterWrite = () => undefined;
          throw new FakeNetworkError('connection reset');
        };
        await expect(undo(later[0])).rejects.toThrow();
      }
      await undo(later[0]);
      expect(outcomes(later[0])).toEqual(['undone']);
      await undo(first);
      expect(outcomes(first)).toEqual(['CHANGED_SINCE']);
      expect(world.target.rows('Account')).toHaveLength(1);
    },
  );

  describe('when the undo of the later one took several attempts', () => {
    type Attempt = 'refused' | 'never sent' | 'response lost';
    async function attempt({ world, ...run }: Run, kind: Attempt) {
      const { target } = world;
      if (kind === 'refused') {
        target.validate = () => ({ code: 'FIELD_CUSTOM_VALIDATION_EXCEPTION', message: 'No' });
      } else if (kind === 'never sent') {
        target.beforeWrite = () => {
          throw new FakeNetworkError('offline');
        };
      } else {
        target.afterWrite = () => {
          throw new FakeNetworkError('connection reset');
        };
      }
      await undo({ world, ...run }).catch(() => undefined);
      target.validate = () => null;
      target.beforeWrite = () => undefined;
      target.afterWrite = () => undefined;
    }

    it.each<Attempt[]>([
      ['refused'],
      ['never sent'],
      ['response lost'],
      ['refused', 'never sent'],
      ['never sent', 'refused', 'response lost'],
    ])('deletes the inserted record when nobody edited it (%s, %s, %s)', async (...attempts) => {
      const { world, first, later } = await insertAndUpdate(1);
      for (const kind of attempts.filter(Boolean)) {
        await attempt(later[0], kind);
      }
      await undo(later[0]);
      expect(outcomes(later[0])).toEqual(['undone']);
      await undo(first);
      expect(outcomes(first)).toEqual(['undone']);
      expect(world.target.rows('Account')).toHaveLength(0);
    });

    // Where the edit comes: before the attempt with that number
    it.each<[number, Attempt[]]>([
      [0, ['refused']],
      [1, ['refused']],
      [0, ['never sent']],
      [1, ['never sent']],
      [0, ['response lost']],
      [1, ['response lost']],
      [1, ['refused', 'never sent']],
      [2, ['refused', 'never sent']],
      [1, ['refused', 'response lost']],
      [2, ['refused', 'response lost']],
      [2, ['never sent', 'refused', 'refused']],
    ])('keeps a record that somebody edited before attempt %s of %s', async (editedBefore, attempts) => {
      const { world, target, first, later } = await insertAndUpdate(1);
      for (const [i, kind] of attempts.entries()) {
        if (i === editedBefore) {
          edit(world, target, { Phone: '555' });
        }
        await attempt(later[0], kind);
      }
      if (editedBefore === attempts.length) {
        edit(world, target, { Phone: '555' });
      }
      await undo(later[0]);
      expect(outcomes(later[0])).toEqual(['undone']);
      expect(await undo(first)).toMatchObject({ deletes: 1, editedSince: 1 });
      expect(outcomes(first)).toEqual(['CHANGED_SINCE']);
      expect(world.target.rows('Account')).toHaveLength(1);
    });
  });

  it('says that the later one left the record as it is, once it cannot be undone any more', async () => {
    const { world, target, first, second } = await writeTwice();
    edit(world, target, { Description: 'D' });
    await undo(second);
    expect(outcomes(second)).toEqual(['CHANGED_SINCE']);
    await undo(first);
    expect(ledgerRows(first.world)[0].error?.message).toContain('Undo that one first');

    await second.controller.decide([ledgerRows(second.world)[0].sourceId], { kind: 'skip' });
    expect((await second.world.ledger.getRun()).phase).toBe('undone');
    expect(await undo(first)).toMatchObject({ restoresEditedSince: 1, writtenLater: { count: 0, migrations: [] } });
    expect(ledgerRows(first.world)[0].error?.message).toMatch(
      /^Also written by the later migration "Second try" of .+, and left as it is when that one was undone\.$/,
    );
    expect(description(world, target)).toBe('D');
    await first.controller.decide([ledgerRows(first.world)[0].sourceId], { kind: 'skip' });
    expect((await first.world.ledger.getRun()).phase).toBe('undone');
  });

  it('can still take back a record the later one left as it is when the user asks for it', async () => {
    const { world, target, first, second } = await writeTwice();
    edit(world, target, { Description: 'D' });
    await undo(second);
    await second.controller.decide([ledgerRows(second.world)[0].sourceId], { kind: 'skip' });
    await undo(first, { overwriteChanges: true });
    expect(outcomes(first)).toEqual(['undone']);
    expect(description(world, target)).toBe('A');
  });
});

describe('what is left of the history after an undo', () => {
  it('is the record of an earlier migration, in whatever order the later ones were undone', async () => {
    const world = buildWorld(0);
    addSource(world, 'S', 'B');
    const [first, second, third] = [
      await migrate(world, ALWAYS_INSERT),
      await migrate(world, ALWAYS_INSERT),
      await migrate(world, ALWAYS_INSERT),
    ];
    await undo(second);
    await undo(third);
    const last = await migrate(world, { matchKeys: [HISTORY] });
    expect(outcomes(last)).toEqual(['unchanged']);
    expect(targetIds(last)).toEqual(targetIds(first));
    expect(world.target.rows('Account')).toHaveLength(1);
  });

  it('still says that a record was written while another migration that wrote it was not undone', async () => {
    const world = buildWorld(0);
    const source = addSource(world, 'S', 'B');
    const target = addTarget(world, 'S', 'A');
    const first = await migrate(world);
    sourceRecord(world, source).Description = 'C';
    await migrate(world);
    await undo(first, { overwriteChanges: true });
    Object.assign(sourceRecord(world, source), { Name: 'Other', Industry: 'None' });
    addSource(world, 'S', 'second');
    const third = await migrate(world);
    expect(outcomes(third)).toEqual(['HISTORY_CONFLICT']);
    expect(description(world, target)).toBe('A');
  });
});

describe('a record that was written for a source record that became another one since', () => {
  it('is not overwritten after that one was linked elsewhere', async () => {
    const world = buildWorld(0);
    const source = addSource(world, 'S', 'one');
    const [written] = targetIds(await migrate(world)) as string[];
    const other = addTarget(world, 'S-old', 'theirs');
    sourceRecord(world, source).Name = 'S-old';
    await answer(await migrate(world), () => ({ kind: 'link', targetId: other }));
    addSource(world, 'S', 'two');
    const third = await migrate(world, { where: "Description = 'two'" });
    expect(outcomes(third)).toEqual(['HISTORY_CONFLICT']);
    expect(description(world, written)).toBe('one');
  });

  it('is not overwritten after that one was inserted again', async () => {
    const world = buildWorld(0);
    addSource(world, 'S', 'one');
    const [written] = targetIds(await migrate(world)) as string[];
    await migrate(world, ALWAYS_INSERT);
    world.target.table('Account').get(written)!.Name = 'S first';
    addSource(world, 'S first', 'two');
    const third = await migrate(world, { where: "Description = 'two'" });
    expect(outcomes(third)).toEqual(['HISTORY_CONFLICT']);
    expect(description(world, written)).toBe('one');
  });
});

describe('what the user chose', () => {
  it.each(['upsert', 'insertIfAbsent', 'useExisting', 'update'] as const)(
    'keeps a record linked when another one has its name (%s)',
    async (writeMode) => {
      const world = buildWorld(0);
      const source = addSource(world, 'Old', 'one');
      const [own] = targetIds(await migrate(world)) as string[];
      sourceRecord(world, source).Name = 'New';
      addTarget(world, 'New', 'theirs');
      await answer(await migrate(world, { writeMode }), () => ({ kind: 'link', targetId: own }));
      for (let i = 0; i < 2; i++) {
        const next = await migrate(world, { writeMode });
        expect(outcomes(next)).toEqual(['linked']);
        expect(targetIds(next)).toEqual([own]);
      }
      expect(world.target.table('Account').get(own)?.Name).toBe('Old');
    },
  );

  it('keeps a record linked that belongs to no other source record', async () => {
    const world = buildWorld(0);
    addSource(world, 'S', 'one');
    const [, second] = [addTarget(world, 'S', 'first'), addTarget(world, 'S', 'second')];
    await answer(await migrate(world), () => ({ kind: 'link', targetId: second }));
    expect(outcomes(await migrate(world))).toEqual(['linked']);
    expect(description(world, second)).toBe('second');
  });

  it('keeps the record that was inserted although one with the same Id exists', async () => {
    const world = buildWorld(0);
    const sources = [addSource(world, 'S', 'one'), addSource(world, 'S', 'two')];
    world.target.table('Account').set(sources[0], { ...sourceRecord(world, sources[0]), Description: 'sandbox' });
    const settings = { matchKeys: [{ kind: 'sameId' } as MatchKey, NAME, HISTORY] };
    world.target.canViewAllData = false;
    world.target.isHidden = (_, { Id }) => Id === sources[0];
    const first = await migrate(world, settings);
    await answer(first, () => ({ kind: 'create' }));
    world.target.isHidden = () => false;
    world.target.canViewAllData = true;
    const second = await migrate(world, settings);
    expect(outcomes(second)).toEqual(['unchanged', 'unchanged']);
    expect(targetIds(second)).toEqual(targetIds(first));
    expect(description(world, sources[0])).toBe('sandbox');
  });

  it('is asked again when the inserted record can no longer be seen', async () => {
    const world = buildWorld(0);
    const source = addSource(world, 'S', 'one');
    world.target.table('Account').set(source, { ...sourceRecord(world, source), Description: 'sandbox' });
    const settings = { matchKeys: [{ kind: 'sameId' } as MatchKey, HISTORY] };
    await world.idMap.put(SOURCE_ORG, TARGET_ORG, [
      { sourceId: source, targetId: '001tgt000000077AAA', sobject: 'Account', isWritten: true, isChosen: true },
    ]);
    world.target.canViewAllData = false;
    expect(outcomes(await migrate(world, settings))).toEqual(['HISTORY_CONFLICT']);
    expect(description(world, source)).toBe('sandbox');
  });

  it('is undone with the migration, so a record of another source record is not taken over later', async () => {
    const world = buildWorld(0);
    const source = addSource(world, 'S', 'one');
    const [written] = targetIds(await migrate(world)) as string[];
    Object.assign(sourceRecord(world, source), { Name: 'Other' });
    addSource(world, 'S', 'two');
    const second = await migrate(world, { where: "Description = 'two'" });
    await answer(second, () => ({ kind: 'target', targetId: written }));
    expect(description(world, written)).toBe('two');
    await undo(second);
    expect(outcomes(await migrate(world, { where: "Description = 'two'" }))).toEqual(['HISTORY_CONFLICT']);
    expect(description(world, written)).toBe('one');
  });
});

describe('two source records that share a target record', () => {
  const answerPair = async (run: Run, useFor: string, others: RecordDecision) => {
    for (const { sourceId } of ledgerRows(run.world).filter(({ state }) => state === 'needsDecision')) {
      const [targetId] = (await run.world.ledger.getRecords([sourceId]))[0]?.candidateTargetIds ?? [];
      await run.controller.decide([sourceId], sourceId === useFor ? { kind: 'target', targetId } : others);
    }
    await approveAndLoad(run.controller);
  };

  it.each([
    ['name, then history', [NAME, HISTORY]],
    ['history, then name', [HISTORY, NAME]],
    ['name only', [NAME]],
    ['only what was written', [NAME, { kind: 'previousRun', writtenOnly: true } as MatchKey]],
  ])('are asked about once when one is used and the other skipped (%s)', async (_, matchKeys) => {
    const world = buildWorld(0);
    const [used, skipped] = [addSource(world, 'S', 'one'), addSource(world, 'S', 'two')];
    const target = addTarget(world, 'S', 'theirs');
    await answerPair(await migrate(world, { matchKeys }), used, { kind: 'skip' });
    expect(description(world, target)).toBe('one');
    for (let i = 0; i < 3; i++) {
      const next = await migrate(world, { matchKeys });
      expect(ledgerRows(next.world).map(({ sourceId, state }) => [sourceId, state])).toEqual([
        [used, 'unchanged'],
        [skipped, 'skipped'],
      ]);
      expect(ledgerRows(next.world)[1].error?.message).toMatch(/^You skipped this record in an earlier migration\. /);
    }
  });

  it('are asked about again when something that matters changed', async () => {
    const world = buildWorld(0);
    const [used, skipped] = [addSource(world, 'S', 'one'), addSource(world, 'S', 'two')];
    addTarget(world, 'S', 'theirs');
    await answerPair(await migrate(world), used, { kind: 'skip' });
    // Other settings
    expect(outcomes(await migrate(world, { matchKeys: [HISTORY, NAME] }))).toEqual(['unchanged', 'SHARED_MATCH']);
    // Another possible match
    sourceRecord(world, skipped).Name = 'T';
    addTarget(world, 'T', 'theirs');
    addTarget(world, 'T', 'theirs');
    expect(outcomes(await migrate(world))).toEqual(['unchanged', 'NEEDS_DECISION']);
  });

  it('can be asked about again by the user, in the review and after the load', async () => {
    const world = buildWorld(0);
    const [used, skipped] = [addSource(world, 'S', 'one'), addSource(world, 'S', 'two')];
    addTarget(world, 'S', 'theirs');
    await answerPair(await migrate(world), used, { kind: 'skip' });
    const next = await migrate(world);
    expect(await next.controller.countSkippedBefore()).toBe(1);
    expect(await next.controller.askSkippedAgain()).toBe(1);
    expect(await next.controller.countSkippedBefore()).toBe(0);
    const [row] = await next.world.ledger.getRecords([skipped]);
    expect(row).toMatchObject({ state: 'needsDecision', candidateTargetIds: [expect.any(String)] });
    expect(row?.error?.message).not.toContain('You skipped');
    await next.controller.decide([skipped], { kind: 'create' });
    await approveAndLoad(next.controller);
    expect(outcomes(next)).toEqual(['unchanged', 'created']);
    expect(outcomes(await migrate(world))).toEqual(['unchanged', 'unchanged']);
  });

  it('are asked about once when neither had a match and only one was inserted', async () => {
    const world = buildWorld(0);
    const [inserted, skipped] = [addSource(world, 'S', 'one'), addSource(world, 'S', 'two')];
    const first = await migrate(world);
    expect(outcomes(first)).toEqual(['DUPLICATE_KEY', 'DUPLICATE_KEY']);
    await first.controller.decide([inserted], { kind: 'create' });
    await first.controller.decide([skipped], { kind: 'skip' });
    await approveAndLoad(first.controller);
    expect(ledgerRows((await migrate(world)).world).map(({ state }) => state)).toEqual(['unchanged', 'skipped']);
  });

  it('are not asked about when the user chose one of them, although the history knows both', async () => {
    const world = buildWorld(0);
    const [owner, other] = [addSource(world, 'S', 'one'), addSource(world, 'Other', 'two')];
    await migrate(world, { where: "Name = 'S'" });
    Object.assign(sourceRecord(world, owner), { Name: 'Renamed' });
    Object.assign(sourceRecord(world, other), { Name: 'S' });
    const second = await migrate(world, { where: "Name = 'S'" });
    await answer(second, ([targetId]) => ({ kind: 'target', targetId }));
    expect(outcomes(second)).toEqual(['updated']);
    // Both remember it now. The one that was chosen keeps it, and the other one is asked about once
    const third = await migrate(world);
    expect(outcomes(third)).toEqual(['SHARED_MATCH', 'unchanged']);
    await answer(third, () => ({ kind: 'skip' }));
    expect(ledgerRows((await migrate(world)).world).map(({ state }) => state)).toEqual(['skipped', 'unchanged']);
  });

  it('lets the one that was skipped last go when both were chosen once', async () => {
    const world = buildWorld(0);
    const [first, second] = [addSource(world, 'S', 'one'), addSource(world, 'S', 'two')];
    addTarget(world, 'S', 'theirs');
    await answerPair(await migrate(world), first, { kind: 'skip' });
    await answerPair(await migrate(world, { where: "Description = 'two'", matchKeys: [HISTORY, NAME] }), second, { kind: 'skip' });
    await answerPair(await migrate(world, { matchKeys: [HISTORY, NAME] }), second, { kind: 'skip' });
    expect(ledgerRows((await migrate(world, { matchKeys: [HISTORY, NAME] })).world).map(({ state }) => state)).toEqual([
      'skipped',
      'unchanged',
    ]);
  });

  const SAME_ID_FIRST: Partial<ObjectSettings> = { matchKeys: [{ kind: 'sameId' }, NAME, HISTORY] };
  const copyToTarget = (world: World, sourceId: string) =>
    world.target.table('Account').set(sourceId, { ...sourceRecord(world, sourceId), Description: 'sandbox' });

  it.each(['createNew', 'ask', 'skip', 'oldest'] as const)('go to the one with the same Id first (%s)', async (onAmbiguous) => {
    const world = buildWorld(0);
    const [sharesName, sameId] = [addSource(world, 'S', 'one'), addSource(world, 'S', 'two')];
    copyToTarget(world, sameId);
    const run = await migrate(world, { ...SAME_ID_FIRST, onAmbiguous });
    const [other, owner] = ledgerRows(run.world);
    expect(owner).toMatchObject({ sourceId: sameId, state: 'updated', targetId: sameId });
    expect(other.sourceId).toBe(sharesName);
    expect(other.state).toBe({ createNew: 'created', ask: 'needsDecision', skip: 'skipped', oldest: 'needsDecision' }[onAmbiguous]);
    expect(description(world, sameId)).toBe('two');
    expect(world.target.rows('Account')).toHaveLength(onAmbiguous === 'createNew' ? 2 : 1);
  });

  it('keep what the user chose although another one has the same Id', async () => {
    const world = buildWorld(0);
    const [chosen, sameId] = [addSource(world, 'Other', 'one'), addSource(world, 'S', 'two')];
    copyToTarget(world, sameId);
    addTarget(world, 'Other', 'x');
    addTarget(world, 'Other', 'y');
    const first = await migrate(world, { ...SAME_ID_FIRST, where: "Description = 'one'" });
    await first.controller.decide([chosen], { kind: 'target', targetId: sameId });
    await approveAndLoad(first.controller);
    const settings = { ...SAME_ID_FIRST, onAmbiguous: 'createNew' as const };
    const second = await migrate(world, settings);
    expect(outcomes(second)).toEqual(['unchanged', 'created']);
    const third = await migrate(world, settings);
    expect(outcomes(third)).toEqual(['unchanged', 'unchanged']);
    expect(targetIds(third)).toEqual(targetIds(second));
  });
});

describe('a write that could not be logged', () => {
  async function failOnce(settings: Partial<ObjectSettings> = {}) {
    const world = buildWorld(0);
    const source = addSource(world, 'S', 'one');
    const target = addTarget(world, 'S', 'theirs');
    const first = await migrate(world);
    sourceRecord(world, source).Description = 'two';
    const spy = vi.spyOn(world.idMap, 'put').mockRejectedValue(new Error('no space'));
    const second = await migrate(world, settings);
    spy.mockRestore();
    return { world, source, target, first, second };
  }
  const kinds = (world: World) => Array.from(world.idMap.log.values()).map(({ runId, kind }) => [runId.slice(0, 3), kind]);

  it('is logged by the next undo, although the history has an entry already', async () => {
    const { world, first, second } = await failOnce();
    expect(kinds(world)).toHaveLength(1);
    await second.controller.previewUndo();
    expect(kinds(world)).toHaveLength(2);
    await undo(first);
    expect(outcomes(first)).toEqual(['WRITTEN_LATER']);
  });

  it('is logged when the migration is opened again', async () => {
    const { world, first, second } = await failOnce();
    await createController(second.world, second.controller.recipe);
    expect((await second.world.ledger.getRun()).isHistoryIncomplete).toBeFalsy();
    await undo(first);
    expect(outcomes(first)).toEqual(['WRITTEN_LATER']);
    expect(kinds(world)).toHaveLength(2);
  });

  it('does not count as later than one that was written since', async () => {
    const { world, source, second } = await failOnce();
    sourceRecord(world, source).Description = 'three';
    const third = await migrate(world);
    await undo(second);
    expect(outcomes(second)).toEqual(['WRITTEN_LATER']);
    await undo(third);
    expect(outcomes(third)).toEqual(['undone']);
  });

  it('counts as later than an earlier migration when its response was lost too', async () => {
    const world = buildWorld(0);
    const source = addSource(world, 'S', 'one');
    const target = addTarget(world, 'S', 'theirs');
    const first = await migrate(world);
    sourceRecord(world, source).Description = 'two';
    const spy = vi.spyOn(world.idMap, 'put').mockRejectedValue(new Error('no space'));
    world.target.afterWrite = () => {
      world.target.afterWrite = () => undefined;
      throw new FakeNetworkError('connection reset');
    };
    const second = await migrate(world);
    spy.mockRestore();
    expect(outcomes(second)).toEqual(['updated']);
    expect(ledgerRows(second.world)[0].batchId).toBeUndefined();
    await second.controller.previewUndo();
    await undo(first);
    expect(outcomes(first)).toEqual(['WRITTEN_LATER']);
    expect(description(world, target)).toBe('two');
  });

  it('does not take the source record back from a record that was inserted since', async () => {
    const { world, second } = await failOnce();
    const third = await migrate(world, ALWAYS_INSERT);
    await second.controller.previewUndo();
    const [entry] = Array.from(world.idMap.map.values());
    expect(entry).toBe(targetIds(third)[0]);
  });
});

describe('the log of writes', () => {
  const run = { id: 'new', name: 'New' };
  const stored = (runId: string, kind: LoggedKind, order: number): StoredWrite => ({
    sourceId: 's1',
    targetId: 't1',
    sobject: 'Account',
    runId,
    kind,
    order,
    key: `a|b|s1|t1|${runId}`,
    pair: 'a|b',
    sourceKey: getHistoryKey('s1'),
    targetKey: 't1',
  });
  const put = (log: StoredWrite[], kind: LoggedKind, isRunStored = (_runId: string) => true) =>
    planHistoryPut(
      [{ sourceId: 's1', targetId: 't1', sobject: 'Account', kind }],
      { pair: 'a|b', entries: [{ targetId: 't1', isWritten: true }], log },
      run,
      isRunStored,
    );

  it('does not grow when nothing changed', async () => {
    const world = buildWorld(3);
    await migrate(world);
    const before = Array.from(world.idMap.log.entries());
    expect(before).toHaveLength(3);
    expect(outcomes(await migrate(world))).toEqual(['unchanged', 'unchanged', 'unchanged']);
    expect(Array.from(world.idMap.log.entries())).toEqual(before);
  });

  it('keeps one row for all migrations whose data was deleted', () => {
    const log = [stored('', 'matched', 0), stored('gone1', 'inserted', 1), stored('gone2', 'updated', 2), stored('kept', 'updated', 3)];
    const changes = put(log, 'updated', (runId) => runId === 'kept');
    expect(changes.deletedKeys.sort()).toEqual(['a|b|s1|t1|gone1', 'a|b|s1|t1|gone2']);
    expect(changes.put.map(({ runId, kind, order }) => [runId, kind, order])).toEqual([
      ['', 'inserted', 2],
      ['new', 'updated', 4],
    ]);
  });

  it('does not call a write later because its outcome was stored twice', () => {
    const changes = put([stored('new', 'inserted', 1), stored('other', 'updated', 2)], 'inserted');
    expect(changes.put.map(({ order, kind }) => [order, kind])).toEqual([[1, 'inserted']]);
  });

  it('adopts an entry from before there was one', () => {
    expect(put([], 'linked').put.map(({ runId, kind }) => [runId, kind])).toEqual([
      ['', 'updated'],
      ['new', 'linked'],
    ]);
  });
});
