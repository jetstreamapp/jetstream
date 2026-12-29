import { isSameOrgId, removeFixedTargets } from '../fixed-targets';
import type { PackageManifest } from '../package';
import { readPackageManifest } from '../package';
import { getPackageRecipe } from '../package-action';
import { normalizeRecipe } from '../recipe';
import type { MigrationRecipe } from '../types';
import { buildRecipe, buildWorld, createController, TARGET_ORG } from './world';

const SPONSOR = '005000000000001AAA';

const createRecipe = (recipe: Partial<MigrationRecipe> = {}) =>
  normalizeRecipe({
    id: 'recipe',
    name: 'Test',
    roots: [{ id: 'root', sobject: 'Account', via: { kind: 'root' }, children: [] }],
    ...recipe,
  });

describe('removeFixedTargets', () => {
  const recipe = createRecipe({ objects: { Account: { constants: { Sponsor__c: SPONSOR, Status__c: 'New' } } }, setup: {} });

  it('remembers the fixed records it leaves out, until the field has another value', () => {
    const removed = normalizeRecipe(removeFixedTargets(recipe));
    expect(removed.objects.Account.constants).toEqual({ Status__c: 'New' });
    expect(removed.setup?.droppedConstants).toEqual({ Account: { Sponsor__c: SPONSOR } });
    // A second change of orgs does not forget it
    expect(normalizeRecipe(removeFixedTargets(removed)).setup?.droppedConstants).toEqual({ Account: { Sponsor__c: SPONSOR } });
    const chosen = normalizeRecipe({ ...removed, objects: { Account: { constants: { Sponsor__c: '005000000000002AAA' } } } });
    expect(chosen.setup).toEqual({});
  });

  it('says nothing when there was nothing to leave out', () => {
    expect(removeFixedTargets(createRecipe({ setup: {} })).setup).toEqual({});
  });
});

describe('isSameOrgId', () => {
  it('takes an Id of 15 and of 18 characters for the same, and an unknown one for another', () => {
    expect(isSameOrgId('00D000000000001', '00D000000000001AAA')).toBe(true);
    expect(isSameOrgId(undefined, undefined)).toBe(false);
  });
});

describe('a package with a fixed record', () => {
  async function openIn(orgId?: string) {
    const world = buildWorld();
    const objects = { Account: { constants: { OwnerId: SPONSOR } } };
    const controller = await createController(world, buildRecipe({ objects, setup: {} }));
    await controller.extract();
    const files = new Map<string, string>();
    await controller.exportPackage({ writeText: async (name, text) => void files.set(name, text) });
    const reader = { readText: async (name: string) => files.get(name) ?? null };
    const { manifest, sourceDescribes } = await readPackageManifest(reader);
    const target = Object.create(world.target, {
      info: { value: async () => ({ ...(await world.target.info()), ...(orgId ? { orgId } : {}) }) },
    });
    return getPackageRecipe(target, reader, manifest as PackageManifest, sourceDescribes);
  }

  it('keeps it in the org it was made for', async () => {
    const { objects, setup } = await openIn();
    expect(objects.Account.constants).toEqual({ OwnerId: SPONSOR });
    expect(setup?.droppedConstants).toBeUndefined();
    expect(TARGET_ORG).toBeTruthy();
  });

  it('leaves it out in another org, and remembers it', async () => {
    const { objects, setup } = await openIn('00Dother00000001AAA');
    expect(objects.Account.constants).toEqual({});
    expect(setup?.droppedConstants).toEqual({ Account: { OwnerId: SPONSOR } });
  });
});
