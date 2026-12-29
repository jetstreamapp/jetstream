import type { DescribeMap } from '../plan';
import { flattenScope, normalizeRecipe } from '../recipe';
import { ScopeCounter } from '../scope-counts';
import type { SuggestionFacts } from '../scope-suggestions';
import { addRequiredParents, getParentNotes, getParentsAddedWith, getRequiredOnlyObjects, getScopeSuggestions } from '../scope-suggestions';
import { applyTargetAction, getActionSettings, getOwnObjectSettings, withoutSameIdKeys } from '../target-action';
import type { ScopeNode } from '../types';
import { fakeDescribe } from './fake-org';
import { approveAndLoad, buildRecipe, buildWorld, byName, createController } from './world';

type FieldInput = Parameters<typeof fakeDescribe>[2][number];

const lookup = (name: string, referenceTo: string[], others: Partial<FieldInput> = {}) =>
  ({ name, type: 'reference', referenceTo, nillable: true, ...others }) as FieldInput;
const required = (name: string, ...referenceTo: string[]) => lookup(name, referenceTo, { nillable: false });

function related(childSObject: string, field: string, others: Record<string, unknown> = {}) {
  return { childSObject, field, cascadeDelete: false, deprecatedAndHidden: false, relationshipName: `${childSObject}s`, ...others };
}

function describeWith(name: string, fields: FieldInput[], childRelationships: ReturnType<typeof related>[] = []) {
  return fakeDescribe(name, '000', fields, { childRelationships } as unknown as Parameters<typeof fakeDescribe>[3]);
}

const root = (sobject: string, children: ScopeNode[] = [], id = 'root'): ScopeNode => ({
  id,
  sobject,
  via: { kind: 'root' },
  children,
});

const DESCRIBES: DescribeMap = {
  Account: describeWith(
    'Account',
    [lookup('ParentId', ['Account'])],
    [
      related('Case', 'AccountId'),
      related('Contact', 'AccountId'),
      related('Contact', 'Secondary__c'),
      related('Opportunity', 'AccountId'),
      related('AccountHistory', 'AccountId', { cascadeDelete: true }),
      related('Plan__c', 'Account__c', { cascadeDelete: true }),
      related('Loose__c', 'Account__c'),
      related('Plan__Share', 'ParentId', { cascadeDelete: true }),
    ],
  ),
  Line__c: describeWith('Line__c', [
    required('Invoice__c', 'Invoice__c'),
    lookup('Account__c', ['Account']),
    required('OwnerId', 'Group', 'User'),
    required('Any__c', 'Account', 'Contact'),
    lookup('Formula__c', ['Account'], { nillable: false, createable: false }),
  ]),
  Invoice__c: describeWith('Invoice__c', [required('Account__c', 'Account')]),
  Junction__c: describeWith('Junction__c', [required('First__c', 'Invoice__c'), required('Second__c', 'Invoice__c')]),
  PricebookEntry: describeWith('PricebookEntry', [required('Pricebook2Id', 'Pricebook2'), required('Product2Id', 'Product2')]),
};

function facts(overrides: Partial<SuggestionFacts> = {}): SuggestionFacts {
  return {
    sourceDescribes: DESCRIBES,
    targetDescribes: {},
    objects: {},
    references: {},
    declined: [],
    getTargetReason: () => null,
    ...overrides,
  };
}

const list = (roots: ScopeNode[], overrides?: Partial<SuggestionFacts>, nodeId = 'root') =>
  (getScopeSuggestions(roots, facts(overrides))[nodeId] ?? []).map(({ kind, sobject, field }) => `${kind} ${sobject}.${field}`);
const objectsOf = (roots: ScopeNode[]) => flattenScope(roots).map(({ node }) => node.sobject);

