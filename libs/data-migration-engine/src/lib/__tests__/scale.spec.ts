import type { ChildRelationship } from '@jetstream/types';
import { describe, expect, it, vi } from 'vitest';
import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import type { MigrationController } from '../controller';
import { DEFAULT_RUN_OPTIONS } from '../recipe';
import { withDecodedChunks } from '../staging-cache';
import type { SfRecord, StagingArea } from '../types';
import { fakeDescribe, type FakeOrg } from './fake-org';
import { approveAndLoad, buildRecipe, buildWorld, byName, createController, ledgerRows, type World } from './world';

/** Goes through the records by Id, like the browser's database, and not in the order they were read */
class LedgerById extends MemoryLedger {
  override async iterateRecords(...args: Parameters<MemoryLedger['iterateRecords']>) {
    this.records = new Map(Array.from(this.records).sort(([idA], [idB]) => (idA < idB ? -1 : 1)));
    return super.iterateRecords(...args);
  }
}

class CountingStore extends MemoryStagingStore {
  reads: string[] = [];
  override async readChunk(area: StagingArea, name: string, chunk: number) {
    this.reads.push(`${area}/${name}/${chunk}`);
    return super.readChunk(area, name, chunk);
  }
}

describe('stored records that were read in another order than their Ids', () => {
  it('unpacks each chunk a few times per step, not once for every page', async () => {
    const world = buildWorld(4100);
    const staging = new CountingStore();
    world.staging = staging;
    world.ledger = new LedgerById('run');
    const [first] = world.ids.accounts;
    world.ids.accounts.forEach((id, i) => {
      const record = world.source.table('Account').get(id)!;
      // Neighbours by Id are far apart by name, and every record waits for its parent
      record.Name = `Acme ${String((i * 1237) % 4100).padStart(5, '0')}`;
      record.ParentId = id === first ? null : first;
      record.LastModifiedDate = '2020-01-01T00:00:00.000Z';
    });
    world.source.table('Account').get(first)!.Name = 'Acme 99999';
    ['LastModifiedDate', 'LastModifiedById', 'CreatedDate', 'CreatedById'].forEach((fieldName) =>
      Object.assign(
        world.target.describes.get('Account')!.fields.find(({ name }) => name === fieldName)!,
        { createable: true },
      ),
    );
    // Filling in the lookup leaves the dates as they were created
    world.target.automation = (_, record) => Object.assign(record, { LastModifiedDate: '2020-01-01T00:00:00.000Z' });
    const controller = await createController(
      world,
      buildRecipe({
        roots: [
          {
            id: 'accounts',
            sobject: 'Account',
            via: { kind: 'root', where: "Name LIKE 'Acme%'", orderBy: 'Name', limit: 5000 },
            children: [],
          },
        ],
        options: { ...DEFAULT_RUN_OPTIONS, batchSize: 200, bulkThreshold: 1_000_000, preserveAuditFields: true, canary: false },
      }),
    );
    await controller.extract();
    const chunkCount = (await staging.listChunks('source', 'Account')).length;
    expect(chunkCount).toBe(3);

    const countReads = async (work: () => Promise<unknown>) => {
      staging.reads = [];
      await work();
      return staging.reads.filter((key) => key.startsWith('source/')).length;
    };
    expect(await countReads(() => approveAndLoad(controller))).toBeLessThanOrEqual(chunkCount * 6);
    expect(await countReads(() => controller.verify())).toBeLessThanOrEqual(chunkCount);
    // Undo compares dates with the ones that were read, 21 pages of 200
    expect(await countReads(() => controller.previewUndo())).toBeLessThanOrEqual(chunkCount);
    expect(await countReads(() => controller.undo())).toBeLessThanOrEqual(chunkCount * 2);
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  async function buildStore() {
    const store = new CountingStore();
    for (const chunk of [0, 1, 2]) {
      await store.writeChunk('source', 'Account', chunk, [{ Id: '1', Name: `Chunk ${chunk}` } as SfRecord]);
    }
    return { store, cached: withDecodedChunks(store) };
  }

  it('holds two chunks at most', async () => {
    const { store, cached } = await buildStore();
    for (const chunk of [0, 0, 1, 0, 1, 2, 1, 0]) {
      expect((await cached.readChunk('source', 'Account', chunk))[0].Name).toBe(`Chunk ${chunk}`);
    }
    expect(store.reads).toEqual([0, 1, 2, 0].map((chunk) => `source/Account/${chunk}`));
  });

  it('never returns values that were replaced or deleted, also when they are read meanwhile', async () => {
    const { store, cached } = await buildStore();
    await cached.readChunk('source', 'Account', 0);
    await cached.writeChunk('source', 'Account', 0, [{ Id: '1', Name: 'Masked' } as SfRecord]);
    expect((await cached.readChunk('source', 'Account', 0))[0].Name).toBe('Masked');
    await cached.deleteChunk('source', 'Account', 0);
    await expect(cached.readChunk('source', 'Account', 0)).rejects.toThrow('missing');

    const writeChunk = store.writeChunk.bind(store);
    vi.spyOn(store, 'writeChunk').mockImplementation(async (...args) => {
      await cached.readChunk('source', 'Account', 1);
      await writeChunk(...args);
    });
    await cached.writeChunk('source', 'Account', 1, [{ Id: '1', Name: 'Masked' } as SfRecord]);
    expect((await cached.readChunk('source', 'Account', 1))[0].Name).toBe('Masked');
  });

  it('reads again after a read that failed', async () => {
    const { store, cached } = await buildStore();
    vi.spyOn(store, 'readChunk').mockRejectedValueOnce(new Error('Database closed'));
    await expect(cached.readChunk('source', 'Account', 0)).rejects.toThrow('Database closed');
    expect(await cached.readChunk('source', 'Account', 0)).toHaveLength(1);
  });
});

describe('requests to find what others attached to the records undo deletes', () => {
  const EXTRA_OBJECTS = 25;
  const ACCOUNTS = 30;
  const BATCH_SIZE = 5;
  const PAGES = ACCOUNTS / BATCH_SIZE;

  function addExtraObjects(org: FakeOrg) {
    for (let i = 0; i < EXTRA_OBJECTS; i++) {
      const name = `Extra${i}__c`;
      org.describes.set(
        name,
        fakeDescribe(name, `x${String(i).padStart(2, '0')}`, [
          { name: 'AccountRef', type: 'reference', referenceTo: ['Account'], cascadeDelete: true },
          { name: 'OtherRef', type: 'reference', referenceTo: ['Account'] },
        ]),
      );
      org.data.set(name, new Map());
    }
    org.describes.get('Account')!.childRelationships = Array.from(org.describes.values()).flatMap(({ name, fields }) =>
      fields
        .filter(({ type, referenceTo, name: field }) => type === 'reference' && referenceTo?.includes('Account') && field !== 'OtherRef')
        .map((field) => ({
          childSObject: name,
          field: field.name,
          cascadeDelete: !!field.cascadeDelete,
          deprecatedAndHidden: false,
          relationshipName: `${name.replace('__c', '')}_${field.name}`,
        })),
    ) as ChildRelationship[];
  }

  /** Accounts only, in the target with one record in each of the extra objects that has nothing to do with them */
  async function loaded(): Promise<{ world: World; controller: MigrationController; unrelated: string }> {
    const world = buildWorld(ACCOUNTS);
    addExtraObjects(world.target);
    const controller = await createController(
      world,
      buildRecipe({
        roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name LIKE 'Acme%'" }, children: [] }],
        options: { ...DEFAULT_RUN_OPTIONS, batchSize: BATCH_SIZE },
      }),
    );
    await controller.extract();
    await controller.load();
    const [unrelated] = world.target.seed('Account', [{ Name: 'Somebody else' }]);
    for (let i = 0; i < EXTRA_OBJECTS; i++) {
      world.target.seed(`Extra${i}__c`, [{ AccountRef: unrelated }]);
    }
    world.target.queries = [];
    world.target.calls = [];
    return { world, controller, unrelated };
  }

  const getExtraQueries = ({ target }: World) => target.queries.filter((soql) => soql.includes('Extra'));
  const accountId = ({ target }: World, name: string) => byName(target, 'Account', 'Name', name).Id as string;
  const beforeFirstDelete = ({ target }: World, action: () => void) => {
    let isDone = false;
    target.beforeWrite = (op) => {
      if (op === 'delete' && !isDone) {
        isDone = true;
        action();
      }
    };
  };

  it('asks once per object for the preview, and twenty objects at a time before each delete', async () => {
    const { world, controller } = await loaded();
    const plan = await controller.previewUndo();
    expect(getExtraQueries(world)).toHaveLength(EXTRA_OBJECTS);
    world.target.queries = [];
    await controller.undo({ confirmed: plan });
    expect(getExtraQueries(world)).toHaveLength(EXTRA_OBJECTS + PAGES * 2);
    expect(world.target.rows('Account').map(({ Name }) => Name)).toEqual(['Somebody else']);
  });

  it('says beforehand about how many requests undo takes', async () => {
    const { world, controller } = await loaded();
    world.target.limits = async () => ({ dailyApiRequests: { max: 1000, remaining: 40 } });
    const plan = await controller.previewUndo();
    expect(plan.apiRequestsLeft).toBe(40);
    world.target.queries = [];
    world.target.calls = [];
    await controller.undo({ confirmed: plan });
    const actual = world.target.queries.length + world.target.calls.length;
    expect(plan.apiRequests).toBeGreaterThan(actual * 0.75);
    expect(plan.apiRequests).toBeLessThan(actual * 1.25);
    world.target.limits = async () => {
      throw new Error('No access');
    };
    expect((await controller.previewUndo()).apiRequestsLeft).toBeUndefined();
  });

  it('finds a child in the preview, and one that was added or moved between two deletes', async () => {
    const { world, controller } = await loaded();
    const [mine] = world.target.seed('Extra3__c', [{ AccountRef: accountId(world, 'Acme 10') }]);
    const plan = await controller.previewUndo();
    expect(plan.others).toMatchObject({ deleted: 1, examples: [{ sobject: 'Extra3__c', id: mine }] });
    // Two pages that are deleted after the first one, and objects in both of the combined queries
    const rows = ledgerRows(world, 'Account');
    const [added, moved] = [rows.at(-1)!.targetId!, rows.at(-7)!.targetId!];
    beforeFirstDelete(world, () => {
      world.target.seed('Extra0__c', [{ AccountRef: added }]);
      const [child] = world.target.rows('Extra24__c');
      Object.assign(child, { AccountRef: moved, SystemModstamp: new Date().toISOString() });
    });
    await controller.undo({ confirmed: plan });
    const left = world.target.rows('Account').map(({ Id }) => Id);
    expect(left).toEqual(expect.arrayContaining([accountId(world, 'Acme 10'), added, moved]));
    expect(world.target.rows('Extra0__c')).toHaveLength(2);
  });

  it('asks about a parent again when its list of children was cut off', async () => {
    const { world, controller } = await loaded();
    const plan = await controller.previewUndo();
    const kept = ledgerRows(world, 'Account').at(-1)!.targetId!;
    world.target.nestedDone = false;
    beforeFirstDelete(world, () => world.target.seed('Extra7__c', [{ AccountRef: kept }]));
    await controller.undo({ confirmed: plan });
    expect(world.target.table('Account').has(kept)).toBe(true);
    expect(world.target.queries.filter((soql) => /FROM Extra7__c WHERE AccountRef IN/.test(soql))).toHaveLength(1);
  });

  it('takes out what cannot be part of a combined query, and still checks the rest', async () => {
    const { world, controller } = await loaded();
    const plan = await controller.previewUndo();
    const [kept, keptByRefused] = ledgerRows(world, 'Account')
      .slice(-2)
      .map(({ targetId }) => targetId!);
    const queryPages = world.target.queryPages.bind(world.target);
    let refused = 0;
    world.target.queryPages = async (soql, onPage) => {
      if (soql.includes('Extra5_AccountRef') && soql.includes(', (')) {
        refused++;
        throw Object.assign(new Error('implementation restriction'), { status: 400, errorCode: 'MALFORMED_QUERY' });
      }
      return queryPages(soql, onPage);
    };
    beforeFirstDelete(world, () => {
      world.target.seed('Extra6__c', [{ AccountRef: kept }]);
      world.target.seed('Extra5__c', [{ AccountRef: keptByRefused }]);
    });
    await controller.undo({ confirmed: plan });
    expect(world.target.table('Account').has(kept)).toBe(true);
    expect(world.target.table('Account').has(keptByRefused)).toBe(true);
    // Found out on the first page only: 20, 10, 5, 3 and 2 relationships
    expect(refused).toBeLessThanOrEqual(5);
  });

  it('does not go on when the check fails for now', async () => {
    const { world, controller } = await loaded();
    const plan = await controller.previewUndo();
    const queryPages = world.target.queryPages.bind(world.target);
    world.target.queryPages = async (soql, onPage) => {
      if (soql.includes(', (SELECT')) {
        throw Object.assign(new Error('Service unavailable'), { status: 503 });
      }
      return queryPages(soql, onPage);
    };
    await expect(controller.undo({ confirmed: plan })).rejects.toThrow('Service unavailable');
    expect(world.target.calls.filter(({ op }) => op === 'delete')).toEqual([]);
  });

  it('searches an object by parent when too much of it changed to read it all', async () => {
    const { world, controller, unrelated } = await loaded();
    world.target.seed(
      'Extra1__c',
      Array.from({ length: 2000 }, () => ({ AccountRef: unrelated })),
    );
    const [mine] = world.target.seed('Extra1__c', [{ AccountRef: accountId(world, 'Acme 4') }]);
    const { others } = await controller.previewUndo();
    expect(others).toMatchObject({ deleted: 1, examples: [{ sobject: 'Extra1__c', id: mine }] });
  });
});
