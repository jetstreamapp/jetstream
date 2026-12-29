import { COMPARED_FIELDS_SHOWN_AT_FIRST } from '../compare-candidates';
import type { ObjectSettings } from '../types';
import { fakeField } from './fake-org';
import { buildRecipe, buildWorld, createController, ledgerRows } from './world';

const MATCH_ON_NAME: Partial<ObjectSettings> = { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] };

/** Acme 0 with candidates of the same name in the target */
async function setUp(settings: Partial<ObjectSettings> = {}, options = {}) {
  const world = buildWorld();
  const owner = world.target.rows('User')[0].Id;
  const [other] = world.target.seed('User', [{ Name: 'Grace Other', Username: 'grace@example.com' }]);
  const candidateIds = world.target.seed('Account', [
    { Name: 'ACME 0', Industry: 'Retail', OwnerId: owner, CreatedDate: '2020-01-01T00:00:00.000Z' },
    { Name: 'Acme 0', Industry: 'Energy', OwnerId: other, CreatedDate: '2021-01-01T00:00:00.000Z' },
  ]);
  const recipe = buildRecipe({ objects: { Account: { ...MATCH_ON_NAME, ...settings } }, ...options });
  const controller = await createController(world, recipe);
  await controller.extract();
  const [sourceId] = world.ids.accounts;
  return { world, controller, candidateIds, sourceId };
}

