import { describe, expect, it } from 'vitest';
import { ScopeCounter } from '../scope-counts';
import type { ScopeNode } from '../types';
import { fakeDescribe } from './fake-org';
import { buildRecipe, buildWorld, child, createController, ledgerRows } from './world';

const buildActivity = (name: string, keyPrefix: string) =>
  fakeDescribe(name, keyPrefix, [
    { name: 'Subject', nameField: true },
    { name: 'WhatId', type: 'reference', referenceTo: ['Account', 'Case'] },
    { name: 'WhoId', type: 'reference', referenceTo: ['Contact', 'Lead'] },
  ]);

/** Tasks and events of the first and the second account, of a case and of a contact, and some of nothing */
function buildActivityWorld() {
  const world = buildWorld();
  for (const org of [world.source, world.target]) {
    for (const describe of [buildActivity('Task', '00T'), buildActivity('Event', '00U')]) {
      org.describes.set(describe.name, describe);
      org.data.set(describe.name, new Map());
    }
  }
  const {
    accounts: [selected, other],
    contacts: [contact, , otherContact],
    cases: [caseId],
  } = world.ids;
  const seed = (sobject: string) =>
    world.source.seed(sobject, [
      { Subject: 'A', WhatId: selected },
      { Subject: 'B', WhatId: selected },
      { Subject: 'C', WhatId: other },
      { Subject: 'D', WhatId: caseId },
      { Subject: 'E', WhoId: contact },
      { Subject: 'F', WhoId: otherContact },
      { Subject: 'G' },
    ]);
  return { world, selected, activities: { Task: seed('Task'), Event: seed('Event') } };
}

const limited = (node: ScopeNode): ScopeNode => ({
  ...node,
  via: { kind: 'child', field: 'WhatId', orderBy: 'Subject DESC', limitPerParent: 1 },
});

describe('children over a lookup to more than one object', () => {
  it.each([
    ['WhatId', (sobject: string) => child(sobject, 'WhatId'), [0, 1]],
    ['WhatId with a limit', (sobject: string) => limited(child(sobject, 'WhatId')), [1]],
    ['WhoId of a nested contact', (sobject: string) => child('Contact', 'AccountId', [child(sobject, 'WhoId')]), [4]],
  ])('counts and reads only the records of the selected parents: %s', async (_name, getChild, expected) => {
    for (const sobject of ['Task', 'Event'] as const) {
      const { world, selected, activities } = buildActivityWorld();
      const node = getChild(sobject);
      const roots: ScopeNode[] = [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', ids: [selected] }, children: [node] }];
      const nodeId = node.children[0]?.id ?? node.id;

      const { counts } = await new ScopeCounter(world.source).countScope(roots);
      expect(counts[nodeId]).toMatchObject({ status: 'counted', count: expected.length });

      const controller = await createController(world, buildRecipe({ roots }));
      await controller.extract();
      expect(ledgerRows(world, sobject).map(({ sourceId }) => sourceId)).toEqual(expected.map((i) => activities[sobject][i]));
      expect(ledgerRows(world, 'Account').map(({ sourceId }) => sourceId)).toEqual([selected]);
    }
  });
});
