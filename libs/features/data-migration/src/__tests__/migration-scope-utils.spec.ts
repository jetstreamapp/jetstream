import type { ScopeNode } from '@jetstream/data-migration-engine';
import { normalizeRecipe } from '@jetstream/data-migration-engine';
import { vi } from 'vitest';
import {
  addHistoryDefaults,
  clearRecordIds,
  getHistoryExceptions,
  getScopeProblem,
  hasHistoryDefault,
  removeHistoryDefaults,
} from '../migration-scope-utils';

vi.mock('@jetstream/ui-core', () => ({ isValidWhereClause: (where: string) => !where.includes('??') }));

const contacts: ScopeNode = { id: 'root>child', sobject: 'Contact', via: { kind: 'child', field: 'AccountId' }, children: [] };
const accounts: ScopeNode = { id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [contacts] };

function withVia(via: Partial<Extract<ScopeNode['via'], { kind: 'root' }>>): ScopeNode[] {
  return [{ ...accounts, via: { kind: 'root', ...via } }];
}

function createRecipe(objects = {}) {
  return normalizeRecipe({ id: 'recipe', name: 'Recipe', roots: [accounts], objects });
}

const history = { writeMode: 'upsert' as const, matchKeys: [{ kind: 'previousRun' as const }] };

describe('getScopeProblem', () => {
  it('accepts all records, a filter with a limit, and Ids', () => {
    expect(getScopeProblem([accounts])).toBeNull();
    expect(getScopeProblem(withVia({ where: "Industry = 'Technology'", limit: 10 }))).toBeNull();
    expect(getScopeProblem(withVia({ ids: ['001000000000001AAA'] }))).toBeNull();
  });

  it.each([0, -1, 1.5, Number.NaN])('does not read a limit of %s as no limit', (limit) => {
    expect(getScopeProblem(withVia({ limit }))).toContain('record limit for Account');
    const child: ScopeNode = { ...contacts, via: { kind: 'child', field: 'AccountId', limitPerParent: limit } };
    expect(getScopeProblem([{ ...accounts, children: [child] }])).toContain('record limit for Contact');
  });

  it('names what is missing', () => {
    expect(getScopeProblem([])).toBe('Select an object');
    expect(getScopeProblem(withVia({ ids: [] }))).toContain('record Ids for Account');
    expect(getScopeProblem(withVia({ where: '??' }))).toContain('filter for Account');
  });
});

describe('clearRecordIds', () => {
  it('leaves an empty list to fill in instead of selecting every record', () => {
    const roots = clearRecordIds(withVia({ ids: ['001000000000001AAA'] }));
    expect(getScopeProblem(roots)).toContain('record Ids');
  });
});

describe('previously migrated records', () => {
  it('only sets objects without their own action, and names the others', () => {
    const recipe = addHistoryDefaults(createRecipe({ Account: { writeMode: 'create' }, Contact: { blanks: 'clear' } }));
    expect(recipe.objects.Account).toEqual({ writeMode: 'create' });
    expect(recipe.objects.Contact).toEqual({ blanks: 'clear', ...history });
    expect(getHistoryExceptions(recipe, true)).toEqual(['Account']);
  });

  it('removes what it set on an earlier migration and keeps everything else', () => {
    const recipe = removeHistoryDefaults(createRecipe({ Account: { ...history, blanks: 'clear' }, Contact: { writeMode: 'create' } }));
    expect(recipe.objects).toEqual({ Account: { blanks: 'clear' }, Contact: { writeMode: 'create' } });
    expect(hasHistoryDefault(recipe)).toBe(false);
  });

  it('names an object whose own action still matches on history when the option is off', () => {
    const recipe = createRecipe({ Account: { writeMode: 'update', matchKeys: history.matchKeys } });
    expect(removeHistoryDefaults(recipe).objects).toEqual(recipe.objects);
    expect(getHistoryExceptions(recipe, false)).toEqual(['Account']);
  });
});
