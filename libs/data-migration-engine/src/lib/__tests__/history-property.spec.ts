import { to15 } from '../soql';
import type { AmbiguousRule, MatchKey, ObjectSettings } from '../types';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, createController, ledgerRows, SOURCE_ORG, TARGET_ORG } from './world';

const RUNS = 150;
const RULES: AmbiguousRule[] = ['ask', 'skip', 'createNew', 'oldest', 'mostRecentlyModified'];
const BY_NAME: MatchKey = { kind: 'fields', fields: ['Name'] };
const BY_HISTORY: MatchKey = { kind: 'previousRun' };
/** Few names, so that records often take over the name of another */
const NAMES = ['Acme A', 'Acme B', 'Acme C', 'Acme D'];

function createRandom(seed: number) {
  let state = seed + 1;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (odds: number) => next() < odds, pick: <T>(items: T[]) => items[Math.floor(next() * items.length)] };
}

/** Records are renamed, swapped, added, deleted and hidden between migrations with any rule */
async function live(seed: number) {
  const random = createRandom(seed);
  const world = buildWorld(0);
  const { source, target, idMap } = world;
  const accounts = () => source.rows('Account').filter(({ Name }) => NAMES.includes(Name));
  const add = () => source.seed('Account', [{ Name: random.pick(NAMES), Industry: `I${Math.floor(random.pick([1, 2, 3, 4, 5]))}` }]);
  const hiddenIds = new Set<string>();
  target.isHidden = (_, { Id }) => hiddenIds.has(Id);
  const earlier: { undo: () => Promise<unknown> }[] = [];
  add();
  add();

  const migrate = async (settings: Partial<ObjectSettings>, sourceIds: string[], decides: boolean) => {
    const next: World = { ...buildWorld(0), source, target, idMap };
    const where = `Id IN (${sourceIds.map((id) => `'${id}'`).join(', ')})`;
    const controller = await createController(
      next,
      buildRecipe({
        roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where }, children: [] }],
        objects: { Account: { writeMode: 'upsert', ...settings } },
      }),
    );
    await controller.extract();
    const history = new Map((await idMap.getEntries(SOURCE_ORG, TARGET_ORG, sourceIds)).map((entry, i) => [sourceIds[i], entry]));
    const before = new Map(target.rows('Account').map((record) => [record.Id as string, JSON.stringify(record)]));
    const owners = await idMap.getSources(SOURCE_ORG, TARGET_ORG, Array.from(before.keys()));
    if (decides) {
      await controller.preview();
      const open = ledgerRows(next, 'Account').filter(({ state }) => state === 'needsDecision');
      for (const { sourceId, candidateTargetIds = [] } of open) {
        if (candidateTargetIds.length && random.chance(0.7)) {
          // Refused when another record was pointed at the same one just before
          const decision = { kind: random.pick(['target', 'link'] as const), targetId: random.pick(candidateTargetIds) };
          await controller.decide([sourceId], decision).catch(() => undefined);
        }
      }
    }
    await approveAndLoad(controller);
    earlier.push(controller);

    const rows = ledgerRows(next, 'Account');
    const written = rows.filter(({ state }) => state === 'updated' || state === 'created');
    expect(new Set(written.map(({ targetId }) => targetId)).size, 'two records wrote one').toBe(written.length);
    target.rows('Account').forEach((record) => {
      if (before.has(record.Id) && before.get(record.Id) !== JSON.stringify(record)) {
        expect(
          written.map(({ targetId }) => targetId),
          'changed without saying so',
        ).toContain(record.Id);
      }
    });
    rows
      .filter(({ decision }) => !decision)
      .forEach(({ sourceId, state, targetId }) => {
        const own = history.get(sourceId);
        // One that is only a match, after a choice was undone for example, does not make the record its own
        const ownExists = !!own && (own.isWritten || own.isLinked) && before.has(own.targetId);
        if (state === 'created' && ownExists) {
          const isTaken = rows.some((row) => row.sourceId !== sourceId && row.targetId === own.targetId);
          expect(isTaken, `${sourceId} was inserted again`).toBe(true);
        }
        if (state === 'updated') {
          const others = owners.filter((owner) => owner.targetId === targetId && to15(owner.sourceId) !== to15(sourceId));
          const isOwn = !!own && own.targetId === targetId;
          expect(ownExists && !isOwn, `${sourceId} was written to another record than before`).toBe(false);
          expect(!isOwn && others.some(({ isWritten }) => isWritten), `${sourceId} overwrote the record of another`).toBe(false);
          expect(
            !isOwn && others.some((owner) => !owner.isLinked && sourceIds.includes(owner.sourceId)),
            `${sourceId} took the record of another in this migration`,
          ).toBe(false);
        }
      });
    return rows;
  };

  for (let step = 0; step < 6; step++) {
    const sources = accounts();
    const [first, second] = [random.pick(sources), random.pick(sources)];
    if (random.chance(0.5)) {
      [first.Name, second.Name] = [second.Name, first.Name];
    }
    if (random.chance(0.4)) {
      random.pick(sources).Name = random.pick(NAMES);
    }
    if (random.chance(0.4)) {
      random.pick(sources).Industry = `S${step}`;
    }
    if (random.chance(0.4)) {
      add();
    }
    if (random.chance(0.15) && sources.length > 2) {
      source.table('Account').delete(first.Id);
    }
    if (random.chance(0.25)) {
      target.seed('Account', [{ Name: random.pick(NAMES), Industry: 'Stranger' }]);
    }
    if (random.chance(0.15) && earlier.length) {
      hiddenIds.clear();
      await random.pick(earlier).undo();
    }
    hiddenIds.clear();
    target.canViewAllData = true;
    if (random.chance(0.25) && target.rows('Account').length) {
      target.canViewAllData = false;
      hiddenIds.add(random.pick(target.rows('Account')).Id);
    }
    const all = accounts().map(({ Id }) => Id as string);
    const selected = all.filter(() => random.chance(0.7));
    const settings = {
      onAmbiguous: random.pick(RULES),
      matchKeys: random.pick([
        [BY_NAME, BY_HISTORY],
        [BY_HISTORY, BY_NAME],
      ]),
    };
    const sourceIds = selected.length ? selected : all;
    const settled = (await migrate(settings, sourceIds, random.chance(0.5)))
      .filter(({ state, decision }) => !decision && ['created', 'updated', 'unchanged'].includes(state))
      .map(({ sourceId }) => sourceId);
    // One that was left open can become clear, because the record with its name was renamed since
    const again = (await migrate(settings, sourceIds, false)).filter(({ sourceId }) => settled.includes(sourceId));
    expect(
      again.filter(({ state }) => state !== 'unchanged').map(({ sourceId, state }) => `${sourceId} ${state}`),
      'not left alone by the second run',
    ).toEqual([]);
  }
}

describe('the history of earlier migrations against names that move', () => {
  it.each(Array.from({ length: RUNS }, (_, seed) => seed))('keeps every record its own (seed %i)', async (seed) => {
    await live(seed);
  });
});
