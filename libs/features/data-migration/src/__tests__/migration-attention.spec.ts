import { normalizeRecipe } from '@jetstream/data-migration-engine';
import { getAttentionItems } from '../migration-attention';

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
      ['warning', 'User', 'User lookups: 3 of 9 records not found', 'Owner is set to me@example.com, other user fields are left blank'],
      ['warning', 'Account', 'Account lookups: 4 of 4 records not found', 'Lookups are left blank'],
    ]);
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
