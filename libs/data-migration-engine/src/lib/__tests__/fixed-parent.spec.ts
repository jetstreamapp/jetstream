import { normalizeRecipe } from '../recipe';
import type { MatchKey } from '../types';
import { approveAndLoad, buildRecipe, buildWorld, child, createController, ledgerRows } from './world';

const BY_NAME = { writeMode: 'upsert' as const, matchKeys: [{ kind: 'fields', fields: ['Name'] }] as MatchKey[] };

/** Three details that exist in the target, the first of them under another account than in the source */
async function open(accountsExist = true) {
  const world = buildWorld();
  const [other, ...accounts] = world.target.seed(
    'Account',
    ['Elsewhere', ...(accountsExist ? ['Acme 0', 'Acme 1', 'Acme 2'] : [])].map((Name) => ({ Name })),
  );
  world.target.seed(
    'Detail__c',
    [0, 1, 2].map((i) => ({ Name: `Detail ${i}`, Account__c: i && accountsExist ? accounts[i] : other })),
  );
  const recipe = normalizeRecipe(
    buildRecipe({
      roots: [
        {
          id: 'accounts',
          sobject: 'Account',
          via: { kind: 'root', where: "Name LIKE 'Acme%'" },
          children: [child('Detail__c', 'Account__c')],
        },
      ],
      objects: { Account: BY_NAME, Detail__c: BY_NAME },
    }),
  );
  const controller = await createController(world, recipe);
  await controller.extract();
  return { world, controller, other };
}

describe('a record whose parent cannot be changed', () => {
  it('is counted in the review, and in Verify as what it is', async () => {
    const { world, controller, other } = await open();
    const [, details] = await approveAndLoad(controller);
    expect(details).toMatchObject({ sobject: 'Detail__c', update: 0, unchanged: 3, parentsKept: 1, lookupsEmpty: 0 });
    expect(details.samples.unchanged.flatMap(({ notes }) => notes)).toEqual([
      'Account__c: stays under its current parent, which cannot be changed',
    ]);
    expect(ledgerRows(world, 'Detail__c').filter(({ droppedLookups }) => droppedLookups?.length)).toHaveLength(1);
    const verified = await controller.verify();
    expect(verified).toMatchObject({ parentsKept: 1, mismatchCount: 1 });
    expect(verified.mismatches).toMatchObject([{ sobject: 'Detail__c', field: 'Account__c', actual: other }]);
  });

  it('is also counted when its parent is still to be created', async () => {
    const { controller } = await open(false);
    expect((await controller.preview())[1]).toMatchObject({ unchanged: 3, parentsKept: 3 });
  });
});
