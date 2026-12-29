import type { MigrationRecipe, ObjectSettings } from '../types';
import { getUndoCounts } from '../undo';
import type { FakeOrg } from './fake-org';
import { FakeNetworkError } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, byName, createController, ledgerRows } from './world';

const upsertByName: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] };
const otherUser = '005tgt000000099AAA';

function accounts(options: Partial<MigrationRecipe['options']> = {}, settings: Partial<ObjectSettings> = {}) {
  return buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
    objects: { Account: settings },
    options: options as MigrationRecipe['options'],
  });
}

function buildFlatWorld(accountCount = 3) {
  const world = buildWorld(accountCount);
  world.source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null, OwnerId: null }));
  return world;
}

async function extracted(world: World, recipe?: MigrationRecipe, timing = {}) {
  const controller = await createController(world, recipe, timing);
  await controller.extract();
  return controller;
}

const requestError = (status: number, errorCode?: string, message = 'terminated') =>
  Object.assign(new Error(message), { status, ...(errorCode ? { errorCode } : {}) });

/** Fails one request, after what it asked for was saved */
function failOnce(org: FakeOrg, op: string, error: Error) {
  let hasFailed = false;
  org.afterWrite = (written) => {
    if (!hasFailed && written === op) {
      hasFailed = true;
      throw error;
    }
  };
}

const states = (world: World, sobject = 'Account') => ledgerRows(world, sobject).map(({ state }) => state);

describe('a request that fails without proof that nothing was written', () => {
  it.each([
    ['a status without a code', requestError(400)],
    ['a code that says nothing about the outcome', requestError(400, 'UNKNOWN_EXCEPTION')],
  ])('is looked into when an insert ends with %s', async (_, error) => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    failOnce(world.target, 'insert', error);
    await approveAndLoad(controller);
    expect(states(world)).toEqual(['unknown', 'unknown', 'unknown']);
    await controller.retry();
    expect(world.target.rows('Account')).toHaveLength(3);
    await controller.acceptSuggestedTargets(ledgerRows(world).map(({ sourceId }) => sourceId));
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  it('keeps the old values of an update', async () => {
    const world = buildFlatWorld(1);
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const controller = await extracted(world, accounts({}, upsertByName));
    failOnce(world.target, 'update', requestError(400));
    await approveAndLoad(controller);
    expect(states(world)).toEqual(['updated']);
    await controller.undo();
    expect(world.target.table('Account').get(existing)?.Industry).toBe('Old');
  });

  it('is looked up in the job when a Bulk API batch is submitted', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts({ bulkThreshold: 1 }));
    let isLost = false;
    world.target.afterBulkSubmit = () => {
      if (!isLost) {
        isLost = true;
        throw requestError(400);
      }
    };
    await approveAndLoad(controller);
    expect(states(world)).toEqual(['created', 'created', 'created']);
    expect(world.target.rows('Account')).toHaveLength(3);
  });

  it('pauses when it is not known whether the Bulk API takes the object, or whether a job was closed', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts({ bulkThreshold: 1 }));
    const createJob = vi.spyOn(world.target, 'bulkCreateJob').mockRejectedValueOnce(requestError(400));
    await expect(approveAndLoad(controller)).rejects.toThrow('could not be opened');
    expect(createJob).toHaveBeenCalledTimes(1);
    expect(world.target.rows('Account')).toHaveLength(0);
    world.target.beforeBulkSubmit = () => {
      world.target.beforeBulkSubmit = () => undefined;
      throw requestError(400);
    };
    vi.spyOn(world.target, 'bulkCloseJob').mockRejectedValueOnce(requestError(400));
    await expect(controller.load()).rejects.toThrow('could not be looked up');
    await controller.load();
    expect(world.target.rows('Account')).toHaveLength(3);
  });

  it.each([requestError(400, 'JSON_PARSER_ERROR', 'Unexpected value'), requestError(413, undefined, 'Unexpected value')])(
    'still fails with its message when it was refused',
    async (error) => {
      const world = buildFlatWorld();
      const controller = await extracted(world, accounts());
      world.target.beforeWrite = () => {
        throw error;
      };
      await approveAndLoad(controller);
      expect(ledgerRows(world).map(({ state, error: rowError }) => [state, rowError?.message])).toEqual(
        Array.from({ length: 3 }, () => ['failed', 'Unexpected value']),
      );
    },
  );

  it.each([requestError(400, 'INVALID_SESSION_ID'), requestError(400, 'InvalidSessionId'), requestError(401)])(
    'pauses when the session expired',
    async (error) => {
      const world = buildFlatWorld();
      const controller = await extracted(world, accounts());
      world.target.beforeWrite = () => {
        throw error;
      };
      await expect(approveAndLoad(controller)).rejects.toThrow('expired');
      expect(states(world)).toEqual(['pending', 'pending', 'pending']);
    },
  );

  it('does not lose track of deletes', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    await approveAndLoad(controller);
    failOnce(world.target, 'delete', requestError(400));
    await expect(controller.undo()).rejects.toThrow('terminated');
    await controller.undo();
    expect(states(world)).toEqual(['undone', 'undone', 'undone']);
  });
});

