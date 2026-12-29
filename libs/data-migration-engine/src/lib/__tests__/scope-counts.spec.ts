import { flattenScope } from '../recipe';
import type { ScopeCounts } from '../scope-counts';
import { ScopeCounter } from '../scope-counts';
import type { ScopeNode } from '../types';
import { FakeOrg, fakeDescribe, fakeOrgInfo } from './fake-org';
import { SOURCE_ORG, buildRecipe, buildWorld, child, createController, ledgerRows, type World } from './world';

type RootVia = Partial<Extract<ScopeNode['via'], { kind: 'root' }>>;

function accounts(via: RootVia, children: ScopeNode[] = []): ScopeNode {
  return { id: 'accounts', sobject: 'Account', via: { kind: 'root', ...via }, children };
}

function parentOf(sobject: string, field: string, children: ScopeNode[] = []): ScopeNode {
  return { id: `${sobject}<${field}`, sobject, via: { kind: 'parent', field }, children };
}

function limited(node: ScopeNode, limitPerParent: number, others: { where?: string; orderBy?: string } = {}): ScopeNode {
  return { ...node, via: { ...node.via, limitPerParent, ...others } as ScopeNode['via'] };
}

function withRelationship(world: World, parent: string, childSObject: string, field: string, relationshipName: string) {
  const describe = world.source.describes.get(parent)!;
  describe.childRelationships = [
    ...describe.childRelationships,
    { childSObject, field, relationshipName },
  ] as typeof describe.childRelationships;
}

