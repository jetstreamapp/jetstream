import { normalizeRecipe } from '@jetstream/data-migration-engine';
import { getAttentionItems, getContinueState } from '../migration-attention';

function buildRecipe(overrides: Record<string, unknown> = {}) {
  return normalizeRecipe({
    schemaVersion: 1,
    id: 'recipe',
    name: 'Recipe',
    roots: [{ id: 'root', sobject: 'Contact', via: { kind: 'root' }, children: [] }],
    ...overrides,
  });
}

const PLAN = { order: ['Contact'], problems: [] };
const getItems = (options: Partial<Parameters<typeof getAttentionItems>[0]>) =>
  getAttentionItems({ recipe: buildRecipe(), plan: PLAN, references: {}, runningUser: 'me@example.com', ...options });

describe('getAttentionItems', () => {
  it('is empty when every lookup was found', () => {
    expect(getItems({ references: { User: { resolved: 3 }, Account: { resolved: 10 } } })).toEqual([]);
  });

  it('says how many lookups were not found and what happens to them by default', () => {
    const items = getItems({ references: { User: { resolved: 6, unresolved: 2, inactive: 1 }, Account: { ambiguous: 4 } } });
    expect(items.map(({ severity, sobject, message, outcome }) => [severity, sobject, message, outcome])).toEqual([
      [
        'warning',
        'User',
        'User lookups: 2 not found and 1 inactive of 9 users',
        'New records: owner is set to me@example.com, other user fields are left blank. Existing records keep their users',
      ],
      ['warning', 'Account', 'Account lookups: 4 of 4 records not found', 'Lookups are left blank'],
    ]);
  });

  it('only says not found of users that were not', () => {
    const getMessage = (User: Record<string, number>) => getItems({ references: { User } })[0].message;
    expect(getMessage({ resolved: 6, inactive: 1 })).toBe('User lookups: 1 inactive of 7 users');
    expect(getMessage({ resolved: 6, unresolved: 1 })).toBe('User lookups: 1 of 7 records not found');
  });

  it('counts inactive users as found when records may be assigned to them', () => {
    const recipe = buildRecipe({ users: { onInactive: 'keep' } });
    expect(getItems({ recipe, references: { User: { inactive: 5 } } })).toEqual([]);
  });

  it('is an error when one record is to be used but none was selected, until one is', () => {
    const references = { Account: { unresolved: 1 }, User: { unresolved: 1 } };
    const missing = buildRecipe({ users: { onUnresolved: 'fixed' }, references: { Account: { onUnresolved: 'fixed' } } });
    expect(getItems({ recipe: missing, references }).map(({ severity }) => severity)).toEqual(['error', 'error']);
    const chosen = buildRecipe({
      users: { onUnresolved: 'fixed', fixedTargetId: '005000000000001AAA' },
      references: { Account: { onUnresolved: 'fixed', fixedTargetId: '001000000000001AAA' } },
    });
    expect(getItems({ recipe: chosen, references })).toEqual([]);
  });

  it('ignores a missing record that no lookup needs', () => {
    const recipe = buildRecipe({ references: { Account: { onUnresolved: 'fixed' } } });
    expect(getItems({ recipe, references: { Account: { resolved: 2 } } })).toEqual([]);
  });

  it('lists errors first, links only to objects that have settings and leaves out general notes', () => {
    const items = getItems({
      plan: {
        order: ['Contact'],
        problems: [
          { severity: 'warning', sobject: 'Contact', message: 'A note' },
          { severity: 'warning', sobject: 'Contact', field: 'Email', message: 'Email is masked' },
          { severity: 'error', sobject: 'Contact', message: 'Nothing to match on' },
          { severity: 'error', sobject: 'Missing__c', message: 'Does not exist' },
        ],
      },
    });
    expect(items.map(({ message, sobject }) => [message, sobject])).toEqual([
      ['Nothing to match on', 'Contact'],
      ['Does not exist', null],
      ['Email is masked', 'Contact'],
    ]);
  });
});

