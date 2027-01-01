import type { MigrationController } from '../controller';
import { parseServerDate } from '../server-clock';
import { FakeNetworkError } from './fake-org';
import { startVirtualTime } from './virtual-time';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, createController } from './world';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const RUNS = 100;
const MAX_STARTS = 40;
const OBJECTS = ['Account', 'Contact', 'Case', 'Detail__c'];
const OFFSETS = [0, 30 * SECOND, -30 * SECOND, HOUR, -HOUR, 72 * HOUR, -72 * HOUR];

/** The same numbers for the same seed, so a failure can be repeated */
function createRandom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  return { chance: (probability: number) => next() < probability, pick: <T>(items: T[]) => items[Math.floor(next() * items.length)] };
}

async function run(seed: number) {
  const random = createRandom(seed);
  const world: World = buildWorld(4);
  const { target } = world;
  const time = startVirtualTime(world);
  try {
    target.clockOffsetMs = random.pick(OFFSETS);
    target.hasServerTime = random.chance(0.6);
    const recipe = buildRecipe({
      options: { batchSize: random.pick([2, 5]), bulkBatchSize: 5, bulkThreshold: random.chance(0.5) ? 1 : 1000 } as never,
    });
    const timing = { lostRequestMs: 10 * MINUTE, lostRequestPollMs: 15 * SECOND, bulkTimeoutMs: HOUR, bulkPollMs: 2 * SECOND };
    const open = () => createController(world, recipe, timing);
    let controller: MigrationController = await open();
    await controller.extract();

    let failuresLeft = 6;
    let isLate = false;
    const fail = (probability: number) => {
      if (!isLate && failuresLeft > 0 && random.chance(probability)) {
        failuresLeft--;
        throw new FakeNetworkError('socket hang up');
      }
    };
    target.beforeWrite = () => {
      if (isLate) {
        return;
      }
      time.pass(random.pick([0, 2, 40]) * SECOND);
      if (random.chance(0.1)) {
        time.moveDeviceClock(random.pick(OFFSETS));
      }
      fail(0.1);
    };
    target.afterWrite = (op, sobject) => {
      // A roll-up changes the parents, whatever is done to a child
      if (sobject !== 'Account') {
        target.rows('Account').forEach((record) => (record.LastModifiedDate = time.serverNow()));
      }
      if (isLate) {
        return;
      }
      time.pass(random.pick([0, 2, 20]) * SECOND);
      if (!isBulk) {
        fail(0.1);
      }
    };
    // What the Bulk API took is in the job, also when its answer is lost
    let isBulk = false;
    let bulkSavedAt = '';
    const bulkSubmit = target.bulkSubmit.bind(target);
    target.bulkSubmit = async (jobId, csv) => {
      isBulk = true;
      try {
        return await bulkSubmit(jobId, csv);
      } finally {
        isBulk = false;
      }
    };
    target.afterBulkSubmit = () => {
      bulkSavedAt = time.serverNow();
      fail(0.1);
    };
    target.bulkPoll = async () => {
      time.pass(random.pick([0, 10]) * SECOND);
      fail(0.15);
      return { state: 'completed', completedAtServerMs: parseServerDate(bulkSavedAt) };
    };

    // A request can still be on its way when its answer is given up on
    const late: { at: string; arrive: () => Promise<unknown> }[] = [];
    const collections = target.collections.bind(target);
    target.collections = async (op, ...request) => {
      if (op !== 'delete' && failuresLeft > 0 && random.chance(0.1)) {
        failuresLeft--;
        late.push({
          at: new Date(Date.parse(time.serverNow()) + random.pick([1, 4, 8]) * MINUTE).toISOString(),
          arrive: () => collections(op, ...request),
        });
        time.moveDeviceClock(random.pick(OFFSETS));
        throw new FakeNetworkError('socket hang up');
      }
      return collections(op, ...request);
    };
    /** Stores what has arrived by now, with the time it had when it did */
    const arriveLate = async () => {
      while (late.length && late[0].at <= time.serverNow()) {
        const deviceNow = Date.now();
        const [{ at, arrive }] = late.splice(0, 1);
        vi.setSystemTime(deviceNow - (Date.parse(time.serverNow()) - Date.parse(at)));
        isLate = true;
        await arrive();
        isLate = false;
        vi.setSystemTime(deviceNow);
      }
    };
    const queryPages = target.queryPages.bind(target);
    target.queryPages = async (...request) => {
      await arriveLate();
      return queryPages(...request);
    };

    const between = async () => {
      time.pass(random.pick([0, 1, 90]) * MINUTE);
      if (random.chance(0.3)) {
        time.moveDeviceClock(random.pick(OFFSETS));
      }
      if (random.chance(0.5)) {
        time.reload();
        controller = await open();
      }
    };
    const untilDone = async (start: () => Promise<unknown>, onStopped: () => Promise<void>) => {
      for (let i = 0; i < MAX_STARTS; i++) {
        try {
          await start();
          return;
        } catch {
          await onStopped();
        }
      }
      throw new Error('This never ends');
    };

    const edited = new Set<string>();
    const edit = async () => {
      time.pass(20 * MINUTE);
      await arriveLate();
      const created = Array.from(world.ledger.records.values()).filter(
        ({ state, sobject, targetId }) => state === 'created' && targetId && target.table(sobject).has(targetId),
      );
      if (created.length && random.chance(0.6)) {
        const { sobject, targetId } = random.pick(created);
        target.table(sobject).get(targetId as string)!.LastModifiedDate = time.serverNow();
        edited.add(targetId as string);
      }
      time.pass(20 * MINUTE);
    };
    const editWhenStopped = async () => {
      await edit();
      await between();
    };

    await untilDone(() => approveAndLoad(controller), editWhenStopped);
    const lost = Array.from(world.ledger.records.values()).filter(({ state }) => state === 'unknown');
    await controller.acceptSuggestedTargets(lost.map(({ sourceId }) => sourceId)).catch(() => 0);
    if (random.chance(0.5)) {
      await untilDone(() => approveAndLoad(controller), editWhenStopped);
    }
    OBJECTS.forEach((sobject) =>
      expect(target.rows(sobject).length, `duplicates of ${sobject}`).toBeLessThanOrEqual(world.source.rows(sobject).length),
    );

    time.pass(10 * MINUTE);
    await arriveLate();
    await edit();
    await between();
    failuresLeft = 4;
    await untilDone(() => controller.undo(), editWhenStopped);

    const rows = Array.from(world.ledger.records.values());
    const reported = rows
      .filter(({ error, state }) => state === 'undoFailed' && error?.code === 'CHANGED_SINCE')
      .map(({ targetId }) => targetId);
    edited.forEach((targetId) => {
      expect(
        OBJECTS.some((sobject) => target.table(sobject).has(targetId)),
        'an edited record was deleted',
      ).toBe(true);
      expect(reported, 'an edited record was not listed').toContain(targetId);
    });
    if (target.hasServerTime) {
      expect(new Set(reported), 'an untouched record was taken for edited').toEqual(edited);
    }
  } finally {
    time.stop();
  }
}

describe('a load and its undo, whatever the clocks do', () => {
  it.each(Array.from({ length: RUNS }, (_, i) => i + 1))('makes no duplicates and keeps what was edited (seed %i)', (seed) => run(seed));
});
