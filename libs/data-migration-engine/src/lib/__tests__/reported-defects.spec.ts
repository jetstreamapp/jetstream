import { MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import { MigrationController } from '../controller';
import { readPackageManifest } from '../package';
import type { MigrationRecipe, OrgInfo } from '../types';
import { MigrationPausedError } from '../types';
import type { FakeOrg } from './fake-org';
import type { World } from './world';
import { approveAndLoad, buildRecipe, buildWorld, createController } from './world';

const upsertAccountsByName = (): MigrationRecipe =>
  buildRecipe({
    roots: [{ id: 'accounts', sobject: 'Account', via: { kind: 'root', where: "Name = 'Acme 0'" }, children: [] }],
    objects: { Account: { writeMode: 'upsert', matchKeys: [{ kind: 'fields', fields: ['Name'] }] } },
  });

async function exportFiles(world: World) {
  const exporter = await createController(world);
  await exporter.extract();
  const files = new Map<string, string>();
  await exporter.exportPackage({ writeText: async (name, text) => void files.set(name, text) });
  return files;
}

/** Opens a package as a new run, the way the app does each time a file is loaded */
async function openPackage(world: World, files: Map<string, string>, target: FakeOrg = world.target) {
  const reader = { readText: async (name: string) => files.get(name) ?? null };
  const { manifest, sourceDescribes } = await readPackageManifest(reader);
  const controller = await MigrationController.create({
    recipe: manifest.recipe,
    source: null,
    sourceInfo: manifest.source as OrgInfo | null,
    sourceDescribes,
    keyPrefixes: manifest.keyPrefixes,
    target,
    ledger: new MemoryLedger('package'),
    staging: new MemoryStagingStore(),
    idMap: world.idMap,
  });
  await controller.importPackage(reader, manifest);
  return controller;
}

describe('approval covers the records that were reviewed', () => {
  it('does not update another record that took over the match after the review', async () => {
    const world = buildWorld();
    const [reviewed, other] = world.target.seed('Account', [
      { Name: 'Acme 0', Industry: 'Old A' },
      { Name: 'Unrelated', Industry: 'Old B' },
    ]);
    const controller = await createController(world, upsertAccountsByName());
    await controller.extract();
    const [preview] = await controller.preview();
    expect(preview.update).toBe(1);
    expect(preview.samples.update[0].targetId).toBe(reviewed);

    Object.assign(world.target.table('Account').get(reviewed)!, { Name: 'Renamed' });
    Object.assign(world.target.table('Account').get(other)!, { Name: 'Acme 0' });

    await expect(controller.load({ approvedReview: preview.reviewId })).rejects.toThrow(MigrationPausedError);
    expect(world.target.table('Account').get(other)?.Industry).toBe('Old B');
    expect(world.target.table('Account').get(reviewed)?.Industry).toBe('Old A');
  });
});

describe('packages that are opened again', () => {
  it('does not propose records an earlier load of the package already created', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    const first = await openPackage(world, files);
    await approveAndLoad(first);
    const inserted = world.target.rows('Account').length;
    expect(inserted).toBe(3);

    const second = await openPackage(world, files);
    const preview = await second.preview();
    expect(preview.reduce((sum, { insert }) => sum + insert, 0)).toBe(0);
  });

  it('refuses the org the records came from as the target', async () => {
    const world = buildWorld();
    const files = await exportFiles(world);
    await expect(openPackage(world, files, world.source)).rejects.toThrow('The target org must be different from the source org.');
  });
});
