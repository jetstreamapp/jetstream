import type { ScopeNode, ScopeTotal } from '@jetstream/data-migration-engine';
import { vi } from 'vitest';
import { applyRecordIdsOfOrg, getInitialRootDrafts } from '../migration-root-drafts';
import {
  describeAddition,
  describeNodeCount,
  describeScopeTotal,
  getLimitStatus,
  getNodePath,
  getScopeProblem,
} from '../migration-scope-utils';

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

describe('applyRecordIdsOfOrg', () => {
  const roots = withVia({ ids: ['001000000000001AAA'] });

  it('leaves an empty list to fill in instead of selecting every record', () => {
    expect(getScopeProblem(applyRecordIdsOfOrg(roots, {}, 'other'))).toContain('record Ids');
    expect(getScopeProblem(applyRecordIdsOfOrg(roots, getInitialRootDrafts(roots, 'source'), 'other'))).toContain('record Ids');
  });

  it('goes back to the Ids that were entered for an org', () => {
    const drafts = getInitialRootDrafts(roots, 'source');
    expect(applyRecordIdsOfOrg(applyRecordIdsOfOrg(roots, drafts, 'other'), drafts, 'source')).toEqual(roots);
  });
});

function total(overrides: Partial<ScopeTotal>): ScopeTotal {
  return { minimum: 10, certainMinimum: 10, maximum: 10, certain: true, ceiling: null, uncounted: [], ...overrides };
}

describe('describeScopeTotal', () => {
  it.each<[string, Partial<ScopeTotal>, string[]]>([
    ['10 of 100,000 records', {}, []],
    ['1 of 100,000 records', { minimum: 1, maximum: 1 }, []],
    ['About 10 of 100,000 records', { certain: false }, []],
    ['Up to 1,500 of 100,000 records', { maximum: 1500 }, []],
    ['About 1,500 of 100,000 records', { maximum: 1500, certain: false }, []],
    ['About 10 of 100,000 records, 1 object not counted yet', { maximum: null, certain: false, uncounted: ['Case'] }, []],
    ['Up to 6,000 of 100,000 records', { minimum: 0, maximum: 6000, uncounted: ['Account'] }, []],
    ['At least 1,240 of 100,000 records, 2 objects not counted yet', { minimum: 1240, maximum: null, uncounted: ['Case', 'Task'] }, []],
    ['2 objects not counted yet, limit 100,000 records', { minimum: 0, maximum: null, uncounted: ['Case', 'Task'] }, []],
    ['At least 10 of 100,000 records, 1 object not counted yet', {}, ['Product2']],
  ])('says %s', (expected, overrides, broughtAlong) => {
    expect(describeScopeTotal(total(overrides), broughtAlong, 100_000)).toBe(expected);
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

describe('describeAddition', () => {
  const exact: ScopeTotal = { minimum: 10, certainMinimum: 10, maximum: 10, certain: true, ceiling: 10, uncounted: [] };
  const counted = (count: number, certain = true) => ({ status: 'counted' as const, count, certain });
  const options = { maxRecords: 100, overlaps: false, broughtAlong: [], parents: [] };

  it('is only as precise as what is known', () => {
    expect(describeAddition(counted(5), exact, options)).toBe('Adds 5 records, 15 in total');
    expect(describeAddition(counted(5), exact, { ...options, overlaps: true })).toBe('Adds up to 5 records, up to 15 in total');
    expect(describeAddition(counted(5, false), exact, options)).toBe('Adds about 5 records, about 15 in total');
    expect(describeAddition(counted(5), { ...exact, maximum: null }, options)).toBe('Adds 5 records, at least 15 in total');
    expect(describeAddition(counted(5), exact, { ...options, broughtAlong: ['User'] })).toBe('Adds 5 records, at least 15 in total');
  });

  it('goes by the lowest number that is known when more can be found', () => {
    const range = { ...exact, minimum: 10, maximum: 30 };
    expect(describeAddition(counted(5), range, options)).toBe('Adds 5 records, up to 35 in total');
    expect(describeAddition(counted(5), range, { ...options, broughtAlong: ['User'] })).toBe('Adds 5 records, at least 15 in total');
    expect(describeAddition(counted(5), range, { ...options, overlaps: true, broughtAlong: ['User'] })).toBe(
      'Adds up to 5 records, at least 10 in total',
    );
  });

  it('mentions the required parents that come with it', () => {
    expect(describeAddition(counted(5), exact, { ...options, parents: ['Account'] })).toBe(
      'Adds 5 records plus the required Account, at least 15 in total',
    );
    expect(describeAddition(counted(5), exact, { ...options, parents: null })).toBe(
      'Adds 5 records plus any required parents, at least 15 in total',
    );
  });

  it('only says it is over the limit when that is certain', () => {
    expect(describeAddition(counted(95), exact, { ...options, overlaps: true })).toBe(
      'Adds up to 95 records, up to 105 in total, which can exceed the limit of 100',
    );
  });

  it('says when it does not fit the plan, when nothing is added and when it is not known', () => {
    expect(describeAddition(counted(95), exact, options)).toBe('Adds 95 records, 105 in total, over the limit of 100');
    expect(describeAddition(counted(0), exact, options)).toBe('0 records');
    expect(describeAddition({ status: 'unknown' }, exact, options)).toBe('Counted when read');
    expect(describeAddition(counted(5), null, options)).toBe('5 records');
  });
});

describe('getNodePath', () => {
  it('starts at the root', () => {
    expect(getNodePath([accounts], 'root>child')).toEqual([accounts, contacts]);
    expect(getNodePath([accounts], 'root')).toEqual([accounts]);
    expect(getNodePath([accounts], 'other')).toEqual([]);
  });
});
