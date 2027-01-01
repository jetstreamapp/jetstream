import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import { checkMigration, MigrationController } from '../controller';
import { readPackageManifest } from '../package';
import type * as TargetPolicy from '../target-policy';
import { ALLOW_PRODUCTION_TARGETS, assertTargetAllowed, getTargetBlockReason } from '../target-policy';
import type { OrgInfo } from '../types';
import type { FakeOrg } from './fake-org';
import { fakeOrgInfo } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, createController, SOURCE_ORG, TARGET_ORG } from './world';

const { actual } = vi.hoisted(() => ({ actual: {} as typeof TargetPolicy }));
vi.mock('../target-policy', async (importOriginal) => {
  Object.assign(actual, await importOriginal<typeof TargetPolicy>());
  return { ...actual, assertTargetAllowed: vi.fn(actual.assertTargetAllowed) };
});

const NOT_A_SANDBOX = 'QA is not a sandbox';
const UNCONFIRMED = 'Could not confirm that QA is a sandbox';

function setKind(org: FakeOrg, orgId: string, isSandbox: boolean | null) {
  vi.spyOn(org, 'info').mockResolvedValue(fakeOrgInfo(orgId, { label: 'QA', isSandbox }));
}

function countWrites(world: World) {
  const write = vi.fn();
  const { beforeWrite } = world.target;
  world.target.beforeWrite = (...args) => {
    write();
    return beforeWrite?.(...args);
  };
  return write;
}

/** Records copied with one of the contacts rejected, so there is something to retry and to undo */
async function loadedWithFailure() {
  const world = buildWorld();
  const controller = await createController(world);
  await controller.extract();
  await approveAndLoad(controller);
  const [row] = Array.from(world.ledger.records.values()).filter(({ sobject }) => sobject === 'Case');
  await world.ledger.updateRecords([{ sourceId: row.sourceId, patch: { state: 'failed' } }]);
  return { world, controller };
}

async function openPackage(world: World) {
  const exporter = await createController({ ...world, ledger: new MemoryLedger('export'), staging: new MemoryStagingStore() });
  await exporter.extract();
  const files = new Map<string, string>();
  await exporter.exportPackage({ writeText: async (name, text) => void files.set(name, text) });
  const reader = { readText: async (name: string) => files.get(name) ?? null };
  const { manifest, sourceDescribes } = await readPackageManifest(reader);
  return () =>
    MigrationController.create({
      recipe: manifest.recipe,
      source: null,
      sourceInfo: manifest.source as OrgInfo | null,
      sourceDescribes,
      keyPrefixes: manifest.keyPrefixes,
      target: world.target,
      ledger: world.ledger,
      staging: world.staging,
    });
}