describe('a record a colleague edited before the run filled in its lookups', () => {
  async function editBeforeLookups(values: Record<string, unknown>) {
    const world = buildWorld();
    const controller = await extracted(world, accounts());
    let isEdited = false;
    world.target.afterWrite = (op) => {
      if (op === 'insert' && !isEdited) {
        isEdited = true;
        Object.assign(byName(world.target, 'Account', 'Name', 'Acme 0'), values);
      }
    };
    await approveAndLoad(controller);
    const edited = byName(world.target, 'Account', 'Name', 'Acme 0');
    expect(edited.ParentId).toBeTruthy();
    expect(edited.LastModifiedById).toBe(world.target.orgInfo.userId);
    return { world, controller };
  }

  it('is listed as changed and kept by undo', async () => {
    const { world, controller } = await editBeforeLookups({ Description: 'Mine', LastModifiedById: otherUser });
    const plan = await controller.previewUndo();
    expect(plan.editedSince).toBe(1);
    await controller.undo({ confirmed: plan });
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').Description).toBe('Mine');
    expect(ledgerRows(world).find(({ name }) => name === 'Acme 0')?.error).toMatchObject({
      code: 'CHANGED_SINCE',
      message: expect.stringContaining('another user'),
    });
    await controller.undo({ overwriteChanges: true });
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  it('is not claimed for what automation saved as the running user', async () => {
    const { world, controller } = await editBeforeLookups({ Description: 'Set by a flow' });
    expect((await controller.previewUndo()).editedSince).toBe(0);
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
  });
});

describe('records the running user cannot see', () => {
  it('are not taken for deleted by undo, and keep what they point at', async () => {
    const world = buildWorld();
    const controller = await extracted(world);
    await approveAndLoad(controller);
    const remembered = world.idMap.map.size;
    world.target.canViewAllData = false;
    world.target.isHidden = (sobject, { LastName }) => sobject === 'Contact' && LastName === 'Lead 1';
    const plan = await controller.previewUndo();
    expect(plan).toMatchObject({ notFound: 1, alreadyUndone: 0 });
    // The contact may be there, so its account stays, and the two accounts above that one
    expect(getUndoCounts(plan)).toMatchObject({ deletes: 11, heldBack: 3 });
    await controller.undo({ confirmed: plan });
    const hidden = ledgerRows(world, 'Contact').find(({ name }) => name === 'Lead 1')!;
    expect(hidden).toMatchObject({ state: 'undoFailed', error: { code: 'NOT_VISIBLE' } });
    const { AccountId } = world.target.table('Contact').get(hidden.targetId!)!;
    expect(AccountId).toBe(byName(world.target, 'Account', 'Name', 'Acme 1').Id);
    expect(world.target.rows('Account')).toHaveLength(3);
    expect(world.idMap.map.size).toBeLessThan(remembered);
    expect(Array.from(world.idMap.map.values())).toContain(hidden.targetId);
    world.target.isHidden = () => false;
    await controller.undo();
    expect((await controller.summary()).run.phase).toBe('undone');
    expect(world.target.rows('Contact')).toHaveLength(0);
  });

  it('are done with once Salesforce says that they are deleted', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    await approveAndLoad(controller);
    world.target.table('Account').delete(byName(world.target, 'Account', 'Name', 'Acme 1').Id);
    expect(await controller.previewUndo()).toMatchObject({ notFound: 0, alreadyUndone: 1 });
    world.target.canViewAllData = false;
    const plan = await controller.previewUndo();
    expect(plan).toMatchObject({ notFound: 1, alreadyUndone: 0 });
    await controller.undo({ confirmed: plan });
    expect((await controller.summary()).run.phase).toBe('undone');
  });

  it('cannot exist when everybody sees the records of the object', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    await approveAndLoad(controller);
    world.target.table('Account').delete(byName(world.target, 'Account', 'Name', 'Acme 1').Id);
    world.target.canViewAllData = false;
    world.target.sharingModel = 'ReadWrite';
    expect(await controller.previewUndo()).toMatchObject({ notFound: 0, alreadyUndone: 1 });
  });

  it('are not inserted again after a lost response', async () => {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts());
    world.target.canViewAllData = false;
    world.target.isHidden = (sobject) => sobject === 'Account';
    failOnce(world.target, 'insert', new FakeNetworkError('socket hang up'));
    await approveAndLoad(controller);
    expect(world.target.rows('Account')).toHaveLength(3);
    ledgerRows(world).forEach((row) => expect(row).toMatchObject({ state: 'unknown', candidateTargetIds: [] }));
    expect(ledgerRows(world)[0].error?.message).toContain('may not be able to see');
  });

  it('keep the old values of an update whose response was lost', async () => {
    const world = buildFlatWorld(1);
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Old' }]);
    const controller = await extracted(world, accounts({}, upsertByName));
    failOnce(world.target, 'update', new FakeNetworkError('socket hang up'));
    world.target.canViewAllData = false;
    world.target.isHidden = (sobject, { Industry }) => sobject === 'Account' && Industry === 'Energy';
    await approveAndLoad(controller);
    const [row] = ledgerRows(world);
    expect(row).toMatchObject({ state: 'unknown', targetId: existing });
    expect(row.beforeImages).toHaveLength(1);
  });
});