describe('selected Ids that were not read', () => {
  it('are a warning that names the first ones and blocks nothing', () => {
    const first = ['001000000000001AAA', '001000000000002AAA'];
    const items = getItems({ missingIds: { root: { sobject: 'Account', selected: 6000, missing: 1000, first } } });
    expect(items).toEqual([
      expect.objectContaining({
        severity: 'warning',
        opens: null,
        message: `1,000 of the 6,000 selected Account records were not found: ${first.join(', ')} and 998 more`,
      }),
    ]);
  });

  it('stops at a match field that was masked when it was read, and leads to reading again', () => {
    const problem = {
      severity: 'error' as const,
      sobject: 'Contact',
      field: 'Email',
      message: 'Contact.Email was masked when it was read',
    };
    const items = getItems({ storedProblems: [problem] });
    expect(items).toMatchObject([{ severity: 'error', sobject: 'Contact', opens: 'object', needsNewRead: true, message: problem.message }]);
    // The plan says the same about a field that is still masked
    const plan = { order: ['Contact'], problems: [{ ...problem, message: 'Contact.Email is masked' }] };
    expect(getItems({ plan, storedProblems: [problem] }).map(({ message }) => message)).toEqual(['Contact.Email is masked']);
  });

  it('warns about a match field that is not unique in the target', () => {
    expect(getItems({ notUnique: { Contact: 'LastName is not unique' } })).toMatchObject([
      { severity: 'warning', sobject: 'Contact', opens: 'object', message: 'LastName is not unique' },
    ]);
  });

  it('only asks for what a copied lookup needs, once that is known', () => {
    const recipe = buildRecipe({ users: { onUnresolved: 'fixed' } });
    const references = { User: { unresolved: 2 }, Account: { unresolved: 1 } };
    expect(getItems({ recipe, references, neededReferences: null }).map(({ severity }) => severity)).toEqual(['error', 'warning']);
    expect(getItems({ recipe, references, neededReferences: new Set(['Account']) })).toMatchObject([
      { severity: 'warning', sobject: 'Account' },
    ]);
    expect(getItems({ recipe, references, neededReferences: new Set(['User']) })).toMatchObject([{ severity: 'error', sobject: 'User' }]);
  });

  it('is an error when it could not be checked what was migrated before', () => {
    const items = getItems({ historyError: 'Storage failed' });
    expect(items).toMatchObject([{ severity: 'error', opens: null, retriesHistory: true }]);
    expect(items[0].message).toContain('Storage failed');
  });

  it('says how many records are blocked although lookups are left blank', () => {
    const references = { Account: { unresolved: 3 } };
    const getOutcome = (blocked: { count: number; isExact: boolean }) =>
      getItems({ references, blockedLookups: { Account: blocked } })[0].outcome;
    expect(getOutcome({ count: 0, isExact: true })).toBe('Lookups are left blank');
    expect(getOutcome({ count: 1, isExact: true })).toBe(
      '1 record will be blocked, because the lookup is required. Other lookups are left blank',
    );
    expect(getOutcome({ count: 1200, isExact: false })).toBe(
      'Up to 1,200 records will be blocked, because the lookup is required. Other lookups are left blank',
    );
    const recipe = buildRecipe({ users: { onUnresolved: 'block' } });
    const blockedLookups = { User: { count: 5, isExact: true } };
    expect(getItems({ recipe, references: { User: { unresolved: 1 } }, blockedLookups })[0].outcome).toBe('5 records will be blocked');
  });

  it('says that existing records keep their record type and queue', () => {
    const references = { RecordType: { unresolved: 1 }, Group: { unresolved: 1 } };
    const outcomes = getItems({ references }).map(({ outcome }) => outcome);
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toContain('New records: the default record type is used. Existing records keep theirs');
    expect(outcomes).toContainEqual(
      expect.stringMatching(/^New records: owner is set to .+, other lookups are left blank\. Existing records keep theirs$/),
    );
  });

  it('stops at an object that was added but not read, instead of talking about its lookups', () => {
    const items = getItems({ references: { Account: { unresolved: 3 } }, unreadObjects: ['Account'] });
    expect(items).toMatchObject([{ severity: 'error', opens: null, readsNow: true }]);
    expect(items[0].message).toContain('Account');
  });

  it('leads to the selection for an error in the selection of an object that has settings', () => {
    const problem = {
      severity: 'error' as const,
      sobject: 'Contact',
      field: 'Missing__c',
      message: 'Does not exist',
      code: 'SELECTION' as const,
    };
    expect(getItems({ plan: { order: ['Contact'], problems: [problem] } })).toMatchObject([{ severity: 'error', opens: null }]);
  });
});

describe('getContinueState', () => {
  const NOTHING = { items: [], readOnlyReason: null, busy: null, isSaving: false, isCheckingHistory: false };
  const [error] = getItems({ plan: { order: [], problems: [{ severity: 'error', message: 'Wrong' }] } });
  const [warning] = getItems({ references: { Account: { unresolved: 1 } } });

  it.each([
    ['nothing', {}, true],
    ['a warning', { items: [warning] }, true],
    ['an error', { items: [error] }, false],
    ['a read-only migration', { readOnlyReason: 'Production' }, false],
    ['a running stage', { busy: 'Matching records' }, false],
    ['a setting that is saved', { isSaving: true }, false],
    ['the history', { isCheckingHistory: true }, false],
  ])('shows a reason exactly when the review cannot be opened: %s', (_label, change, expected) => {
    const { canContinue, errors, waitingFor } = getContinueState({ ...NOTHING, ...change });
    expect(canContinue).toBe(expected);
    expect(!errors.length && !waitingFor).toBe(expected);
  });
});
