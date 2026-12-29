import type { MigrationController } from '../controller';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, confirmNewRecords, createController, ledgerRows } from './world';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 5, 12) });
});
afterEach(() => {
  vi.useRealTimers();
});

const anHourLater = () => vi.setSystemTime(Date.now() + 3_600_000);

async function migrate(world: World, name: string) {
  anHourLater();
  const next = { ...buildWorld(0), source: world.source, target: world.target, idMap: world.idMap };
  const controller = await createController(
    next,
    buildRecipe({
      name,
      roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name = 'S'" }, children: [] }],
      objects: { Account: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }, { kind: 'previousRun' }] } },
    }),
  );
  await controller.extract();
  await confirmNewRecords(controller);
  await approveAndLoad(controller);
  return { world: next, controller };
}

async function undo(controller: MigrationController) {
  anHourLater();
  await controller.undo({ confirmed: await controller.previewUndo() });
}

describe('records that are kept for a later migration', () => {
  it('no longer say to undo that one first once it was undone, without continuing the undo', async () => {
    const world = buildWorld(0);
    const [source] = world.source.seed('Account', [{ Name: 'S', Description: 'one' }]);
    world.target.seed('Account', [{ Name: 'S', Description: 'zero' }]);
    const first = await migrate(world, 'First');
    world.source.table('Account').get(source)!.Description = 'two';
    const second = await migrate(world, 'Second');
    await undo(first.controller);
    const rows = ledgerRows(first.world, 'Account');
    expect((await first.controller.getShownRecords(rows))[0].error?.message).toContain('Undo that one first');

    await undo(second.controller);
    const [shown] = await first.controller.getShownRecords(rows);
    expect(shown.state).toBe('undoFailed');
    expect(shown.error?.message).toBe('No later migration holds this record back any more. Continue the undo to take it back.');
    // Only what is shown: the record is looked at again when the undo goes on
    expect(ledgerRows(first.world, 'Account')).toEqual(rows);
  });
});