describe('getScopeSuggestions', () => {
  it('lists the common children in a fixed order, then the custom children that belong to the object', () => {
    expect(list([root('Account')])).toEqual([
      'child Contact.AccountId',
      'child Opportunity.AccountId',
      'child Case.AccountId',
      'child Plan__c.Account__c',
    ]);
  });

  it('stays a readable number', () => {
    const names = ['Contact', 'Opportunity', 'Case', 'Contract', 'Order', 'Asset', 'Task', 'A__c', 'B__c', 'C__c', 'D__c', 'E__c'];
    const Account = describeWith(
      'Account',
      [],
      names.map((name) => related(name, name.endsWith('__c') ? 'Account__c' : 'AccountId', { cascadeDelete: true })),
    );
    expect(list([root('Account')], { sourceDescribes: { Account } })).toHaveLength(8);
  });

  it('leaves out what cannot be created in the target, and marks what is selected elsewhere', () => {
    const getTargetReason = (sobject: string) => (sobject === 'Case' ? 'Not in the target org' : null);
    const roots = [root('Account'), root('Contact', [], 'root-2')];
    expect(list(roots, { getTargetReason })).not.toContain('child Case.AccountId');
    const references = { Opportunity: { mode: 'bringAlong' as const } };
    const marks = getScopeSuggestions(roots, facts({ references })).root.map(({ sobject, isElsewhere }) => [sobject, isElsewhere]);
    expect(marks).toEqual([
      ['Contact', true],
      ['Opportunity', true],
      ['Case', false],
      ['Plan__c', false],
    ]);
  });

  it('keeps a child that was added in its place, marked as selected', () => {
    const contacts: ScopeNode = {
      id: 'contacts-of-a-recipe',
      sobject: 'Contact',
      via: { kind: 'child', field: 'AccountId' },
      children: [],
    };
    const [first, second] = getScopeSuggestions([root('Account', [contacts])], facts()).root;
    expect(first).toMatchObject({ id: 'contacts-of-a-recipe', sobject: 'Contact', isSelected: true, isRequired: false });
    expect(second).toMatchObject({ sobject: 'Opportunity', isSelected: false });
  });

  it('only calls a parent required when a new record cannot do without it', () => {
    expect(list([root('Line__c')])).toEqual(['parent Invoice__c.Invoice__c']);
  });

  it('goes by the target org for what is required', () => {
    const optional = describeWith('Line__c', [lookup('Invoice__c', ['Invoice__c'])]);
    expect(list([root('Line__c')], { targetDescribes: { Line__c: optional } })).toEqual([]);
    const stricter = describeWith('Line__c', [required('Account__c', 'Account')]);
    expect(list([root('Line__c')], { targetDescribes: { Line__c: stricter } })).toEqual(['parent Account.Account__c']);
  });

  it('does not ask for a parent the recipe gives a fixed value, that is brought along already, or of records that exist', () => {
    expect(list([root('Line__c')], { objects: { Line__c: { writeMode: 'update' } } })).toEqual([]);
    expect(list([root('Line__c')], { objects: { Line__c: { constants: { Invoice__c: 'a00' } } } })).toEqual([]);
    expect(list([root('Line__c')], { references: { Invoice__c: { mode: 'bringAlong' } } })).toEqual([]);
  });

  it('offers a related object only its required parents, without the one it was reached through', () => {
    const line: ScopeNode = { id: 'line', sobject: 'Line__c', via: { kind: 'child', field: 'Invoice__c' }, children: [] };
    expect(list([root('Invoice__c', [line])], {}, 'line')).toEqual([]);
    const junction: ScopeNode = { id: 'junction', sobject: 'Junction__c', via: { kind: 'child', field: 'First__c' }, children: [] };
    expect(list([root('Invoice__c', [junction])], {}, 'junction')).toEqual(['parent Invoice__c.Second__c']);
  });
});

