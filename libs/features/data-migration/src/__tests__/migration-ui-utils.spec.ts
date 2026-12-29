import { normalizeRecipe } from '@jetstream/data-migration-engine';
import {
  describeObjectRules,
  describeReadProgress,
  formatDuration,
  parseRecipeFile,
  parseRecordIds,
  removeFixedTargets,
} from '../migration-ui-utils';

const RECIPE = {
  schemaVersion: 1,
  id: 'recipe',
  name: 'Recipe',
  roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
};

describe('describeObjectRules', () => {
  it('lists everything that changes a value, and removes only the one that is asked for', () => {
    const settings = {
      constants: { Status__c: 'New', Region__c: null },
      valueMap: { Industry: { Tech: 'Technology', Old: '' } },
      fieldMap: { Legacy__c: 'Current__c' },
      remapIdsInFields: ['Notes__c'],
      blanks: 'clear' as const,
    };
    const rules = describeObjectRules(settings);
    expect(rules.map(({ label }) => label)).toEqual([
      'Status__c is always set to "New"',
      'Region__c is always set to blank',
      'Industry: "Tech" becomes "Technology", "Old" becomes blank',
      'Legacy__c is copied to Current__c',
      'Record Ids inside the text of Notes__c are replaced',
      'Blank values clear the value of an existing record',
    ]);
    expect(rules[0].remove(settings)).toEqual({ constants: { Region__c: null } });
    expect(rules[5].remove(settings)).toEqual({ blanks: 'skip' });
  });

  it('is empty for an object without rules', () => {
    expect(describeObjectRules({})).toEqual([]);
  });
});

describe('parseRecipeFile', () => {
  it('reads a recipe', () => {
    expect(parseRecipeFile(JSON.stringify(RECIPE))).toMatchObject({ id: 'recipe', roots: [{ sobject: 'Account' }] });
  });

  it('says what is wrong with a file that is not one', () => {
    expect(() => parseRecipeFile('Id,Name')).toThrow('This file is not a recipe');
    expect(() => parseRecipeFile('{"name": 1}')).toThrow('This recipe is not complete');
  });
});

describe('parseRecordIds', () => {
  it('finds Ids in lists, conditions and links, once each', () => {
    const { ids, invalid } = parseRecordIds(
      [
        '001000000000001AAA, 001000000000001AAA',
        "'001000000000002AAA'",
        'https://example.lightning.force.com/lightning/r/Account/001000000000003AAA/view',
      ].join('\n'),
    );
    expect(ids).toEqual(['001000000000001AAA', '001000000000002AAA', '001000000000003AAA']);
    expect(invalid).toEqual([]);
  });

  it('reports lines without an Id', () => {
    expect(parseRecordIds('Acme\n001000000000001AAA\n\n')).toEqual({ ids: ['001000000000001AAA'], invalid: ['Acme'] });
  });
});

describe('removeFixedTargets', () => {
  it('drops the records of the previous target org and keeps the rest', () => {
    const recipe = normalizeRecipe({
      ...RECIPE,
      users: { fixedTargetId: '005000000000001AAA' },
      references: { Campaign: { mode: 'resolve', onUnresolved: 'fixed', fixedTargetId: '701000000000001AAA' } },
    });
    const { users, references } = removeFixedTargets(recipe);
    expect(users.fixedTargetId).toBeUndefined();
    expect(references.Campaign).toMatchObject({ mode: 'resolve', onUnresolved: 'fixed' });
    expect(references.Campaign.fixedTargetId).toBeUndefined();
  });

  it('drops record Ids used as fixed values, and keeps other fixed values', () => {
    const recipe = normalizeRecipe({
      ...RECIPE,
      objects: { Account: { constants: { Partner__c: '001000000000001AAA', Status__c: 'New', Region__c: 'InternationalEU' } } },
    });
    expect(removeFixedTargets(recipe).objects.Account.constants).toEqual({ Status__c: 'New', Region__c: 'InternationalEU' });
  });
});

describe('formatDuration', () => {
  it('rounds to what a person would say', () => {
    expect(formatDuration(20_000)).toBe('less than a minute');
    expect(formatDuration(60_000)).toBe('about 1 minute');
    expect(formatDuration(95 * 60_000)).toBe('about 1 hour 35 minutes');
  });
});

describe('describeReadProgress', () => {
  const getLabel = (sobject: string) => (sobject === 'Contact' ? 'Contact label' : sobject);

  it('says what is read and how far it got', () => {
    expect(describeReadProgress(null, getLabel)).toBe('Starting…');
    expect(describeReadProgress({ phase: 'extracting', step: 'extract', sobject: 'Contact', done: 0 }, getLabel)).toBe(
      'Reading Contact label records…',
    );
    expect(describeReadProgress({ phase: 'extracting', step: 'extract', sobject: 'Contact', done: 1200 }, getLabel)).toBe(
      'Reading Contact label records: 1,200 read',
    );
    expect(describeReadProgress({ phase: 'extracting', step: 'history', sobject: 'Contact', done: 200 }, getLabel)).toMatch(
      /^Looking for .+ records that were migrated before: 200 checked$/,
    );
    expect(describeReadProgress({ phase: 'extracting', step: 'resolve', sobject: 'User', done: 14 }, getLabel)).toBe(
      'Matching User lookups in the target org: 14 checked',
    );
  });
});