describe('target policy', () => {
  beforeEach(() => {
    vi.mocked(assertTargetAllowed).mockImplementation((target) => actual.assertTargetAllowed(target));
  });

  it('is off for production, and blocks an org that is not known to be a sandbox', () => {
    expect(ALLOW_PRODUCTION_TARGETS).toBe(false);
    expect(getTargetBlockReason({ label: 'QA', isSandbox: true })).toBeNull();
    expect(getTargetBlockReason({ label: 'QA', isSandbox: false })).toContain(NOT_A_SANDBOX);
    expect(getTargetBlockReason({ label: 'QA', isSandbox: null })).toContain(UNCONFIRMED);
    expect(getTargetBlockReason({ label: 'QA', isSandbox: undefined as unknown as null })).toContain(UNCONFIRMED);
    expect(getTargetBlockReason({ label: 'QA', isSandbox: false }, true)).toBeNull();
  });

  it.each([
    ['production', false, NOT_A_SANDBOX],
    ['an unknown kind of org', null, UNCONFIRMED],
  ])('refuses %s as the target of a new migration, before anything is stored or read', async (_name, isSandbox, message) => {
    const world = buildWorld();
    setKind(world.target, TARGET_ORG, isSandbox);
    await expect(createController(world)).rejects.toThrow(message);
    await expect(checkMigration(buildRecipe(), world.source, world.target)).rejects.toThrow(message);
    expect((await world.ledger.getRun()).targetOrgId).toBeNull();
    expect(world.source.queries).toEqual([]);
  });

  it('allows a production source', async () => {
    const world = buildWorld();
    setKind(world.source, SOURCE_ORG, false);
    const controller = await createController(world);
    await controller.extract();
    await approveAndLoad(controller);
    expect(world.target.rows('Account')).toHaveLength(3);
  });

  it('refuses production as the target of a package', async () => {
    const world = buildWorld();
    const open = await openPackage(world);
    setKind(world.target, TARGET_ORG, false);
    await expect(open()).rejects.toThrow(NOT_A_SANDBOX);
    expect((await world.ledger.getRun()).targetOrgId).toBeNull();
  });

  describe('a stored migration whose target cannot be written to', () => {
    const OFFLINE = 'Session expired or invalid';
    const unreachable = (org: FakeOrg) => {
      vi.spyOn(org, 'info').mockRejectedValue(new Error(OFFLINE));
      vi.spyOn(org, 'describe').mockRejectedValue(new Error(OFFLINE));
    };

    it.each<[string, (org: FakeOrg) => void, string]>([
      ['is production', (org) => setKind(org, TARGET_ORG, false), NOT_A_SANDBOX],
      ['does not say what it is', (org) => setKind(org, TARGET_ORG, null), UNCONFIRMED],
      ['cannot be reached', unreachable, OFFLINE],
    ])('opens read-only when it %s', async (_name, breakTarget, reason) => {
      const { world } = await loadedWithFailure();
      const write = countWrites(world);
      breakTarget(world.target);
      const before = JSON.stringify([await world.ledger.getRun(), Array.from(world.ledger.records.entries())]);

      const controller = await createController(world);
      expect(controller.readOnlyReason).toContain(reason);
      expect(controller.orgs.target.orgId).toBe(TARGET_ORG);

      // Everything that only needs this device still works
      expect(controller.plan.order).toHaveLength(4);
      expect((await controller.summary()).records.Account.created).toBe(3);
      const files = new Map<string, string>();
      const writer = { writeText: async (name: string, text: string) => void files.set(name, text) };
      expect(await controller.exportResults(writer, 'results.csv')).toBe(world.ledger.records.size);
      const manifest = await controller.exportPackage(writer);
      expect(Object.keys(manifest.objects)).toHaveLength(4);
      await controller.errorGroups();

      const [row] = Array.from(world.ledger.records.values());
      const reader = { readText: async (name: string) => files.get(name) ?? null };
      const refused: [string, () => Promise<unknown>][] = [
        ['load', () => controller.load()],
        ['retry', () => controller.retry()],
        ['undo', () => controller.undo()],
        ['previewUndo', () => controller.previewUndo()],
        ['resolve', () => controller.resolve()],
        ['preview', () => controller.preview()],
        ['extract', () => controller.extract()],
        ['extractMore', () => controller.extractMore()],
        ['importPackage', () => controller.importPackage(reader, manifest)],
        ['verify', () => controller.verify()],
        ['decide', () => controller.decide([row.sourceId], { kind: 'skip' })],
        ['overrideReference', () => controller.overrideReference(world.ids.accounts[0], null)],
      ];
      for (const [name, action] of refused) {
        await expect(action(), name).rejects.toThrow(reason);
      }
      expect(write).not.toHaveBeenCalled();
      expect(JSON.stringify([await world.ledger.getRun(), Array.from(world.ledger.records.entries())])).toBe(before);
    });

    it('stays read-only once the org answers again, until it is opened again', async () => {
      const { world } = await loadedWithFailure();
      unreachable(world.target);
      const controller = await createController(world);
      vi.restoreAllMocks();
      vi.mocked(assertTargetAllowed).mockImplementation((target) => actual.assertTargetAllowed(target));
      await expect(controller.undo()).rejects.toThrow(OFFLINE);

      const reopened = await createController(world);
      expect(reopened.readOnlyReason).toBeNull();
      await reopened.undo();
      expect(world.target.rows('Account')).toHaveLength(0);
    });

    it('still refuses another org than the one it was started with', async () => {
      const { world } = await loadedWithFailure();
      setKind(world.target, '00Doth000000001', false);
      await expect(createController(world)).rejects.toThrow('This migration belongs to another target org');
    });
  });

  it('checks again before load, retry and undo', async () => {
    const { world, controller } = await loadedWithFailure();
    const write = countWrites(world);
    setKind(world.target, TARGET_ORG, false);
    const before = JSON.stringify(await world.ledger.getRun());
    await expect(controller.load()).rejects.toThrow(NOT_A_SANDBOX);
    await expect(controller.retry()).rejects.toThrow(NOT_A_SANDBOX);
    await expect(controller.undo()).rejects.toThrow(NOT_A_SANDBOX);
    expect(write).not.toHaveBeenCalled();
    expect(JSON.stringify(await world.ledger.getRun())).toBe(before);
    expect(Array.from(world.ledger.records.values()).filter(({ state }) => state === 'failed')).toHaveLength(1);
  });

  it('can be tried again after the org could not be reached', async () => {
    const { world, controller } = await loadedWithFailure();
    const write = countWrites(world);
    vi.spyOn(world.target, 'info').mockRejectedValueOnce(new Error('Offline'));
    await expect(controller.undo()).rejects.toThrow('Offline');
    expect(write).not.toHaveBeenCalled();
    await controller.undo();
    expect((await world.ledger.getRun()).phase).toBe('undone');
    expect(world.target.rows('Account')).toHaveLength(0);
  });

  it('loads and undoes in production once the switch is on', async () => {
    vi.mocked(assertTargetAllowed).mockImplementation((target) => actual.assertTargetAllowed(target, true));
    const world = buildWorld();
    setKind(world.target, TARGET_ORG, false);
    const controller = await createController(world);
    await controller.extract();
    await approveAndLoad(controller);
    expect(world.target.rows('Account')).toHaveLength(3);
    await controller.undo();
    expect(world.target.rows('Account')).toHaveLength(0);
  });
});