describe('addRequiredParents', () => {
  it('adds required parents and the ones those need, and nothing else', () => {
    const roots = [root('Line__c')];
    expect(objectsOf(addRequiredParents(roots, facts()))).toEqual(['Line__c', 'Invoice__c', 'Account']);
    expect(objectsOf(roots)).toEqual(['Line__c']);
    expect(objectsOf(addRequiredParents([root('Account')], facts()))).toEqual(['Account']);
  });

  it('adds each required lookup of its own, also when the object is selected elsewhere', () => {
    expect(objectsOf(addRequiredParents([root('Junction__c'), root('Invoice__c', [], 'root-2')], facts()))).toEqual([
      'Junction__c',
      'Invoice__c',
      'Account',
      'Invoice__c',
      'Account',
      'Invoice__c',
      'Account',
    ]);
  });

  it('gives the same result for a selection that has them already', () => {
    const roots = addRequiredParents([root('Line__c')], facts());
    expect(addRequiredParents(roots, facts())).toEqual(roots);
  });

  it('does not add a parent again that was declined, but does for another starting object', () => {
    const [{ id }] = getScopeSuggestions([root('Line__c')], facts()).root;
    expect(id).toBe('root>parent:Invoice__c.Invoice__c');
    const declined = [id];
    const roots = addRequiredParents([root('Line__c'), root('Line__c', [], 'root-2')], facts({ declined }));
    expect(roots.map(({ children }) => children.length)).toEqual([0, 1]);
    const [suggestion] = getScopeSuggestions([root('Line__c')], facts({ declined })).root;
    expect(suggestion).toMatchObject({ isRequired: true, isSelected: false });
  });

  it('leaves a parent to the choice that was made for how it is matched', () => {
    expect(objectsOf(addRequiredParents([root('Line__c')], facts({ references: { Invoice__c: { mode: 'resolve' } } })))).toEqual([
      'Line__c',
    ]);
  });

  it('offers products and price books without adding them, because the target has its own', () => {
    const roots = addRequiredParents([root('PricebookEntry')], facts());
    expect(objectsOf(roots)).toEqual(['PricebookEntry']);
    expect(list(roots)).toEqual(['parent Pricebook2.Pricebook2Id', 'parent Product2.Product2Id']);
  });

  it('leaves the objects of an existing selection as they are, but not what is added to it', () => {
    const existing = root('Line__c');
    const keptIds = new Set([existing.id]);
    const roots = addRequiredParents([existing, root('Line__c', [], 'root-2')], facts({ keptIds }));
    expect(roots.map(({ children }) => children.length)).toEqual([0, 1]);
    expect(getScopeSuggestions(roots, facts({ keptIds })).root[0]).toMatchObject({ isRequired: true, isSelected: false });
  });

  it('ends for objects that require each other', () => {
    const sourceDescribes = {
      A__c: describeWith('A__c', [required('B__c', 'B__c')]),
      B__c: describeWith('B__c', [required('A__c', 'A__c')]),
    };
    expect(objectsOf(addRequiredParents([root('A__c')], facts({ sourceDescribes })))).toEqual(['A__c', 'B__c', 'A__c']);
  });
});

describe('getParentsAddedWith', () => {
  it('names the parents that come with a suggestion, or null when that is not known yet', () => {
    const [suggestion] = getScopeSuggestions([root('Line__c')], facts({ declined: ['root>parent:Invoice__c.Invoice__c'] })).root;
    const known = { targetDescribes: DESCRIBES };
    expect(getParentsAddedWith(root('Line__c'), suggestion, facts(known))).toEqual(['Account']);
    // The target decides what is required, so nothing is certain without its fields
    expect(getParentsAddedWith(root('Line__c'), suggestion, facts())).toBeNull();
    const { Invoice__c: _unknown, ...sourceDescribes } = DESCRIBES;
    expect(getParentsAddedWith(root('Line__c'), suggestion, facts({ ...known, sourceDescribes }))).toBeNull();
    const [contacts] = getScopeSuggestions([root('Account')], facts()).root;
    const Contact = describeWith('Contact', [lookup('AccountId', ['Account'])]);
    const describes = { ...DESCRIBES, Contact };
    expect(getParentsAddedWith(root('Account'), contacts, facts({ sourceDescribes: describes, targetDescribes: describes }))).toEqual([]);
    const TargetContact = describeWith('Contact', [lookup('AccountId', ['Account']), required('Plan__c', 'Plan__c')]);
    const SourceContact = describeWith('Contact', [lookup('AccountId', ['Account']), lookup('Plan__c', ['Plan__c'])]);
    const differing = { sourceDescribes: { Contact: SourceContact }, targetDescribes: { Contact: TargetContact } };
    expect(getParentsAddedWith(root('Account'), contacts, facts(differing))).toEqual(['Plan__c']);
  });

  it('does not count what is restored as an added parent', () => {
    const [suggestion] = getScopeSuggestions([root('Line__c')], facts({ declined: ['root>parent:Invoice__c.Invoice__c'] })).root;
    const account: ScopeNode = { id: 'account', sobject: 'Account', via: { kind: 'parent', field: 'Account__c' }, children: [] };
    const restored: ScopeNode = {
      id: suggestion.id,
      sobject: 'Invoice__c',
      via: { kind: 'parent', field: 'Invoice__c' },
      children: [account],
    };
    expect(getParentsAddedWith(root('Line__c'), suggestion, facts({ targetDescribes: DESCRIBES }), restored)).toEqual([]);
  });
});

