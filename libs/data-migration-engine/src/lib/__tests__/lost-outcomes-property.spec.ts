import type { AmbiguousRule, CollectionResult, LedgerRecord, MatchKey, WriteMode } from '../types';
import { FakeNetworkError } from './fake-org';
import { approveAndLoad, buildRecipe, buildWorld, createController, ledgerRows } from './world';

const RUNS = 300;
const STEPS = 10;
const NAMES = ['Acme 0', 'Acme 1', 'Acme 2'];
const BY_NAME: MatchKey = { kind: 'fields', fields: ['Name'] };
const REFUSED: CollectionResult = { id: null, success: false, errors: [{ code: 'FIELD_CUSTOM_VALIDATION_EXCEPTION', message: 'No' }] };
/** `dropped` never arrives, which looks the same as `lost` */
type Fault = 'lost' | 'dropped' | 'noResult' | 'refused' | null;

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

/** Requests are lost or refused, records are hidden, and the user decides and changes their mind, in any order */
async function live(seed: number) {
  const random = createRandom(seed);
  const world = buildWorld(NAMES.length);
  const { source, target, ledger } = world;
  source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
  const addStranger = () => target.seed('Account', [{ Name: random.pick(NAMES), Industry: 'Stranger' }]);
  if (random.chance(0.6)) {
    addStranger();
  }
  const recipe = buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: {
      Account: {
        writeMode: random.pick<WriteMode>(['create', 'upsert', 'upsert']),
        matchKeys: [BY_NAME],
        onAmbiguous: random.pick<AmbiguousRule>(['ask', 'ask', 'createNew']),
      },
    },
  });

  let fault: Fault = null;
  /** What the requests of the run created, and whose response was lost */
  const createdIds = new Set<string>();
  const lostNames = new Set<string>();
  const collections = target.collections.bind(target);
  target.collections = async (op, sobject, records) => {
    const known = new Set(target.rows('Account').map(({ Id }) => Id));
    const names = records.map(({ Id, Name }) => Name ?? target.table(sobject).get(Id)?.Name);
    const current = op === 'delete' ? null : fault;
    fault = op === 'delete' ? fault : null;
    if (current === 'refused') {
      return records.map(() => REFUSED);
    }
    if (current === 'dropped') {
      names.forEach((name) => lostNames.add(name));
      throw new FakeNetworkError('socket hang up');
    }
    const results = await collections(op, sobject, records);
    target.rows('Account').forEach(({ Id }) => !known.has(Id) && createdIds.add(Id));
    if (current) {
      names.forEach((name) => lostNames.add(name));
    }
    if (current === 'lost') {
      throw new FakeNetworkError('socket hang up');
    }
    return current === 'noResult' ? [] : results;
  };

  let controller = await createController(world, recipe);
  await controller.extract();
  const log: string[] = [];
  /** A choice that is refused changes nothing, which is fine here */
  const attempt = async (name: string, action: () => Promise<unknown>) => {
    const outcome = await action().then(
      () => 'ok',
      (ex) => (ex as Error).message,
    );
    log.push(`${name}: ${outcome} [${ledgerRows(world).map(({ state }) => state)}]`);
  };
  const getTargetId = (candidates: string[] = []) => random.pick([...candidates, ...target.rows('Account').map(({ Id }) => Id as string)]);
  const steps: Record<string, () => Promise<unknown>> = {
    load: () => {
      fault = random.pick<Fault>(['lost', 'lost', 'dropped', 'noResult', 'refused', null]);
      return attempt(`load ${fault}`, () => approveAndLoad(controller));
    },
    decide: async () => {
      const open = ledgerRows(world).filter(({ state }) => ['needsDecision', 'unknown', 'undoFailed'].includes(state));
      if (!open.length) {
        return;
      }
      const { sourceId, candidateTargetIds } = random.pick(open);
      const kind = random.pick(['skip', 'create', 'target', 'link', 'accept'] as const);
      await attempt(`${kind} ${sourceId}`, async () => {
        if (kind === 'accept') {
          await controller.acceptSuggestedTargets([sourceId]);
        } else if (kind === 'skip' || kind === 'create') {
          await controller.decide([sourceId], { kind });
        } else {
          await controller.decide([sourceId], { kind, targetId: getTargetId(candidateTargetIds) });
        }
      });
    },
    chooseAgain: async () => {
      const { lost, open } = await controller.getOwnDecisions();
      const rows = [...lost.rows, ...open.rows];
      if (rows.length) {
        const { sourceId } = random.pick(rows);
        await attempt(`again ${sourceId}`, () => controller.chooseAgain([sourceId]));
      }
    },
    see: async () => {
      const hiddenIds = new Set(target.rows('Account').flatMap(({ Id }) => (random.chance(0.4) ? [Id] : [])));
      target.canViewAllData = random.chance(0.5);
      target.isHidden = (_, { Id }) => !target.canViewAllData && hiddenIds.has(Id);
    },
    reopen: async () => {
      controller = await createController(world, recipe);
    },
    undo: () => attempt('undo', () => controller.undo()),
  };
  const names = ['load', 'load', 'load', 'decide', 'decide', 'decide', 'decide', 'chooseAgain', 'chooseAgain', 'see', 'reopen'];
  for (let step = 0; step < STEPS; step++) {
    await steps[random.pick(step > STEPS / 2 && random.chance(0.15) ? ['undo'] : names)]();
  }
  fault = null;
  target.isHidden = () => false;
  target.canViewAllData = true;
  await attempt('undo', () => controller.undo());

  const { lost } = await controller.getOwnDecisions();
  const details = `seed ${seed}\n${log.join('\n')}`;
  expect(ledger.run.skippedOutcomes ?? 0, `the stored count is off, ${details}`).toBe(lost.count);
  const plan = await controller.previewUndo();
  expect(plan.skippedOutcomes.count, `the plan is off, ${details}`).toBe(lost.count);
  lost.rows.forEach(({ name }) => expect(lostNames.has(name), `${name} was never lost, ${details}`).toBe(true));
  const isListed = ({ sourceId, state }: LedgerRecord) => state === 'unknown' || lost.rows.some((row) => row.sourceId === sourceId);
  /** Undo could not take it back and said so, also when the user then chose to leave it */
  const isKnown = ({ state }: LedgerRecord) => state === 'undoFailed' || state === 'skipped';
  target.rows('Account').forEach(({ Id, Name, Industry }) => {
    const rows = ledgerRows(world);
    if (createdIds.has(Id)) {
      const row = rows.find(({ name }) => name === Name)!;
      const isSaid = isListed(row) || (row.targetId === Id && isKnown(row));
      expect(isSaid, `${Id} (${Name}, ${row.state}) is left without a word, ${details}`).toBe(true);
    } else if (Industry !== 'Stranger') {
      const isSaid = rows.some((row) => row.targetId === Id && (isListed(row) || isKnown(row)));
      expect(isSaid, `${Id} (${Name}) keeps what the run changed without a word, ${details}`).toBe(true);
    }
  });
}

describe('records whose request was lost', () => {
  it.each(Array.from({ length: RUNS }, (_, seed) => seed))('are deleted by undo, or counted and listed (seed %i)', live);
});
