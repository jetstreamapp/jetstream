import type { MatchKey, MigrationRecipe, SfRecord } from '../types';
import type { UndoPlan } from '../undo';
import { FakeNetworkError } from './fake-org';
import { startVirtualTime } from './virtual-time';
import type { World } from './world';
import { addChildRelationships, approveAndLoad, buildRecipe, buildWorld, confirmNewRecords, createController, ledgerRows } from './world';

const RUNS = 200;
const OBJECTS = ['Account', 'Contact', 'Case', 'Detail__c'];
const NAME_FIELDS: Record<string, string> = { Account: 'Name', Contact: 'LastName', Case: 'Subject', Detail__c: 'Name' };
const EDITED_FIELDS: Record<string, string> = { Account: 'Industry', Contact: 'Email', Case: 'Subject', Detail__c: 'Name' };
const ACTIONS = ['load', 'load', 'decide', 'edit', 'see', 'next', 'next', 'undo'] as const;
/** An admin whom nothing and nobody gets in the way */
const CALM_ACTIONS = ['load', 'next', 'next', 'undo'] as const;
const SOMEBODY = '005tgt000000099AAA';

function createRandom(seed: number) {
  let state = seed + 1;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (odds: number) => next() < odds, pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)] };
}

const fieldsOf = (record: SfRecord) => Object.keys(record).filter((field) => !/^(Id|Created|LastModified|System)/.test(field));

