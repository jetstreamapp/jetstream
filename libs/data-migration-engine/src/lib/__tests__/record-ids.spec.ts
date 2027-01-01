import { describe, expect, it } from 'vitest';
import { normalizeRecipe } from '../recipe';
import { ScopeCounter } from '../scope-counts';
import { to18 } from '../soql';
import type { ScopeNode } from '../types';
import { buildRecipe, buildWorld, child, createController, ledgerRows } from './world';

const byIds = (ids: unknown, children: ScopeNode[] = []): ScopeNode[] => [
  { id: 'accounts', sobject: 'Account', via: { kind: 'root', ids: ids as string[] }, children },
];

describe('records that are selected by Id', () => {
  it.each([[[]], [null], [['nonsense']], [['001000000000001AAA', '']], ['001000000000001AAA']])(
    'never reads or counts without usable Ids: %j',
    async (ids) => {
      const world = buildWorld();
      const roots = byIds(ids);
      expect(() => normalizeRecipe(buildRecipe({ roots }))).toThrow();
      await expect(new ScopeCounter(world.source).countScope(roots)).rejects.toThrow('record Ids');

      // Also when the recipe did not go through the validation
      const controller = await createController(world, buildRecipe());
      controller.recipe.roots = roots;
      await expect(controller.extract()).rejects.toThrow('record Ids');
      expect(ledgerRows(world)).toEqual([]);
    },
  );

  it('remembers how many Ids were not found, and the first few of them', async () => {
    const world = buildWorld();
    const found = world.source.seed(
      'Account',
      Array.from({ length: 5000 }, (_, i) => ({ Name: `Bulk ${i}` })),
    );
    const missing = Array.from({ length: 1000 }, (_, i) => to18(`001xxx${String(i).padStart(9, '0')}`));
    const controller = await createController(world, buildRecipe({ roots: byIds([...missing, ...found]) }));
    await controller.extract();
    expect(ledgerRows(world, 'Account')).toHaveLength(5000);
    expect((await world.ledger.getRun()).extract.missingIds).toEqual({
      accounts: { sobject: 'Account', selected: 6000, missing: 1000, first: missing.slice(0, 5) },
    });
  });

  it('says nothing when every record was found, however its Id is written', async () => {
    const world = buildWorld();
    const [first] = world.ids.accounts;
    const controller = await createController(
      world,
      buildRecipe({ roots: byIds([first, first.slice(0, 15)], [child('Contact', 'AccountId')]) }),
    );
    await controller.extract();
    expect((await world.ledger.getRun()).extract.missingIds).toBeUndefined();
  });
});
