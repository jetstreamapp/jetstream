import type { MigrationController } from '../controller';
import { parseServerDate } from '../server-clock';
import type { MigrationRecipe, ObjectSettings } from '../types';
import { FakeNetworkError } from './fake-org';
import { startVirtualTime } from './virtual-time';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, byName, createController, ledgerRows } from './world';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const TIMING = { lostRequestMs: 10 * MINUTE, lostRequestPollMs: 15 * SECOND, bulkTimeoutMs: HOUR };

const accountsOnly = (options: Partial<MigrationRecipe['options']> = {}, Account: Partial<ObjectSettings> = {}) =>
  buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account },
    options: options as MigrationRecipe['options'],
  });

describe('dates of the org on a device whose clock is off', () => {
  let world: World;
  let time: ReturnType<typeof startVirtualTime>;

  beforeEach(() => {
    world = buildWorld();
    time = startVirtualTime(world);
  });
  afterEach(() => time.stop());

  async function open(recipe?: MigrationRecipe) {
    const controller = await createController(world, recipe, TIMING);
    if (!ledgerRows(world, 'Account').length) {
      await controller.extract();
    }
    return controller;
  }

  function buildFlat() {
    world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
  }

  const edit = (name: string) => {
    byName(world.target, 'Account', 'Name', name).LastModifiedDate = time.serverNow();
  };

  const rollUpAccounts = () => {
    world.target.afterWrite = (op, sobject) => {
      if (op === 'delete' && sobject !== 'Account') {
        world.target.rows('Account').forEach((record) => (record.LastModifiedDate = time.serverNow()));
      }
    };
  };

  /** An undo that stops after its first delete */
  async function interruptUndo(controller: MigrationController) {
    const { beforeWrite } = world.target;
    let deletes = 0;
    world.target.beforeWrite = (op) => {
      if (op === 'delete' && ++deletes === 2) {
        throw new FakeNetworkError('socket hang up');
      }
    };
    await expect(controller.undo()).rejects.toThrow('socket hang up');
    world.target.beforeWrite = beforeWrite;
  }

  it.each([-30 * SECOND, 30 * SECOND, -HOUR, HOUR])(
    'lets undo delete parents it touched itself, with %i ms between the clocks',
    async (offset) => {
      world.target.clockOffsetMs = offset;
      const controller = await open();
      await controller.load();
      time.pass(2 * HOUR);
      rollUpAccounts();
      await controller.undo();
      expect(world.target.rows('Account')).toHaveLength(0);
      expect(world.ledger.run.phase).toBe('undone');
    },
  );

  it.each([-HOUR, HOUR])('does not take an edit between undo attempts for its own (%i ms)', async (offset) => {
    world.target.clockOffsetMs = offset;
    await (await open()).load();
    time.pass(5 * HOUR);
    rollUpAccounts();
    await interruptUndo(await open());
    time.reload();
    time.pass(HOUR);
    await interruptUndo(await open());
    time.reload();
    time.pass(HOUR);
    edit('Acme 0');
    time.pass(HOUR);
    const controller = await open();
    expect(await controller.previewUndo()).toMatchObject({ editedSince: 1 });
    await controller.undo();
    expect(world.target.rows('Account').map(({ Name }) => Name)).toContain('Acme 0');
  });

  it.each([true, false])('uses the end of a Bulk batch that was left while it ran (server time available: %s)', async (hasServerTime) => {
    buildFlat();
    world.target.clockOffsetMs = -30 * SECOND;
    world.target.hasServerTime = hasServerTime;
    let completedAt = '';
    const poll = vi.spyOn(world.target, 'bulkPoll').mockImplementation(async () => {
      completedAt = time.serverNow();
      throw Object.assign(new Error('Unavailable'), { status: 503 });
    });
    const recipe = accountsOnly({ bulkThreshold: 1 });
    await expect(approveAndLoad(await open(recipe))).rejects.toThrow('could not be read');
    time.reload();
    time.pass(40 * MINUTE);
    edit('Acme 0');
    time.pass(20 * MINUTE);
    poll.mockImplementation(async () => ({ state: 'completed', completedAtServerMs: parseServerDate(completedAt) }));
    const controller = await open(recipe);
    await controller.load();
    expect(await controller.previewUndo()).toMatchObject({ deletes: 3, editedSince: 1 });
  });

  it.each([true, false])('does not take an edit for part of a lost insert (server time available: %s)', async (hasServerTime) => {
    buildFlat();
    world.target.hasServerTime = hasServerTime;
    world.target.clockOffsetMs = 30 * SECOND;
    const controller = await open(accountsOnly());
    world.target.afterWrite = () => {
      world.target.afterWrite = () => undefined;
      throw new FakeNetworkError('socket hang up');
    };
    await approveAndLoad(controller);
    await controller.acceptSuggestedTargets(ledgerRows(world, 'Account').map(({ sourceId }) => sourceId));
    time.pass(8 * MINUTE);
    edit('Acme 0');
    time.pass(HOUR);
    await controller.undo();
    expect(world.target.rows('Account').map(({ Name }) => Name)).toContain('Acme 0');
  });

  it.each([true, false])('does not call records of a long first batch edited (server time available: %s)', async (hasServerTime) => {
    buildFlat();
    world.target.hasServerTime = hasServerTime;
    world.target.clockOffsetMs = 2 * MINUTE;
    const controller = await open(accountsOnly());
    world.target.afterWrite = () => time.pass(6 * MINUTE);
    await approveAndLoad(controller);
    expect(await controller.previewUndo()).toMatchObject({ deletes: 3, editedSince: 0 });
  });

  it.each([
    ['insert', true],
    ['insert', false],
    ['update', true],
    ['update', false],
  ])('waits for a lost %s in full when the clock of the device jumps ahead (server time available: %s)', async (op, hasServerTime) => {
    buildFlat();
    world.target.hasServerTime = hasServerTime;
    if (op === 'update') {
      world.target.seed(
        'Account',
        world.source.rows('Account').map(({ Name }) => ({ Name, Industry: 'Old' })),
      );
    }
    const recipe = accountsOnly({}, { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] });
    const controller = await open(recipe);
    const write = world.target.collections.bind(world.target);
    let arrivesAt = Infinity;
    let arrive = async () => undefined as unknown;
    let calls = 0;
    vi.spyOn(world.target, 'collections').mockImplementation(async (...request) => {
      if (++calls > 1) {
        return write(...request);
      }
      // Still on its way: it is saved five minutes later
      arrivesAt = performance.now() + 5 * MINUTE;
      arrive = () => write(...request);
      time.moveDeviceClock(HOUR);
      throw new FakeNetworkError('socket hang up');
    });
    const queryPages = world.target.queryPages.bind(world.target);
    vi.spyOn(world.target, 'queryPages').mockImplementation(async (...request) => {
      if (performance.now() >= arrivesAt) {
        arrivesAt = Infinity;
        await arrive();
      }
      return queryPages(...request);
    });
    await approveAndLoad(controller);
    expect(calls).toBe(1);
    expect(world.target.rows('Account').filter(({ Name }) => Name.startsWith('Acme'))).toHaveLength(3);
  });

  it.each(['pass', 'sleep'])('waits from the start of the request when storing it before took long (%s)', async (kind) => {
    buildFlat();
    const controller = await open(accountsOnly());
    const commitBatch = world.ledger.commitBatch.bind(world.ledger);
    let hasSlept = false;
    vi.spyOn(world.ledger, 'commitBatch').mockImplementation(async (batch, changes) => {
      await commitBatch(batch, changes);
      if (!hasSlept) {
        hasSlept = true;
        if (kind === 'pass') {
          time.pass(30 * MINUTE);
        } else {
          // The clock of the page stands still while the device is asleep
          vi.setSystemTime(Date.now() + 30 * MINUTE);
        }
      }
    });
    const write = world.target.collections.bind(world.target);
    let arrivesAt = Infinity;
    let arrive: () => Promise<unknown> = async () => undefined;
    let calls = 0;
    vi.spyOn(world.target, 'collections').mockImplementation(async (...request) => {
      if (++calls > 1) {
        return write(...request);
      }
      arrivesAt = Date.now() + 5 * MINUTE;
      arrive = () => write(...request);
      throw new FakeNetworkError('socket hang up');
    });
    const queryPages = world.target.queryPages.bind(world.target);
    vi.spyOn(world.target, 'queryPages').mockImplementation(async (...request) => {
      if (Date.now() >= arrivesAt) {
        arrivesAt = Infinity;
        await arrive();
      }
      return queryPages(...request);
    });
    await approveAndLoad(controller);
    expect(calls).toBe(1);
    expect(world.target.rows('Account')).toHaveLength(3);
  });

  it('asks for the time again after a while, and at each start', async () => {
    const controller = await open(accountsOnly({ canary: true, batchSize: 1 }));
    const serverTime = vi.spyOn(world.target, 'serverTime');
    const callsAfter = async (action: () => Promise<unknown>) => {
      serverTime.mockClear();
      await action();
      return serverTime.mock.calls.length;
    };
    expect(await callsAfter(() => expect(approveAndLoad(controller)).rejects.toThrow('first batch'))).toBe(1);
    world.target.afterWrite = () => time.pass(6 * MINUTE);
    expect(await callsAfter(() => controller.load())).toBeGreaterThanOrEqual(3);
    world.target.afterWrite = () => undefined;
    expect(await callsAfter(() => controller.retry())).toBe(1);
    expect(await callsAfter(() => controller.undo())).toBe(1);
  });

  describe('an edit made while the load is paused', () => {
    /** Pauses after the accounts, which the children touch when the load goes on */
    async function paused(recipe?: MigrationRecipe) {
      const controller = await open(recipe);
      world.target.afterWrite = (op, sobject) => {
        if (sobject === 'Account') {
          controller.pause();
        } else if (op === 'insert') {
          world.target.rows('Account').forEach((record) => (record.LastModifiedDate = time.serverNow()));
        }
      };
      await expect(controller.load()).rejects.toThrow();
      return controller;
    }

    it.each(['me', 'a colleague'])('is kept by undo although the load touched the record again (%s)', async (who) => {
      await paused();
      expect(world.target.rows('Account')).toHaveLength(3);
      // A colleague is told apart by name, also right after the last write
      time.pass(who === 'me' ? HOUR : MINUTE);
      edit('Acme 2');
      if (who !== 'me') {
        byName(world.target, 'Account', 'Name', 'Acme 2').LastModifiedById = '005tgt000000099AAA';
      }
      time.reload();
      time.pass(MINUTE);
      const controller = await open();
      world.target.afterWrite = (op, sobject) => {
        if (op === 'insert' && sobject !== 'Account') {
          world.target
            .rows('Account')
            .forEach((record) =>
              Object.assign(record, { LastModifiedDate: time.serverNow(), LastModifiedById: world.target.orgInfo.userId }),
            );
        }
      };
      await controller.load();
      expect(ledgerRows(world, 'Account').filter(({ editedAfterInsert }) => editedAfterInsert)).toMatchObject([{ name: 'Acme 2' }]);
      time.pass(HOUR);
      await controller.undo();
      expect(world.target.rows('Account').map(({ Name }) => Name)).toEqual(['Acme 2']);
    });

    it('is found too when it was made while the load was writing other objects', async () => {
      const first = await open();
      const written: string[] = [];
      world.target.afterWrite = (_, sobject) => {
        written.push(sobject);
        time.pass(HOUR);
        if (sobject !== 'Account' && written.filter((name) => name !== 'Account').length === 1) {
          edit('Acme 2');
          time.pass(HOUR);
        } else if (sobject !== 'Account') {
          first.pause();
        }
      };
      await expect(first.load()).rejects.toThrow();
      time.reload();
      const controller = await open();
      world.target.afterWrite = () => undefined;
      await controller.load();
      expect(ledgerRows(world, 'Account').filter(({ editedAfterInsert }) => editedAfterInsert)).toMatchObject([{ name: 'Acme 2' }]);
    });

    it('is looked for with one query per object, not one per record', async () => {
      world.source.seed(
        'Account',
        Array.from({ length: 1500 }, (_, i) => ({ Name: `Acme many ${i}` })),
      );
      await paused();
      time.pass(HOUR);
      const controller = await open();
      world.target.queries = [];
      controller.pause();
      const { beforeWrite } = world.target;
      let queriesBefore: string[] | undefined;
      world.target.beforeWrite = () => {
        queriesBefore ??= [...world.target.queries];
      };
      await controller.load().catch(() => undefined);
      world.target.beforeWrite = beforeWrite;
      expect((queriesBefore ?? []).filter((soql) => soql.includes('LastModifiedDate >='))).toHaveLength(1);
    });
  });
});