/** Two or three migrations write the same records, answers are lost, colleagues edit, access comes and goes, and all are undone */
async function live(seed: number, isCalm = false) {
  const random = createRandom(seed);
  const base = buildWorld(random.pick([1, 2, 3]));
  const { source, target } = base;
  const time = startVirtualTime(base);
  const log: string[] = [];
  const details = () => `seed ${seed}\n${log.join('\n')}`;
  try {
    addChildRelationships(target);
    if (random.chance(0.5)) {
      source.rows('Account').forEach((record) => Object.assign(record, { ParentId: null }));
    }
    const by = { CreatedById: SOMEBODY, LastModifiedById: SOMEBODY };
    source.rows('Account').forEach(({ Name }) => {
      if (random.chance(0.35)) {
        target.seed('Account', [{ Name, Industry: 'Original', Description: null, ParentId: null, OwnerId: null, ...by }]);
      }
    });
    source.rows('Contact').forEach(({ LastName }) => {
      if (random.chance(0.35)) {
        target.seed('Contact', [{ LastName, Email: 'original@x.com', AccountId: null, ReportsToId: null, ...by }]);
      }
    });
    time.pass(3_600_000);
    const original = new Map<string, SfRecord & { sobject: string }>(
      OBJECTS.flatMap((sobject) => target.rows(sobject).map((row) => [row.Id as string, { sobject, ...row }] as const)),
    );
    /** Target record -> field -> the last value a person gave it */
    const edits = new Map<string, SfRecord>();
    const createdBy = new Map<string, string>();
    let activeId = '';
    let faults = 0;
    /** Whether the plan that is carried out said that there can be records nobody sees */
    let mayHideOthers = false;
    const isUnknownInsert = (id: string) =>
      createdBy.has(id) && !runs.some(({ world }) => ledgerRows(world).some(({ targetId }) => targetId === id));

    const inner = target as unknown as { write: (op: string, sobject: string, records: SfRecord[]) => unknown };
    const write = inner.write.bind(target);
    const allIds = () => new Set(OBJECTS.flatMap((sobject) => target.rows(sobject).map(({ Id }) => Id as string)));
    inner.write = (op, sobject, records) => {
      const before = allIds();
      const results = write(op, sobject, records);
      const after = allIds();
      after.forEach((id) => !before.has(id) && createdBy.set(id, activeId));
      before.forEach((id) => {
        const isOwn = createdBy.get(id) === activeId;
        // Only the other migration knows that it may have created this one, and not which record it is
        const isWarned = isUnknownInsert(id) && mayHideOthers && target.isHidden('', { Id: id });
        expect(after.has(id) || isOwn || isWarned, `${activeId} deleted ${id}, ${details()}`).toBe(true);
      });
      return results;
    };
    const collections = target.collections.bind(target);
    target.collections = async (op, sobject, records) => {
      time.pass(1000);
      const kind = faults > 0 && random.chance(0.4) ? random.pick(['lost', 'dropped', 'noResult'] as const) : null;
      if (kind) {
        faults--;
        log.push(`   ${kind} ${op} ${sobject} ${records.length}`);
      }
      if (kind === 'dropped') {
        throw new FakeNetworkError('socket hang up');
      }
      const results = await collections(op, sobject, records);
      time.pass(500);
      if (kind === 'lost') {
        throw new FakeNetworkError('socket hang up');
      }
      return kind === 'noResult' ? [] : results;
    };

    const objects = Object.fromEntries(
      OBJECTS.map((sobject) => [
        sobject,
        { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: [NAME_FIELDS[sobject]] } as MatchKey] },
      ]),
    ) as MigrationRecipe['objects'];
    const addRun = async (id: string) => {
      activeId = id;
      const world: World = id === 'A' ? base : { ...buildWorld(0), source, target, idMap: base.idMap };
      const options = { batchSize: random.pick([1, 2, 200]) } as MigrationRecipe['options'];
      const controller = await createController(world, buildRecipe({ id, name: id, objects, options }));
      await controller.extract();
      return { id, world, controller, plans: [] as UndoPlan[] };
    };
    type Run = Awaited<ReturnType<typeof addRun>>;
    const runs: Run[] = [];
    const attempt = async ({ id, world }: Run, name: string, action: () => Promise<unknown>) => {
      activeId = id;
      const outcome = await action().then(
        () => 'ok',
        (ex) => (ex as Error).message,
      );
      log.push(
        `${id} ${name}: ${outcome} ${world.ledger.run.phase} ${ledgerRows(world).map((row) => `${row.name}=${row.error?.code ?? row.state}`)}`,
      );
      // What the write checks throw goes through the engine as a failed request
      expect(outcome, outcome).not.toContain(' deleted ');
    };
    const load = (run: Run) =>
      attempt(run, 'load', async () => {
        faults = isCalm ? 0 : random.pick([0, 1, 2]);
        await confirmNewRecords(run.controller);
        await approveAndLoad(run.controller);
      }).finally(() => (faults = 0));
    const decide = async (run: Run) => {
      for (const { sourceId, name, targetId, candidateTargetIds } of ledgerRows(run.world).filter(({ state }) => state === 'unknown')) {
        const existing = candidateTargetIds?.[0] ?? targetId;
        const decision = random.pick([
          { kind: 'skip' as const },
          ...(existing
            ? [
                { kind: 'target' as const, targetId: existing },
                { kind: 'link' as const, targetId: existing },
              ]
            : [{ kind: 'create' as const }]),
        ]);
        await attempt(run, `${decision.kind} ${name}`, () => run.controller.decide([sourceId], decision));
      }
    };
    const undo = (run: Run) =>
      attempt(run, 'undo', async () => {
        const plan = await run.controller.previewUndo();
        run.plans.push(plan);
        ({ mayHideOthers } = plan);
        await run.controller.undo({ confirmed: plan });
      });
    const see = () => {
      // Only of records this device knows: nobody can tell about others
      const hidden = new Set(Array.from(allIds()).filter(() => random.chance(0.25)));
      target.canViewAllData = random.chance(0.3);
      target.isHidden = (_, { Id }) => !target.canViewAllData && hidden.has(Id);
      log.push(`see ${target.canViewAllData ? 'all' : `all but ${Array.from(hidden)}`}`);
    };
    const edit = () => {
      const sobject = random.pick(['Account', 'Contact']);
      const records = target.rows(sobject);
      if (records.length) {
        const record = random.pick(records);
        const value = `Edited ${log.length}`;
        time.pass(3_600_000);
        const saved = {
          [EDITED_FIELDS[sobject]]: value,
          LastModifiedById: SOMEBODY,
          LastModifiedDate: time.serverNow(),
          SystemModstamp: time.serverNow(),
        };
        Object.assign(record, saved);
        edits.set(record.Id, { ...edits.get(record.Id), [EDITED_FIELDS[sobject]]: value });
        log.push(`edit ${record.Id}`);
        time.pass(3_600_000);
      }
    };
    const changeSource = () => {
      const accounts = source.rows('Account').filter(({ Name }) => Name.startsWith('Acme'));
      random.pick(accounts).Industry = `Source ${log.length}`;
      random.pick(source.rows('Contact')).AccountId = random.pick(accounts).Id;
    };

    runs.push(await addRun('A'));
    await load(runs[0]);
    for (let step = 0; step < 6; step++) {
      time.pass(random.pick([1000, 3_600_000]));
      const run = random.pick(runs);
      const action = random.pick(isCalm ? CALM_ACTIONS : ACTIONS);
      if (action === 'next' && runs.length < 3) {
        changeSource();
        const added = await addRun('ABC'[runs.length]);
        runs.push(added);
        await load(added);
      } else if (action === 'load') {
        await load(run);
      } else if (action === 'decide') {
        await decide(run);
      } else if (action === 'edit') {
        edit();
      } else if (action === 'see') {
        see();
      } else if (action === 'undo' && random.chance(0.4)) {
        await undo(run);
      }
    }
    const order = [...runs];
    for (let i = order.length - 1; i > 0; i--) {
      const other = random.pick(Array.from({ length: i + 1 }, (_, position) => position));
      [order[i], order[other]] = [order[other], order[i]];
    }
    for (const run of order) {
      if (!isCalm) {
        see();
      }
      time.pass(3_600_000);
      await undo(run);
    }
    target.isHidden = () => false;
    target.canViewAllData = true;
    for (const run of [...order, ...order, ...(isCalm ? order : [])]) {
      await undo(run);
    }
    if (isCalm) {
      const left = OBJECTS.flatMap((sobject) => target.rows(sobject).map((row) => [row.Id as string, { sobject, ...row }] as const));
      const pick = (rows: Iterable<readonly [string, SfRecord]>) =>
        Array.from(rows, ([id, row]) => [id, fieldsOf(row).map((field) => `${field}=${row[field] ?? null}`)]).sort();
      expect(pick(left), details()).toEqual(pick(original));
      expect(
        runs.map(({ world }) => world.ledger.run.phase),
        details(),
      ).toEqual(runs.map(() => 'undone'));
    }

    const isNamed = (id: string) =>
      runs.some(({ world, plans }) => {
        const skipped = plans.at(-1)?.skippedOutcomes;
        return (
          ledgerRows(world).some((row) => row.targetId === id && ['undoFailed', 'unknown', 'skipped'].includes(row.state)) ||
          skipped?.examples.some(({ candidateTargetIds }) => candidateTargetIds?.includes(id))
        );
      });
    original.forEach(({ sobject, ...values }, id) => {
      const now = target.table(sobject).get(id);
      expect(now, `${id} is gone, ${details()}`).toBeTruthy();
      const lost = fieldsOf(values).filter((field) => now?.[field] !== values[field] && now?.[field] !== edits.get(id)?.[field]);
      expect(lost.length === 0 || isNamed(id), `${id} is not as it was and nobody says so: ${lost}, ${details()}`).toBe(true);
    });
    // The last edit of a person is worth as much as what was there before
    edits.forEach((fields, id) => {
      const now = OBJECTS.map((sobject) => target.table(sobject).get(id)).find(Boolean);
      const lost = Object.keys(fields).filter((field) => now?.[field] !== fields[field]);
      expect(lost.length === 0 || isNamed(id), `the edit of ${id} is lost and nobody says so: ${lost}, ${details()}`).toBe(true);
    });
  } finally {
    time.stop();
  }
}

describe('undo of several migrations', () => {
  it.each(Array.from({ length: RUNS }, (_, seed) => seed))(
    'never deletes what it did not create, and names what is not as before (seed %i)',
    (seed) => live(seed),
  );

  it.each(Array.from({ length: RUNS }, (_, seed) => seed))('leaves everything as it was, in any order (seed %i)', (seed) =>
    live(seed, true),
  );
});