describe('getParentNotes', () => {
  it('names required parents that cannot be offered', () => {
    const getTargetReason = (sobject: string) => (sobject === 'Invoice__c' ? 'You cannot create Invoice__c records' : null);
    expect(getParentNotes([root('Line__c')], facts({ getTargetReason })).root).toEqual([
      { field: 'Invoice__c', objects: ['Invoice__c'], reason: 'You cannot create Invoice__c records' },
      { field: 'Any__c', objects: ['Account', 'Contact'], reason: null },
    ]);
  });

  it('is silent once one of several parents is selected', () => {
    const account: ScopeNode = { id: 'account', sobject: 'Account', via: { kind: 'parent', field: 'Any__c' }, children: [] };
    expect(getParentNotes([root('Line__c', [account])], facts()).root).toEqual([]);
    expect(getParentNotes([root('Line__c')], facts({ references: { Contact: { mode: 'bringAlong' } } })).root).toEqual([]);
  });

  it('knows that a campaign member needs a lead or a contact', () => {
    const CampaignMember = describeWith('CampaignMember', [
      required('CampaignId', 'Campaign'),
      lookup('LeadId', ['Lead']),
      lookup('ContactId', ['Contact']),
    ]);
    const member = (field: string): ScopeNode => ({ id: 'member', sobject: 'CampaignMember', via: { kind: 'child', field }, children: [] });
    const notes = (parent: string, field: string) =>
      getParentNotes([root(parent, [member(field)])], facts({ sourceDescribes: { CampaignMember } })).member;
    expect(notes('Campaign', 'CampaignId')).toEqual([{ field: 'LeadId or ContactId', objects: ['Contact', 'Lead'], reason: null }]);
    expect(notes('Contact', 'ContactId')).toEqual([]);
  });
});

describe('parents that are only selected because they are required', () => {
  const targetFacts = { useSameId: true, historyCounts: {}, sourceDescribes: {}, targetDescribes: {} };
  const getRequiredOnly = (roots: ScopeNode[]) => getRequiredOnlyObjects(roots, facts({ targetDescribes: DESCRIBES }));

  it('are told apart from what the user selected', () => {
    expect(getRequiredOnly(addRequiredParents([root('Line__c')], facts()))).toEqual(['Invoice__c', 'Account']);
    expect(getRequiredOnly(addRequiredParents([root('Line__c'), root('Account', [], 'root-2')], facts()))).toEqual(['Invoice__c']);
  });

  it('are never overwritten by a refresh, unless the user says so', () => {
    const recipe = normalizeRecipe({
      id: 'recipe',
      name: 'Test',
      roots: addRequiredParents([root('Invoice__c')], facts()),
      setup: { requiredParents: ['Account'] },
    });
    const { objects } = applyTargetAction(recipe, 'refresh', targetFacts).recipe;
    expect([objects.Invoice__c.writeMode, objects.Account.writeMode]).toEqual(['upsert', 'insertIfAbsent']);
    const own = { ...recipe, objects: { Account: getActionSettings(recipe, 'Account', 'upsert') } };
    expect(applyTargetAction(own, 'refresh', targetFacts).recipe.objects.Account.writeMode).toBe('upsert');
    expect(getActionSettings(own, 'Account', 'create')).toEqual({ writeMode: 'create', matchKeys: [] });
  });

  it('stay so while it is not known what is required', () => {
    const optional: ScopeNode = { id: 'optional', sobject: 'Contact', via: { kind: 'parent', field: 'Contact__c' }, children: [] };
    const [line] = addRequiredParents([root('Line__c')], facts());
    const roots = [{ ...line, children: [...line.children, optional] }];
    expect(getRequiredOnly(roots)).toEqual(['Invoice__c', 'Account']);
    const unknown = ['Invoice__c', 'Account', 'Contact'];
    expect(getRequiredOnlyObjects(roots, null)).toEqual(unknown);
    expect(getRequiredOnlyObjects(roots, facts({ targetDescribes: {} }))).toEqual(unknown);
    expect(getRequiredOnlyObjects(roots, facts({ sourceDescribes: {}, targetDescribes: DESCRIBES }))).toEqual(unknown);
    expect(getRequiredOnlyObjects([...roots, root('Contact', [], 'root-2')], null)).toEqual(['Invoice__c', 'Account']);
  });

  it('keep the values of the target, and their children are linked to them', async () => {
    const world = buildWorld();
    const [existing] = world.target.seed('Account', [{ Name: 'Acme 0', Industry: 'Changed in the target' }]);
    const parent: ScopeNode = { id: 'parent', sobject: 'Account', via: { kind: 'parent', field: 'Account__c' }, children: [] };
    const recipe = buildRecipe({
      roots: [root('Detail__c', [parent])],
      objects: { Account: { writeMode: 'insertIfAbsent', matchKeys: [{ kind: 'fields', fields: ['Name'] }] } },
    });
    const controller = await createController(world, recipe);
    await controller.extract();
    await approveAndLoad(controller);
    expect(byName(world.target, 'Account', 'Name', 'Acme 0').Industry).toBe('Changed in the target');
    expect(byName(world.target, 'Detail__c', 'Name', 'Detail 0').Account__c).toBe(existing);
    expect(world.target.rows('Account')).toHaveLength(3);
  });
});