describe('a clock that is far off', () => {
  it.each([
    [60, 'the same page'],
    [-60, 'the same page'],
    [60, 'a page opened later'],
  ])('does not lead to duplicates when it moves %i minutes during the run (%s)', async (minutes, page) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const world = buildFlatWorld(4);
      const recipe = accounts({ canary: true, batchSize: 2 });
      let controller = await extracted(world, recipe);
      await expect(approveAndLoad(controller)).rejects.toThrow('first batch');
      expect((await world.ledger.listBatches('settled'))[0].sentAtServerMs).toBeDefined();
      // Only the clock of this device moves
      vi.setSystemTime(Date.now() + minutes * 60 * 1000);
      world.target.clockOffsetMs -= minutes * 60 * 1000;
      if (page !== 'the same page') {
        controller = await createController(world, recipe);
        vi.spyOn(performance, 'now').mockReturnValue(1);
      }
      failOnce(world.target, 'insert', new FakeNetworkError('socket hang up'));
      await controller.load();
      expect(states(world)).toEqual(['created', 'created', 'unknown', 'unknown']);
      expect(world.target.rows('Account')).toHaveLength(4);
      expect(await controller.previewUndo()).toMatchObject({ deletes: 2, editedSince: 0 });
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('is measured again after it moved, which leaves what was written before alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const world = buildFlatWorld(4);
      const controller = await extracted(world, accounts({ canary: true, batchSize: 2 }));
      await expect(approveAndLoad(controller)).rejects.toThrow('first batch');
      vi.setSystemTime(Date.now() + 60 * 60 * 1000);
      world.target.clockOffsetMs -= 60 * 60 * 1000;
      await controller.load();
      const batches = await world.ledger.listBatches('settled');
      expect(batches.map(({ sentAt, sentAtServerMs = NaN }) => Math.round((sentAtServerMs - sentAt) / 60_000) + 0).sort()).toEqual([
        -60, 0,
      ]);
      expect(await controller.previewUndo()).toMatchObject({ deletes: 4, editedSince: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([60, -60])('does not lead to duplicates when the first response is lost (%i minutes)', async (minutes) => {
    const world = buildFlatWorld();
    world.target.clockOffsetMs = minutes * 60 * 1000;
    const controller = await extracted(world, accounts());
    failOnce(world.target, 'insert', new FakeNetworkError('socket hang up'));
    await approveAndLoad(controller);
    await controller.retry();
    expect(world.target.rows('Account')).toHaveLength(3);
    ledgerRows(world).forEach((row) => expect(row.candidateTargetIds).toHaveLength(1));
  });

  it('still sends the records again when the first request never arrived', async () => {
    const world = buildFlatWorld();
    world.target.clockOffsetMs = -60 * 60 * 1000;
    world.target.seed('Account', [{ Name: 'Acme 0' }]);
    world.target.hasServerTime = false;
    const controller = await extracted(world, accounts());
    world.target.beforeWrite = () => {
      world.target.beforeWrite = () => undefined;
      throw new FakeNetworkError('socket hang up');
    };
    await approveAndLoad(controller);
    expect(states(world)).toEqual(['created', 'created', 'created']);
  });

  it('draws no conclusion when it is not known what was there before the request', async () => {
    const world = buildFlatWorld();
    world.target.hasServerTime = false;
    const controller = await extracted(world, accounts());
    world.target.beforeWrite = () => {
      throw new FakeNetworkError('socket hang up');
    };
    const queryPages = world.target.queryPages.bind(world.target);
    vi.spyOn(world.target, 'queryPages').mockImplementation(async (soql, onPage) => {
      if (soql.endsWith('ORDER BY CreatedDate DESC LIMIT 1')) {
        throw requestError(503);
      }
      return queryPages(soql, onPage);
    });
    await approveAndLoad(controller);
    expect(states(world)).toEqual(['unknown', 'unknown', 'unknown']);
  });
});

it('writes a text the Bulk API takes for an empty value through Collections', async () => {
  const world = buildFlatWorld();
  world.source.rows('Account').find(({ Name }) => Name === 'Acme 1')!.Description = '#N/A';
  const controller = await extracted(world, accounts({ bulkThreshold: 1 }));
  await approveAndLoad(controller);
  expect(byName(world.target, 'Account', 'Name', 'Acme 1').Description).toBe('#N/A');
  expect(states(world)).toEqual(['created', 'created', 'created']);
  expect(world.target.jobs.size).toBe(1);
});

describe('a review of a migration that was stopped during a batch', () => {
  async function stopped() {
    const world = buildFlatWorld();
    const controller = await extracted(world, accounts({ bulkThreshold: 1 }));
    const poll = vi.spyOn(world.target, 'bulkPoll').mockRejectedValue(requestError(503));
    await expect(approveAndLoad(controller)).rejects.toThrow('could not be read');
    return { world, controller, poll };
  }

  it('settles what was sent before it says what will be written', async () => {
    const { controller, poll, world } = await stopped();
    expect((await controller.summary()).inFlight).toBe(3);
    poll.mockRestore();
    const [preview] = await controller.preview();
    expect(preview).toMatchObject({ insert: 0, done: 3 });
    expect((await controller.summary()).inFlight).toBe(0);
    expect(world.target.rows('Account')).toHaveLength(3);
  });

  it('is refused while that is not possible, with what to do', async () => {
    const { controller, poll, world } = await stopped();
    await expect(controller.preview()).rejects.toThrow('Refresh the review');
    expect(world.ledger.run.review?.state).not.toBe('ready');
    poll.mockRestore();
    await controller.preview();
  });
});

describe('a lookalike the same user made while a request was lost', () => {
  function loseBeforeArrival(world: World, lookalikes: string[]) {
    world.target.beforeWrite = () => {
      world.target.beforeWrite = () => undefined;
      const sources = world.source.rows('Account').filter(({ Name }) => lookalikes.includes(Name));
      world.target.seed(
        'Account',
        sources.map(({ Name, Industry, Description }) => ({ Name, Industry, Description })),
      );
      throw new FakeNetworkError('socket hang up');
    };
  }

  it.each([
    ['most of the batch is missing', 4, ['Acme 0']],
    ['the batch had one record', 1, ['Acme 0']],
  ])('is an existing record for undo when %s', async (_, count, lookalikes) => {
    const world = buildFlatWorld(count);
    const controller = await extracted(world, accounts());
    loseBeforeArrival(world, lookalikes);
    await approveAndLoad(controller);
    const row = ledgerRows(world).find(({ name }) => name === 'Acme 0')!;
    expect(row.candidateTargetIds).toHaveLength(1);
    await controller.acceptSuggestedTargets([row.sourceId]);
    await controller.undo();
    expect(byName(world.target, 'Account', 'Name', 'Acme 0')).toBeTruthy();
  });

  it('is an existing record for undo when there are more of them than records that were lost', async () => {
    const world = buildFlatWorld(3);
    const controller = await extracted(world, accounts());
    failOnce(world.target, 'insert', new FakeNetworkError('socket hang up'));
    world.target.beforeWrite = () => {
      const { Name, Industry, Description } = byName(world.source, 'Account', 'Name', 'Acme 0');
      world.target.seed('Account', [{ Name, Industry, Description }]);
      world.target.beforeWrite = () => undefined;
    };
    await approveAndLoad(controller);
    const [ambiguous, ...others] = ledgerRows(world);
    expect(ambiguous.candidateTargetIds).toHaveLength(2);
    expect(ambiguous.insertedCandidateIds).toEqual([]);
    others.forEach((row) => expect(row.insertedCandidateIds).toHaveLength(1));
  });
});