/** Salesforce refuses some sub-selects, such as one on the same object */
function refuseSubSelects(org: FakeOrg) {
  const refuse = (soql: string) => {
    if (/IN \(SELECT/i.test(soql)) {
      throw Object.assign(new Error('semi join not allowed'), { errorCode: 'MALFORMED_QUERY' });
    }
  };
  const { count, queryPages } = org;
  org.count = async (soql) => (refuse(soql), count.call(org, soql));
  org.queryPages = async (soql, onPage) => (refuse(soql), queryPages.call(org, soql, onPage));
}

/** What the read stages for the same selection */
async function readRecords(world: World, roots: ScopeNode[]) {
  const controller = await createController(world, buildRecipe({ roots }));
  await controller.extract();
  return ledgerRows(world).length;
}

/** Reads each node's own number from a selection in which its object occurs once */
async function expectSameAsRead(world: World, roots: ScopeNode[]): Promise<ScopeCounts> {
  const result = await new ScopeCounter(world.source).countScope(roots);
  const staged = await readRecords(world, roots);
  expect(result.total).toMatchObject({ minimum: staged, maximum: staged, uncounted: [] });
  const nodes = flattenScope(roots).map(({ node }) => node);
  nodes
    .filter(({ sobject }) => nodes.filter((node) => node.sobject === sobject).length === 1)
    .forEach(({ id, sobject }) =>
      expect(result.counts[id], id).toMatchObject({ status: 'counted', count: ledgerRows(world, sobject).length }),
    );
  return result;
}

const related = [child('Contact', 'AccountId'), child('Case', 'AccountId'), child('Detail__c', 'Account__c')];

describe('ScopeCounter', () => {
  it.each<[string, (world: World) => RootVia, number]>([
    ['a filter', () => ({ where: "Name LIKE 'Acme%'" }), 15],
    ['a limit', () => ({ where: "Name LIKE 'Acme%'", orderBy: 'Name DESC', limit: 2 }), 10],
    ['a limit that is not reached', () => ({ where: "Name LIKE 'Acme%'", limit: 50 }), 15],
    ['Ids', ({ ids }) => ({ ids: ids.accounts.slice(0, 1) }), 5],
  ])('counts a root chosen by %s with its children as they are read', async (_label, getVia, expected) => {
    const world = buildWorld();
    const { total } = await expectSameAsRead(world, [accounts(getVia(world), related)]);
    expect(total.minimum).toBe(expected);
  });

  it('applies the filter of a child', async () => {
    const contacts: ScopeNode = {
      ...child('Contact', 'AccountId'),
      via: { kind: 'child', field: 'AccountId', where: "LastName LIKE 'Lead%'" },
    };
    const { counts } = await expectSameAsRead(buildWorld(), [accounts({ where: "Name LIKE 'Acme%'", limit: 2 }, [contacts])]);
    expect(counts['Contact.AccountId']).toMatchObject({ count: 2 });
  });

  it('applies the filter the object itself has at every level', async () => {
    const buildOrg = () => {
      const org = new FakeOrg(fakeOrgInfo(SOURCE_ORG), [
        ...buildWorld().source.describes.values(),
        fakeDescribe('Lead', '00Q', [
          { name: 'LastName', nameField: true },
          { name: 'IsConverted', type: 'boolean' },
          { name: 'Account__c', type: 'reference', referenceTo: ['Account'] },
        ]),
      ]);
      return org;
    };
    const world = { ...buildWorld(), source: buildOrg(), target: buildOrg() };
    world.target.orgInfo = fakeOrgInfo('00Dtgt000000001');
    const [accountId] = world.source.seed('Account', [{ Name: 'Acme' }]);
    const leadIds = world.source.seed('Lead', [
      { LastName: 'A', IsConverted: true, Account__c: accountId },
      { LastName: 'B', IsConverted: false, Account__c: accountId },
      { LastName: 'C', IsConverted: false, Account__c: accountId },
    ]);
    await expectSameAsRead(world, [accounts({ ids: [accountId] }, [child('Lead', 'Account__c')])]);
    const byId = await new ScopeCounter(world.source).countScope([
      { id: 'leads', sobject: 'Lead', via: { kind: 'root', ids: leadIds }, children: [] },
    ]);
    expect(byId.counts.leads).toMatchObject({ count: 2, missingIds: 1 });
  });

  it('does not count pasted Ids that are missing or belong to another object', async () => {
    const world = buildWorld();
    const ids = [world.ids.accounts[0], world.ids.accounts[0], world.ids.contacts[0], '001src000009999AAA'];
    const { counts, total } = await expectSameAsRead(world, [accounts({ ids }, related)]);
    expect(counts.accounts).toEqual({ status: 'counted', count: 1, certain: true, missingIds: 2 });
    expect(total.minimum).toBe(5);
  });

  describe('limit per parent', () => {
    function buildUnevenWorld() {
      const world = buildWorld();
      world.source.seed(
        'Contact',
        Array.from({ length: 4 }, (_, i) => ({ LastName: `More ${i}`, AccountId: world.ids.accounts[1] })),
      );
      return world;
    }

    it.each([1, 3, 201])('counts what a limit of %s lets through', async (limitPerParent) => {
      const world = buildUnevenWorld();
      const { counts } = await expectSameAsRead(world, [accounts({ limit: 3 }, [limited(child('Contact', 'AccountId'), limitPerParent)])]);
      expect(counts['Contact.AccountId']).toMatchObject({ count: Math.min(limitPerParent, 2) * 2 + Math.min(limitPerParent, 6) });
    });

    it.each([true, false])('follows the records it lets through (named relationship: %s, complete response: both)', async (isNamed) => {
      for (const nestedDone of [true, false]) {
        const world = buildUnevenWorld();
        world.source.nestedDone = nestedDone;
        if (isNamed) {
          withRelationship(world, 'Account', 'Contact', 'AccountId', 'Contacts');
        }
        const contacts = limited(child('Contact', 'AccountId', [child('Case', 'ContactId')]), 1, { orderBy: 'LastName' });
        const { counts } = await expectSameAsRead(world, [accounts({ where: "Name LIKE 'Acme%'" }, [contacts])]);
        // The Id settles which contacts a limit picks
        expect(counts['Contact.AccountId']).toMatchObject({ count: 3, certain: true });
        expect(counts['Case.ContactId']).toMatchObject({ count: 3, certain: true });
      }
    });

    it('looks the children up when they cannot be grouped', async () => {
      const world = buildUnevenWorld();
      const { queryPages } = world.source;
      world.source.queryPages = async (soql, onPage) => {
        if (soql.includes('GROUP BY')) {
          throw new Error('field cannot be grouped');
        }
        return queryPages.call(world.source, soql, onPage);
      };
      await expectSameAsRead(world, [accounts({}, [limited(child('Contact', 'AccountId'), 3)])]);
    });
  });

  it('counts parents, grandchildren and what hangs off them', async () => {
    const world = buildWorld();
    const cases: ScopeNode = {
      id: 'cases',
      sobject: 'Case',
      via: { kind: 'root', where: "Subject != 'Case 2'" },
      children: [parentOf('Account', 'AccountId', [child('Contact', 'AccountId'), child('Detail__c', 'Account__c')])],
    };
    const { total } = await expectSameAsRead(world, [cases]);
    expect(total).toMatchObject({ minimum: 2 + 2 + 4 + 2, certain: true });
  });

  it('counts by Id where Salesforce refuses a sub-select', async () => {
    const world = buildWorld();
    refuseSubSelects(world.source);
    await expectSameAsRead(world, [
      accounts({ where: "Name LIKE 'Acme%'" }, [
        child('Contact', 'AccountId', [child('Case', 'ContactId')]),
        child('Detail__c', 'Account__c'),
      ]),
    ]);
  });

  it('counts a record that is reached twice once in the total', async () => {
    const world = buildWorld();
    const roots = [
      accounts({ where: "Name LIKE 'Acme%'" }, [
        child('Contact', 'AccountId', [child('Case', 'ContactId')]),
        child('Case', 'AccountId'),
        parentOf('Account', 'ParentId'),
      ]),
    ];
    const { counts, total } = await expectSameAsRead(world, roots);
    expect(counts['Case.ContactId']).toMatchObject({ count: 3 });
    expect(counts['Case.AccountId']).toMatchObject({ count: 3 });
    expect(counts['Account<ParentId']).toMatchObject({ count: 2 });
    expect(total).toEqual({ minimum: 12, certainMinimum: 12, maximum: 12, certain: true, ceiling: 12, uncounted: [] });
  });

  it('gives a range when overlapping records are too many to compare', async () => {
    const { source } = buildWorld(5001);
    const roots = [accounts({ where: "Name LIKE 'Acme%'" }), { ...accounts({}), id: 'all' }];
    const { counts, total } = await new ScopeCounter(source).countScope(roots);
    expect(counts.all).toMatchObject({ count: 5002 });
    expect(total).toMatchObject({ minimum: 5002, certainMinimum: 5002, maximum: 10003 });
  });

  it('leaves what is over the budget uncounted instead of guessing', async () => {
    const { source, ids } = buildWorld(5001);
    const spies = [vi.spyOn(source, 'count'), vi.spyOn(source, 'queryPages')];
    const contacts = child('Contact', 'AccountId', [child('Case', 'ContactId')]);
    const { counts, total } = await new ScopeCounter(source).countScope([accounts({ where: "Name LIKE 'Acme%'" }, [contacts])]);
    expect(counts['Contact.AccountId']).toMatchObject({ count: 10002 });
    expect(counts['Case.ContactId']).toEqual({ status: 'unknown' });
    expect(total).toMatchObject({ minimum: 15003, maximum: null, uncounted: ['Case'] });
    expect(spies.reduce((sum, { mock }) => sum + mock.calls.length, 0)).toBeLessThan(10);

    const pasted = await new ScopeCounter(source).countScope([accounts({ ids: ids.accounts })]);
    expect(pasted.counts.accounts).toEqual({ status: 'unknown', upTo: 5001 });
    expect(pasted.total).toMatchObject({ minimum: 0, maximum: 5001, uncounted: ['Account'] });
  });

  it('keeps every query short enough for a request URL', async () => {
    const { source, ids } = buildWorld(1000);
    const queries: string[] = [];
    const { count } = source;
    source.count = async (soql) => (queries.push(soql), count.call(source, soql));
    await new ScopeCounter(source).countScope([
      accounts({ ids: ids.accounts }, [limited(child('Contact', 'AccountId'), 1), child('Case', 'AccountId')]),
    ]);
    expect(Math.max(...[...queries, ...source.queries].map((soql) => encodeURIComponent(soql).length))).toBeLessThan(8000);
  });

  it('reports a count that fails as unknown and keeps the others, then tries it again', async () => {
    const { source } = buildWorld();
    const { count } = source;
    source.count = async (soql) => {
      if (soql.includes('FROM Case')) {
        throw new Error('AccountId can not be filtered');
      }
      return count.call(source, soql);
    };
    const counter = new ScopeCounter(source);
    const roots = [accounts({ limit: 3 }, related)];
    const { counts, total } = await counter.countScope(roots);
    expect(counts['Case.AccountId']).toEqual({ status: 'unknown', error: 'AccountId can not be filtered' });
    expect(total).toMatchObject({ minimum: 12, maximum: null, uncounted: ['Case'] });

    source.count = count;
    expect((await counter.countScope(roots)).total).toMatchObject({ minimum: 15, maximum: 15 });
  });

  it('only counts the changed part of a selection again', async () => {
    const { source } = buildWorld();
    const count = vi.spyOn(source, 'count');
    const counter = new ScopeCounter(source);
    await counter.countScope([accounts({}, [child('Contact', 'AccountId')])]);
    count.mockClear();
    await counter.countScope([accounts({}, [child('Contact', 'AccountId'), child('Case', 'AccountId')])]);
    expect(count.mock.calls.map(([soql]) => soql)).toEqual([expect.stringContaining('FROM Case')]);
  });

  it('stops when it is cancelled, without spoiling the next count', async () => {
    const { source } = buildWorld();
    const { count } = source;
    const abort = new AbortController();
    source.count = async (soql) => {
      abort.abort();
      return count.call(source, soql);
    };
    const counter = new ScopeCounter(source);
    const roots = [accounts({ limit: 3 }, related)];
    const cancelled = counter.countScope(roots, { signal: abort.signal });
    const next = counter.countScope(roots, { signal: new AbortController().signal });
    await expect(cancelled).rejects.toThrow(/abort/i);
    expect((await next).total).toMatchObject({ minimum: 15, maximum: 15 });
  });

  it('sends no more than three requests at a time', async () => {
    const { source } = buildWorld();
    let active = 0;
    let mostActive = 0;
    const { count } = source;
    source.count = async (soql) => {
      mostActive = Math.max(mostActive, ++active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return count.call(source, soql);
    };
    const roots = Array.from({ length: 8 }, (_, i) => ({ ...accounts({ where: `Name != 'Acme ${i}'` }), id: `root-${i}` }));
    await new ScopeCounter(source).countScope(roots);
    expect(mostActive).toBe(3);
  });

  it('counts relations that could be added to a root', async () => {
    const { source, ids } = buildWorld();
    const onCount = vi.fn();
    const counts = await new ScopeCounter(source).countRelated(
      accounts({ ids: ids.accounts.slice(0, 2) }),
      [
        { kind: 'child', sobject: 'Contact', field: 'AccountId' },
        { kind: 'parent', sobject: 'Account', field: 'ParentId' },
        { kind: 'child', sobject: 'Missing__c', field: 'Account__c' },
      ],
      { onCount },
    );
    expect(counts).toEqual({
      'accounts>child:Contact.AccountId': { status: 'counted', count: 4, certain: true },
      'accounts>parent:Account.ParentId': { status: 'counted', count: 2, certain: true },
      'accounts>child:Missing__c.Account__c': { status: 'unknown', error: 'NOT_FOUND' },
    });
    expect(onCount).toHaveBeenCalledTimes(3);
  });

  describe('records picked by a limit that are also reached another way', () => {
    const firstAccount: ScopeNode = { id: 'one', sobject: 'Account', via: { kind: 'root', where: "Name = 'Acme 0'" }, children: [] };

    it.each([undefined, 'Industry DESC NULLS LAST'])(
      'picks the same records in whatever order they are returned (order: %s)',
      async (orderBy) => {
        const world = buildWorld();
        const roots = [accounts({ where: "Name LIKE 'Acme%'", limit: 2, orderBy }), firstAccount];
        const getIds = vi.spyOn(world.source, 'queryPages');
        const { total } = await new ScopeCounter(world.source).countScope(roots);
        expect(total).toMatchObject({ minimum: 2, certain: true, certainMinimum: 2 });
        const countedQuery = getIds.mock.calls.map(([soql]) => soql).find((soql) => soql.endsWith('LIMIT 2')) as string;
        const counted: string[] = [];
        await world.source.queryPages(countedQuery, async (records) => {
          counted.push(...records.map(({ Id }) => Id));
        });
        const table = world.source.table('Account');
        world.source.data.set('Account', new Map(Array.from(table).reverse()));
        expect(await readRecords(world, roots)).toBe(2);
        expect(
          ledgerRows(world)
            .map(({ sourceId }) => sourceId)
            .sort(),
        ).toEqual(counted.sort());
      },
    );

    it('is certain when the order leaves no choice', async () => {
      const { total } = await expectSameAsRead(buildWorld(), [accounts({ limit: 2, orderBy: 'Id' }), firstAccount]);
      expect(total).toMatchObject({ minimum: 2, certain: true });
    });

    it('is certain for a limit per parent as well', async () => {
      const contact: ScopeNode = { id: 'one', sobject: 'Contact', via: { kind: 'root', where: "LastName = 'Lead 0'" }, children: [] };
      const count = async (orderBy?: string) =>
        new ScopeCounter(buildWorld().source).countScope([
          accounts({ where: "Name LIKE 'Acme%'" }, [limited(child('Contact', 'AccountId'), 1, { orderBy })]),
          contact,
        ]);
      expect((await count()).total).toMatchObject({ minimum: 6, certain: true });
      expect((await count('Id')).total).toMatchObject({ minimum: 6, certain: true });
    });

    it('is a range when the Ids cannot be compared', async () => {
      const { source } = buildWorld(5010);
      const { total } = await new ScopeCounter(source).countScope([accounts({ limit: 5005 }), firstAccount]);
      expect(total).toMatchObject({ minimum: 5005, maximum: 5006, certain: true });
    });
  });

  it('says how many records the read can find at most, if that is known', async () => {
    const getCeiling = async (via: RootVia, children: ScopeNode[]) =>
      (await new ScopeCounter(buildWorld().source).countScope([accounts(via, children)])).total.ceiling;
    expect(await getCeiling({}, related)).toBe(16);
    expect(await getCeiling({ limit: 2 }, [])).toBe(2);
    expect(await getCeiling({ limit: 2 }, [child('Contact', 'AccountId')])).toBe(6);
    expect(await getCeiling({ limit: 2 }, [limited(child('Contact', 'AccountId'), 10), parentOf('Account', 'ParentId')])).toBe(7);
  });

  describe('request budget', () => {
    const contactNodes = Array.from({ length: 12 }, (_, i): ScopeNode => ({
      id: `contacts-${i}`,
      sobject: 'Contact',
      via: { kind: 'child', field: 'AccountId', where: `LastName != 'Lead ${i}'` },
      children: [],
    }));

    function countRequests(source: FakeOrg) {
      const spies = [vi.spyOn(source, 'count'), vi.spyOn(source, 'queryPages')];
      return () => spies.reduce((sum, { mock }) => sum + mock.calls.length, 0);
    }

    it('holds for the whole selection, and what is left out is said', async () => {
      const { source } = buildWorld(5001);
      const getRequests = countRequests(source);
      const { counts, total } = await new ScopeCounter(source).countScope([accounts({ limit: 5000 }, contactNodes)]);
      expect(getRequests()).toBeLessThanOrEqual(100);
      expect(Object.values(counts).filter(({ status }) => status === 'counted').length).toBeGreaterThan(2);
      expect(counts['contacts-11']).toEqual({ status: 'unknown' });
      expect(total).toMatchObject({ certainMinimum: 14_999, maximum: null, uncounted: ['Contact'] });
    });

    it('stops once the selection is certain to be too large', async () => {
      const { source } = buildWorld(5001);
      const getRequests = countRequests(source);
      const { total } = await new ScopeCounter(source).countScope([accounts({ limit: 5000 }, contactNodes)], { stopAbove: 2000 });
      expect(getRequests()).toBeLessThan(10);
      expect(total).toMatchObject({ certainMinimum: 5000, maximum: null, uncounted: ['Contact'] });
    });

    it('does not remember what was left out', async () => {
      const { source } = buildWorld();
      const counter = new ScopeCounter(source);
      const roots = [accounts({ limit: 3 }, related)];
      expect((await counter.countScope(roots, { stopAbove: 1 })).total.maximum).toBeNull();
      expect((await counter.countScope(roots)).total).toMatchObject({ minimum: 15, maximum: 15 });
    });
  });

  it('does not wait for the requests of a cancelled count', async () => {
    const { source } = buildWorld();
    const { count } = source;
    source.count = () => new Promise<number>(() => undefined);
    const counter = new ScopeCounter(source);
    const abort = new AbortController();
    const roots = Array.from({ length: 5 }, (_, i) => ({ ...accounts({ where: `Name != 'Acme ${i}'` }), id: `root-${i}` }));
    const cancelled = expect(counter.countScope(roots, { signal: abort.signal })).rejects.toThrow(/abort/i);
    await new Promise((resolve) => setTimeout(resolve, 5));
    abort.abort();
    source.count = count;
    await cancelled;
    expect((await counter.countScope([accounts({})])).total.minimum).toBe(4);
  }, 1000);
});