describe('compareCandidates', () => {
  it('lists the fields that tell the candidates apart first and marks what is the same as the source', async () => {
    const { controller, candidateIds, sourceId } = await setUp();
    const [first, second] = candidateIds;
    const { fields, missingIds, names } = await controller.compareCandidates(sourceId, candidateIds);
    const get = (name: string) => fields.find((field) => field.name === name);

    expect(missingIds).toEqual([]);
    expect(names).toEqual({ [first]: 'ACME 0', [second]: 'Acme 0' });
    expect(get('Industry')).toMatchObject({ isDifferent: true, source: { value: 'Energy' } });
    expect(get('Industry')?.candidates[first].isSameAsSource).toBe(false);
    expect(get('Industry')?.candidates[second].isSameAsSource).toBe(true);
    // A match key is compared the way records are matched, without regard to case
    expect(get('Name')).toMatchObject({ isMatchKey: true });
    expect(get('Name')?.candidates[first].isSameAsSource).toBe(true);
    const order = fields.map(({ name }) => name);
    expect(order.indexOf('Industry')).toBeLessThan(order.indexOf('CreatedDate'));
    expect(order.indexOf('CreatedDate')).toBeLessThan(order.indexOf('LastModifiedById'));
  });

  it('compares lookups by the record they point at and shows its name', async () => {
    const { controller, candidateIds, sourceId } = await setUp();
    const [first, second] = candidateIds;
    const { fields } = await controller.compareCandidates(sourceId, candidateIds);
    const owner = fields.find(({ name }) => name === 'OwnerId');
    expect(owner?.source.label).toBe('Ada Owner');
    expect(owner?.candidates[first]).toMatchObject({ label: 'Ada Owner', isSameAsSource: true });
    expect(owner?.candidates[second]).toMatchObject({ label: 'Grace Other', isSameAsSource: false });
  });

  it('never gives a masked or excluded value of the source, nor what it is the same as', async () => {
    const { controller, candidateIds, sourceId, world } = await setUp({
      masks: [{ field: 'Description', kind: 'constant', value: 'hidden' }],
      fields: { mode: 'allExcept', names: ['Industry', 'Name'] },
    });
    candidateIds.forEach((id) => Object.assign(world.target.table('Account').get(id) ?? {}, { Description: 'hidden' }));
    const { fields } = await controller.compareCandidates(sourceId, candidateIds);
    const reasons = { Description: 'masked', Name: 'excluded' };
    Object.entries(reasons).forEach(([name, hiddenReason]) => {
      const field = fields.find((item) => item.name === name);
      expect(field).toMatchObject({ hiddenReason, source: { value: null } });
      expect(field?.source.label).toBeUndefined();
      expect(Object.values(field?.candidates ?? {}).some(({ isSameAsSource }) => isSameAsSource)).toBe(false);
    });
  });

  it('hides a value that was masked when it was stored, also after the mask was removed', async () => {
    const { world, candidateIds, sourceId } = await setUp({ masks: [{ field: 'Description', kind: 'constant', value: 'hidden' }] });
    const recipe = buildRecipe({ objects: { Account: MATCH_ON_NAME } });
    await world.ledger.patchRun({ recipe });
    const controller = await createController(world, recipe);
    candidateIds.forEach((id) => Object.assign(world.target.table('Account').get(id) ?? {}, { Description: 'Real' }));
    const { fields } = await controller.compareCandidates(sourceId, candidateIds);
    expect(fields.find(({ name }) => name === 'Description')).toMatchObject({ hiddenReason: 'masked', source: { value: null } });
  });

  it('does not give the masked name of a record that a lookup points at', async () => {
    const world = buildWorld();
    const candidateIds = world.target.seed('Contact', [{ LastName: 'Lead 0' }]);
    const recipe = buildRecipe({ objects: { Account: { masks: [{ field: 'Name', kind: 'fakeName' }] } } });
    const controller = await createController(world, recipe);
    await controller.extract();
    const { fields } = await controller.compareCandidates(world.ids.contacts[0], candidateIds);
    const account = fields.find(({ name }) => name === 'AccountId');
    expect(account?.source).toEqual({ value: world.ids.accounts[0] });
  });

  it('says which candidates are gone or cannot be seen', async () => {
    const { controller, world, candidateIds, sourceId } = await setUp();
    const [first, second] = candidateIds;
    world.target.table('Account').delete(first);
    const comparison = await controller.compareCandidates(sourceId, candidateIds);
    expect(comparison.missingIds).toEqual([first]);
    expect(comparison.fields.every(({ candidates }) => !(first in candidates))).toBe(true);
    world.target.isHidden = (_sobject, { Id }) => Id === second;
    expect((await controller.compareCandidates(sourceId, candidateIds)).missingIds).toEqual(candidateIds);
  });

  it('changes nothing, and reports a query that fails', async () => {
    const { controller, world, candidateIds, sourceId } = await setUp();
    const before = JSON.stringify([ledgerRows(world), await world.ledger.getRun()]);
    const writes = world.target.calls.length;
    await controller.compareCandidates(sourceId, candidateIds);
    expect(JSON.stringify([ledgerRows(world), await world.ledger.getRun()])).toBe(before);
    expect(world.target.calls.length).toBe(writes);
    world.target.queryPages = async () => {
      throw new Error('Session expired');
    };
    await expect(controller.compareCandidates(sourceId, candidateIds)).rejects.toThrow('Session expired');
  });

  it.each([
    ['replaced values', { valueMap: { Industry: { Energy: 'Retail' } } }, { source: { value: 'Energy' } }],
    // The source value has no use then, so it is not read
    ['a fixed value', { constants: { Industry: 'Retail' } }, { source: { value: null }, hiddenReason: 'notRead' }],
  ])('compares with what will be written for %s', async (_label, settings, source) => {
    const { controller, candidateIds, sourceId } = await setUp(settings);
    const [retail, energy] = candidateIds;
    const { fields } = await controller.compareCandidates(sourceId, candidateIds);
    const industry = fields.find(({ name }) => name === 'Industry');
    expect(industry).toMatchObject({ ...source, written: { value: 'Retail' } });
    expect(industry?.candidates[retail].isSameAsSource).toBe(true);
    expect(industry?.candidates[energy].isSameAsSource).toBe(false);
    expect(fields.find(({ name }) => name === 'Name')?.written).toBeUndefined();
  });

  it('compares with the source when an existing record is never updated', async () => {
    const { controller, candidateIds, sourceId } = await setUp({
      writeMode: 'insertIfAbsent',
      valueMap: { Industry: { Energy: 'Retail' } },
    });
    const { fields } = await controller.compareCandidates(sourceId, candidateIds);
    const industry = fields.find(({ name }) => name === 'Industry');
    expect(industry?.written).toBeUndefined();
    expect(candidateIds.map((id) => industry?.candidates[id].isSameAsSource)).toEqual([false, true]);
  });

  it('compares a lookup that was not found with the record used instead', async () => {
    const { world, candidateIds } = await setUp();
    const [, candidateId] = candidateIds;
    const fixedTargetId = world.target.rows('User')[1].Id;
    const recipe = buildRecipe({
      objects: { Account: MATCH_ON_NAME },
      users: { onUnresolved: 'fixed', fixedTargetId, onInactive: 'treatAsUnresolved' },
    });
    await world.ledger.patchRun({ recipe });
    const controller = await createController(world, recipe);
    const { fields } = await controller.compareCandidates(world.ids.accounts[1], candidateIds);
    const owner = fields.find(({ name }) => name === 'OwnerId');
    expect(owner?.written).toEqual({ value: fixedTargetId, label: 'Grace Other' });
    expect(owner?.candidates[candidateId].isSameAsSource).toBe(true);
  });

  it('gives the Id for the name of the source record when that is masked or excluded, also without candidates', async () => {
    const shown = await setUp();
    expect((await shown.controller.compareCandidates(shown.sourceId, [])).sourceName).toBe('Acme 0');
    const excluded = await setUp({ fields: { mode: 'allExcept', names: ['Name'] } });
    expect((await excluded.controller.compareCandidates(excluded.sourceId, [])).sourceName).toBe(excluded.sourceId);
    const masked = await setUp({ masks: [{ field: 'Name', kind: 'fakeName' }], writeMode: 'create' });
    expect((await masked.controller.compareCandidates(masked.sourceId, [])).sourceName).toBe(masked.sourceId);
  });

  it('only looks up the names for the lookups that are shown, a few objects at a time', async () => {
    const world = buildWorld();
    const parents = Array.from({ length: 50 }, (_, i) => `Parent${i}__c`);
    for (const org of [world.source, world.target]) {
      const account = org.describes.get('Account')!;
      const lookups = parents.map((name) => fakeField({ name, type: 'reference', referenceTo: [name] }));
      org.describes.set('Account', { ...account, fields: [...account.fields, ...lookups] });
    }
    const getValues = (suffix: string) => Object.fromEntries(parents.map((name, i) => [name, `a${String(i).padStart(2, '0')}${suffix}`]));
    const candidateIds = world.target.seed('Account', [
      { Name: 'Acme 0', ...getValues('000000000001AAA') },
      { Name: 'Acme 0', ...getValues('000000000002AAA') },
    ]);
    const controller = await createController(world, buildRecipe({ objects: { Account: MATCH_ON_NAME } }));
    await controller.extract();
    const queried: string[] = [];
    let running = 0;
    let mostRunning = 0;
    world.target.describe = async (sobject: string) => {
      mostRunning = Math.max(mostRunning, ++running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      queried.push(sobject);
      throw new Error('NOT_FOUND');
    };
    const { fields } = await controller.compareCandidates(world.ids.accounts[0], candidateIds);
    const shown = fields.slice(0, COMPARED_FIELDS_SHOWN_AT_FIRST).map(({ name }) => name);
    expect(queried.length).toBeGreaterThan(0);
    expect(queried.every((sobject) => shown.includes(sobject))).toBe(true);
    expect(mostRunning).toBeLessThanOrEqual(4);
    await controller.compareCandidates(world.ids.accounts[0], candidateIds, { namesAllLookups: true });
    expect(new Set(queried).size).toBe(50);
    expect(mostRunning).toBeLessThanOrEqual(4);
  });

  it.each([
    ['Retail', { value: 'Retail' }],
    ['', { value: null }],
  ])('shows the fixed value "%s" of a field that is excluded as well', async (value, written) => {
    const { controller, candidateIds, sourceId } = await setUp({
      fields: { mode: 'allExcept', names: ['Industry'] },
      constants: { Industry: value },
    });
    const { fields } = await controller.compareCandidates(sourceId, candidateIds);
    const industry = fields.find(({ name }) => name === 'Industry');
    expect(industry).toMatchObject({ source: { value: null }, written });
    expect(candidateIds.map((id) => industry?.candidates[id].isSameAsSource)).toEqual([!!value, false]);
  });
});
