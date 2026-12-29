import type { ScopeNode, ScopeTotal } from '@jetstream/data-migration-engine';
import { vi } from 'vitest';
import { clearRecordIds, describeNodeCount, describeScopeTotal, getLimitStatus, getScopeProblem } from '../migration-scope-utils';

vi.mock('@jetstream/ui-core', () => ({ isValidWhereClause: (where: string) => !where.includes('??') }));

const contacts: ScopeNode = { id: 'root>child', sobject: 'Contact', via: { kind: 'child', field: 'AccountId' }, children: [] };
const accounts: ScopeNode = { id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [contacts] };

function withVia(via: Partial<Extract<ScopeNode['via'], { kind: 'root' }>>): ScopeNode[] {
  return [{ ...accounts, via: { kind: 'root', ...via } }];
}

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

function total(overrides: Partial<ScopeTotal>): ScopeTotal {
  return { minimum: 10, certainMinimum: 10, maximum: 10, certain: true, ceiling: null, uncounted: [], ...overrides };
}

describe('describeScopeTotal', () => {
  it.each<[string, Partial<ScopeTotal>, string[]]>([
    ['10 records', {}, []],
    ['1 record', { minimum: 1, maximum: 1 }, []],
    ['About 10 records', { certain: false }, []],
    ['Up to 1,500 records', { maximum: 1500 }, []],
    ['About 1,500 records', { maximum: 1500, certain: false }, []],
    ['About 10 records, 1 object not counted yet', { maximum: null, certain: false, uncounted: ['Case'] }, []],
    ['Up to 6,000 records', { minimum: 0, maximum: 6000, uncounted: ['Account'] }, []],
    ['At least 1,240 records, 2 objects not counted yet', { minimum: 1240, maximum: null, uncounted: ['Case', 'Task'] }, []],
    ['2 objects not counted yet', { minimum: 0, maximum: null, uncounted: ['Case', 'Task'] }, []],
    ['At least 10 records, 1 object not counted yet', {}, ['Product2']],
  ])('says %s', (expected, overrides, broughtAlong) => {
    expect(describeScopeTotal(total(overrides), broughtAlong)).toBe(expected);
  });
});

describe('describeNodeCount', () => {
  it('tells exact, approximate and missing counts apart', () => {
    expect(describeNodeCount({ status: 'counted', count: 1, certain: true })).toBe('1 record');
    expect(describeNodeCount({ status: 'counted', count: 1200, certain: false })).toBe('About 1,200 records');
    expect(describeNodeCount({ status: 'unknown', upTo: 6000 })).toBe('Up to 6,000 records');
    expect(describeNodeCount({ status: 'unknown' })).toBe('Counted when read');
  });
});

describe('getLimitStatus', () => {
  it('is only over the limit when that is certain', () => {
    expect(getLimitStatus(null, 10)).toBe('within');
    expect(getLimitStatus(total({}), 10)).toBe('within');
    expect(getLimitStatus(total({ minimum: 11, certainMinimum: 11, maximum: null }), 10)).toBe('over');
    expect(getLimitStatus(total({ minimum: 11, maximum: 11 }), 10)).toBe('maybe');
    expect(getLimitStatus(total({ maximum: 11 }), 10)).toBe('maybe');
  });

  it('says when the read could still reach the limit, unless something rules that out', () => {
    expect(getLimitStatus(total({ maximum: null }), 2000)).toBe('unsure');
    expect(getLimitStatus(total({ certain: false }), 2000)).toBe('unsure');
    expect(getLimitStatus(total({ certain: false, ceiling: 2001 }), 2000)).toBe('unsure');
    expect(getLimitStatus(total({ certain: false, ceiling: 100 }), 2000)).toBe('within');
    expect(getLimitStatus(total({ ceiling: 10 }), 2000, ['Product2'])).toBe('unsure');
  });
});