describe('an action the user chose without match keys', () => {
  const same = { useSameId: true, historyCounts: {}, sourceDescribes: {}, targetDescribes: {} };
  const unrelated = { ...same, useSameId: false };
  const recipe = normalizeRecipe({ id: 'recipe', name: 'Test', roots: [root('Account')], setup: { action: 'refresh' } });
  const chosen = { ...recipe, objects: { Account: getActionSettings(recipe, 'Account', 'insertIfAbsent') } };
  const SAME_ID = [{ kind: 'sameId' as const }, { kind: 'previousRun' as const }];

  it('gets them for the orgs it is used with, also when the recipe is opened for others', () => {
    const applied = applyTargetAction(chosen, 'refresh', same);
    expect(applied.recipe.objects.Account).toEqual({ writeMode: 'insertIfAbsent', matchKeys: SAME_ID });
    expect(applied.statuses.Account).toBe('own');
    const reopened = normalizeRecipe(JSON.parse(JSON.stringify(applied.recipe)));
    expect(getOwnObjectSettings(reopened)).toEqual({ Account: { writeMode: 'insertIfAbsent' } });
    const other = applyTargetAction(reopened, 'create', unrelated);
    expect(other.recipe.objects.Account).toEqual({ writeMode: 'insertIfAbsent', matchKeys: [] });
    expect(other.statuses.Account).toBe('noKey');
  });

  it('keeps the match field the user chose', () => {
    const matchKeys = [{ kind: 'fields' as const, fields: ['Name'] }];
    const own = { ...recipe, objects: { Account: { writeMode: 'upsert' as const, matchKeys } } };
    expect(getActionSettings(own, 'Account', 'insertIfAbsent')).toEqual({ writeMode: 'insertIfAbsent', matchKeys });
  });

  it('is not matched on the record Id of other orgs, but still on fields', () => {
    const fields = { kind: 'fields' as const, fields: ['Name'] };
    expect(
      withoutSameIdKeys({
        Account: { writeMode: 'upsert', matchKeys: SAME_ID },
        Contact: { writeMode: 'upsert', matchKeys: [{ kind: 'sameId' }, fields] },
        Case: { writeMode: 'create', matchKeys: [] },
      }),
    ).toEqual({
      Account: { writeMode: 'upsert' },
      Contact: { writeMode: 'upsert', matchKeys: [fields] },
      Case: { writeMode: 'create', matchKeys: [] },
    });
  });
});

it('counts a relation with the filter it is restored with', async () => {
  const { source } = buildWorld();
  const relation = { kind: 'child' as const, sobject: 'Contact', field: 'AccountId' };
  const count = async (via?: ScopeNode['via']) =>
    Object.values(await new ScopeCounter(source).countRelated(root('Account'), [{ ...relation, via }]))[0];
  const all = await count();
  const some = await count({ kind: 'child', field: 'AccountId', limitPerParent: 1 });
  expect(all.status === 'counted' && some.status === 'counted' && some.count < all.count).toBe(true);
});

it('keeps what was declined in the recipe', () => {
  const recipe = normalizeRecipe({
    id: 'recipe',
    name: 'Test',
    roots: [root('Line__c')],
    setup: { declinedParents: ['root>parent:Invoice__c.Invoice__c'] },
  });
  const applied = applyTargetAction(recipe, 'create', { useSameId: false, historyCounts: {}, sourceDescribes: {}, targetDescribes: {} });
  expect(normalizeRecipe(applied.recipe).setup?.declinedParents).toEqual(['root>parent:Invoice__c.Invoice__c']);
  expect(normalizeRecipe({ ...recipe, setup: { declinedParents: [] } }).setup).toEqual({});
});

it('counts a relation of an object that is not a starting object', async () => {
  const { source, ids } = buildWorld();
  const contacts: ScopeNode = { id: 'contacts', sobject: 'Contact', via: { kind: 'child', field: 'AccountId' }, children: [] };
  const accounts: ScopeNode = {
    id: 'accounts',
    sobject: 'Account',
    via: { kind: 'root', ids: ids.accounts.slice(0, 2) },
    children: [contacts],
  };
  const counts = await new ScopeCounter(source).countRelated(
    [accounts, contacts],
    [{ kind: 'parent', sobject: 'Account', field: 'AccountId' }],
  );
  expect(counts).toEqual({ 'contacts>parent:Account.AccountId': { status: 'counted', count: 2, certain: true } });
});
