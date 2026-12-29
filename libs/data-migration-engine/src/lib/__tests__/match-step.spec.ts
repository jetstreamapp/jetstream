import { normalizeRecipe } from '../recipe';
import type { MigrationRecipe } from '../types';
import { getUnreadObjects } from '../unread-objects';
import { buildRecipe, buildWorld, child, createController, ledgerRows } from './world';

describe('decisions about matches that changed', () => {
  async function setUp() {
    const world = buildWorld();
    const candidateIds = world.target.seed('Account', [{ Name: 'Acme 0' }, { Name: 'Acme 0' }]);
    const recipe = buildRecipe({
      objects: { Account: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }], onAmbiguous: 'ask' } },
    });
    const controller = await createController(world, recipe);
    await controller.extract();
    await controller.preview();
    const [sourceId] = world.ids.accounts;
    const getRow = () => ledgerRows(world).find((row) => row.sourceId === sourceId);
    return { world, controller, candidateIds, sourceId, getRow };
  }

  it('stores nothing when the possible matches are not the ones that were shown', async () => {
    const { world, controller, candidateIds, sourceId, getRow } = await setUp();
    const [first, second] = candidateIds;
    await world.ledger.updateRecords([{ sourceId, patch: { candidateTargetIds: [second] } }]);
    const expectedCandidates = { [sourceId]: candidateIds };
    await expect(controller.decide([sourceId], { kind: 'target', targetId: first }, { expectedCandidates })).rejects.toThrow(
      'possible matches',
    );
    await expect(controller.acceptSuggestedTargets([sourceId], { expectedCandidates })).rejects.toThrow('possible matches');
    expect(getRow()).toMatchObject({ state: 'needsDecision' });
    expect(getRow()?.decision).toBeUndefined();
  });

  it('stores the choice when they are, whatever their order, and also an Id that was typed', async () => {
    const { controller, candidateIds, sourceId, getRow } = await setUp();
    const expectedCandidates = { [sourceId]: [...candidateIds].reverse() };
    const decision = { kind: 'target' as const, targetId: '001typed0000001AAA' };
    await controller.decide([sourceId], decision, { expectedCandidates });
    expect(getRow()).toMatchObject({ state: 'pending', decision });
  });
});

describe('getReadProblems', () => {
  const buildOther = (changes: Partial<MigrationRecipe>) =>
    normalizeRecipe(buildRecipe({ roots: [{ id: 'cases', sobject: 'Case', via: { kind: 'root' }, children: [] }], ...changes }));
  const bringAlong = { references: { Contact: { mode: 'bringAlong' } } } as unknown as Partial<MigrationRecipe>;

  it('says what keeps records from being read with other settings, and stores nothing', async () => {
    const world = buildWorld();
    const controller = await createController(world, buildOther({}));
    await controller.extract();
    const before = JSON.stringify(await world.ledger.getRun());
    expect(await controller.getReadProblems(buildOther(bringAlong))).toEqual([]);
    const wrong = { ...bringAlong, objects: { Case: { constants: { Missing__c: 'x' } } } } as unknown as Partial<MigrationRecipe>;
    expect(await controller.getReadProblems(buildOther(wrong))).toMatchObject([{ severity: 'error', sobject: 'Case' }]);
    world.target.describes.delete('Contact');
    const reopened = await createController(world, buildOther({}));
    expect(await reopened.getReadProblems(buildOther(bringAlong))).toMatchObject([{ severity: 'error', sobject: 'Contact' }]);
    expect(JSON.stringify(await world.ledger.getRun())).toBe(before);
  });

  it('leaves out a missing match key, which can be chosen once the records are read', async () => {
    const controller = await createController(buildWorld(), buildOther({}));
    const objects = { Contact: { writeMode: 'upsert', matchKeys: [] } } as unknown as MigrationRecipe['objects'];
    expect(await controller.getReadProblems(buildOther({ ...bringAlong, objects }))).toEqual([]);
  });

  it('says that an object could not be checked when only the request failed', async () => {
    const world = buildWorld();
    const controller = await createController(world, buildOther({}));
    world.target.describe = async () => {
      throw new Error('Session expired');
    };
    await expect(controller.getReadProblems(buildOther(bringAlong))).rejects.toThrow('Contact could not be checked. Session expired');
  });
});

describe('an object that was added but not read', () => {
  const roots = [{ id: 'cases', sobject: 'Case', via: { kind: 'root' as const }, children: [] }];
  const added = normalizeRecipe(
    buildRecipe({ roots, references: { Contact: { mode: 'bringAlong' } } as unknown as MigrationRecipe['references'] }),
  );

  it('keeps the review from being made until its records are read', async () => {
    const world = buildWorld();
    await (await createController(world, buildRecipe({ roots }))).extract();
    await world.ledger.patchRun({ recipe: added });
    const controller = await createController(world, added);
    const getUnread = async () => {
      const { run, references } = await controller.summary();
      return getUnreadObjects(added, run, references);
    };
    expect(await getUnread()).toEqual(['Contact']);
    await expect(controller.preview()).rejects.toThrow('have not been read yet');
    await expect(controller.load()).rejects.toThrow('have not been read yet');
    // Matching again does not read them
    await controller.resolve();
    expect(await getUnread()).toEqual(['Contact']);
    await controller.extractMore();
    expect(await getUnread()).toEqual([]);
    expect((await controller.preview()).find(({ sobject }) => sobject === 'Contact')?.insert).toBe(3);
  });
});

describe('problems of the settings', () => {
  it('ignores what records would be matched on when they are always inserted', async () => {
    const matchKeys = [{ kind: 'fields' as const, fields: ['Missing__c'] }];
    const getErrors = async (writeMode: 'create' | 'upsert') => {
      const controller = await createController(buildWorld(), buildRecipe({ objects: { Account: { writeMode, matchKeys } } }));
      return controller.plan.problems.filter(({ severity }) => severity === 'error');
    };
    expect(await getErrors('create')).toEqual([]);
    expect(await getErrors('upsert')).toHaveLength(1);
  });

  it('says when it is the selection that is wrong', async () => {
    const roots = [{ id: 'accounts', sobject: 'Account', via: { kind: 'root' as const }, children: [child('Contact', 'Missing__c')] }];
    const { plan } = await createController(buildWorld(), buildRecipe({ roots }));
    expect(plan.problems).toContainEqual(expect.objectContaining({ sobject: 'Contact', field: 'Missing__c', code: 'SELECTION' }));
  });
});

describe('getShownRecords', () => {
  it('gives names as the settings allow after records were written, and stores nothing', async () => {
    const world = buildWorld();
    const controller = await createController(world);
    await controller.extract();
    await controller.load();
    const [row] = ledgerRows(world, 'Account');
    expect(await controller.getShownRecords([row])).toMatchObject([{ name: row.name }]);
    const recipe = buildRecipe({
      objects: {
        Account: { fields: { mode: 'allExcept', names: ['Industry'] }, masks: [{ field: 'Name', kind: 'constant', value: 'Hidden' }] },
      },
    });
    await world.ledger.patchRun({ recipe });
    const reopened = await createController(world, recipe);
    expect(await reopened.getShownRecords([row])).toMatchObject([{ sourceId: row.sourceId, name: 'Hidden' }]);
    expect(ledgerRows(world, 'Account')[0].name).toBe(row.name);
  });
});
