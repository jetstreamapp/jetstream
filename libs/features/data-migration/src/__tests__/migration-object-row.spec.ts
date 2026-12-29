import type { LedgerReference, ObjectPlan, ObjectSettings } from '@jetstream/data-migration-engine';
import { DEFAULT_OBJECT_SETTINGS, normalizeRecipe } from '@jetstream/data-migration-engine';
import {
  addLookupUses,
  countBlockedLookups,
  describeAction,
  describeMatchRule,
  getNeededReferences,
  getObjectExceptions,
  getOpenLookups,
  omitExcludedFields,
  type LookupUse,
} from '../migration-object-row';

const settings = (changes: Partial<ObjectSettings> = {}): ObjectSettings => ({ ...DEFAULT_OBJECT_SETTINGS, ...changes });
const field = (source: string) => ({ source }) as ObjectPlan['fields'][number];
const buildPlan = (changes: Partial<ObjectPlan> = {}) =>
  ({
    sobject: 'Contact',
    settings: settings(),
    fields: [field('AccountId'), field('OwnerId'), field('Email')],
    candidateFields: [field('AccountId'), field('OwnerId'), field('Email'), field('Phone')],
    masks: [],
    dropped: [],
    ...changes,
  }) as ObjectPlan;
const buildRecipe = (changes = {}) =>
  normalizeRecipe({
    id: 'recipe',
    name: 'Recipe',
    roots: [{ id: 'root', sobject: 'Contact', via: { kind: 'root' }, children: [] }],
    ...changes,
  });

describe('describeMatchRule', () => {
  it('says in words how records are matched', () => {
    expect(describeMatchRule(settings({ writeMode: 'create' })).rule).toBe('Existing records are not checked');
    expect(describeMatchRule(settings({ writeMode: 'upsert', matchKeys: [] })).rule).toBeNull();
    expect(
      describeMatchRule(
        settings({
          writeMode: 'upsert',
          matchKeys: [{ kind: 'fields', fields: ['LastName', 'Email'] }, { kind: 'previousRun' }],
          onAmbiguous: 'oldest',
        }),
      ),
    ).toEqual({ rule: 'LastName + Email, then previously migrated records', ambiguous: 'Multiple matches: use oldest' });
    expect(describeMatchRule(settings({ writeMode: 'update', matchKeys: [{ kind: 'sameId' }] })).rule).toBe('The same record Id');
    expect(describeAction(settings({ writeMode: 'insertIfAbsent' }))).toBe('Insert missing');
  });
});

describe('getOpenLookups', () => {
  const uses = new Map<string, LookupUse>();
  const reference = (sobject: string, state: LedgerReference['state'], usedBy: Record<string, number>) => ({ sobject, state, usedBy });
  addLookupUses(uses, [
    reference('Account', 'unresolved', { 'Contact.AccountId': 2, 'Case.AccountId': 7 }),
    reference('Account', 'unresolved', { 'Contact.AccountId': 1, 'Contact.NotCopied__c': 4 }),
  ]);
  addLookupUses(uses, [reference('User', 'inactive', { 'Contact.OwnerId': 5 })]);
  const getLookups = (recipe: Record<string, unknown> = {}) => getOpenLookups(buildRecipe(recipe), buildPlan(), Array.from(uses.values()));

  it('counts the copied lookups of the object itself', () => {
    expect(getLookups()).toEqual([
      { referencedObject: 'Account', count: 3 },
      { referencedObject: 'User', count: 5 },
    ]);
  });

  it('leaves out what the user has settled', () => {
    expect(
      getLookups({
        users: { onInactive: 'keep' },
        references: { Account: { onUnresolved: 'fixed', fixedTargetId: '001000000000001AAA' } },
      }),
    ).toEqual([]);
    expect(getLookups({ references: { Account: { onUnresolved: 'fixed' } } })).toContainEqual({ referencedObject: 'Account', count: 3 });
  });
});

describe('getObjectExceptions', () => {
  const NOTHING = {
    objectPlan: buildPlan(),
    problems: [],
    counts: { pending: 3 },
    historyGap: undefined,
    openLookups: [],
    outdatedMasks: [],
    isMatchNotUnique: false,
  };

  it('is empty for an object that is copied as it is', () => {
    expect(getObjectExceptions(NOTHING)).toEqual([]);
  });

  it('lists everything that is different, errors first', () => {
    const exceptions = getObjectExceptions({
      objectPlan: buildPlan({
        settings: settings({ fields: { mode: 'allExcept', names: ['Phone'] }, constants: { Status__c: 'New' }, blanks: 'clear' }),
        masks: [
          { field: 'Email', kind: 'fakeEmail' },
          { field: 'NotCopied__c', kind: 'blank' },
        ],
      }),
      problems: [
        { severity: 'warning', message: 'A note' },
        { severity: 'warning', field: 'Email', message: 'Masked' },
        { severity: 'error', message: 'Wrong' },
      ],
      counts: { needsDecision: 1, unknown: 1, failed: 2, created: 4 },
      historyGap: { sobject: 'Contact', missing: 4, total: 5, key: '' },
      openLookups: [{ referencedObject: 'Account', count: 1 }],
      outdatedMasks: [],
      isMatchNotUnique: false,
    });
    expect(exceptions.map(({ severity, label }) => `${severity}: ${label}`)).toEqual([
      'error: 1 error',
      'error: 4 not migrated before',
      'warning: 2 need a decision',
      'warning: 2 failed',
      'warning: 1 lookup not found',
      'warning: 1 warning',
      'info: 1 field excluded',
      'info: 1 field masked',
      'info: 1 fixed value',
      'info: 1 note',
      'info: Blanks clear values',
    ]);
  });

  it('counts fields that cannot be copied, but not the ones the user replaced or excluded', () => {
    const dropped = ['Missing__c', 'Phone', 'Status__c'].map((name) => ({ field: name, label: name, reason: 'Reason' }));
    const objectPlan = buildPlan({
      settings: settings({ fields: { mode: 'allExcept', names: ['Phone'] }, constants: { Status__c: 'New' } }),
      dropped,
    });
    expect(getObjectExceptions({ ...NOTHING, objectPlan }).map(({ severity, label }) => `${severity}: ${label}`)).toEqual([
      'warning: 1 field not copied',
      'info: 1 field excluded',
      'info: 1 fixed value',
    ]);
  });

  it('has a badge for a match field that is not unique', () => {
    expect(getObjectExceptions({ ...NOTHING, isMatchNotUnique: true })).toMatchObject([
      { severity: 'warning', label: 'Match field not unique' },
    ]);
  });

  it('leaves out settings of an excluded field, which do nothing', () => {
    const changes = {
      valueMap: { Phone: { a: 'b' }, Email: { a: 'b' } },
      fieldMap: { Phone: 'Other__c' },
      remapIdsInFields: ['Phone'],
      masks: [{ field: 'Phone', kind: 'blank' as const }],
    };
    const objectPlan = buildPlan({ settings: settings({ ...changes, fields: { mode: 'allExcept', names: ['Phone'] } }) });
    expect(getObjectExceptions({ ...NOTHING, objectPlan }).map(({ label }) => label)).toEqual([
      '1 field excluded',
      '1 field with replaced values',
    ]);
    expect(omitExcludedFields(objectPlan.settings)).toMatchObject({
      valueMap: { Email: { a: 'b' } },
      fieldMap: {},
      remapIdsInFields: [],
      masks: [],
    });
  });
});

describe('getNeededReferences', () => {
  it('has the objects a copied lookup needs a record of', () => {
    const uses = new Map<string, LookupUse>();
    addLookupUses(uses, [
      { sobject: 'Account', state: 'unresolved', usedBy: { 'Contact.AccountId': 1 } },
      { sobject: 'Product2', state: 'unresolved', usedBy: { 'Contact.NotCopied__c': 1 } },
      { sobject: 'User', state: 'inactive', usedBy: { 'Contact.OwnerId': 1 } },
    ]);
    const objects = { Contact: buildPlan() };
    expect(Array.from(getNeededReferences(buildRecipe(), objects, Array.from(uses.values())))).toEqual(['Account', 'User']);
    const recipe = buildRecipe({ users: { onInactive: 'keep' } });
    expect(Array.from(getNeededReferences(recipe, objects, Array.from(uses.values())))).toEqual(['Account']);
  });
});

describe('countBlockedLookups', () => {
  const uses: LookupUse[] = [
    { sobject: 'Contact', field: 'AccountId', referencedObject: 'Account', state: 'unresolved', count: 4 },
    { sobject: 'Contact', field: 'OwnerId', referencedObject: 'User', state: 'unresolved', count: 2 },
    { sobject: 'Contact', field: 'NotCopied__c', referencedObject: 'Account', state: 'unresolved', count: 9 },
  ];
  const required = buildPlan({
    fields: ['AccountId', 'OwnerId'].map((source) => ({ source, required: true })) as ObjectPlan['fields'],
  });
  const count = (sobject: string, plan: ObjectPlan, recipe = {}) =>
    countBlockedLookups(buildRecipe(recipe), { Contact: plan }, uses, sobject);

  it('counts the records with a required lookup that would be left blank', () => {
    expect(count('Account', required)).toEqual({ count: 4, isExact: true });
    expect(count('Account', buildPlan())).toEqual({ count: 0, isExact: true });
    expect(count('User', required, { users: { onUnresolved: 'empty' } }).count).toBe(2);
    expect(count('User', required).count).toBe(0);
  });

  it('counts every copied lookup when they block, and none when the source Id is kept or existing records are used', () => {
    expect(count('Account', buildPlan(), { references: { Account: { onUnresolved: 'block' } } }).count).toBe(4);
    expect(count('Account', required, { references: { Account: { onUnresolved: 'keep' } } }).count).toBe(0);
    expect(count('Account', { ...required, settings: settings({ writeMode: 'useExisting' }) }).count).toBe(0);
    expect(count('Account', { ...required, settings: settings({ writeMode: 'upsert' }) })).toEqual({ count: 4, isExact: false });
  });
});
