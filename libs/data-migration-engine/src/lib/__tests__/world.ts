import { MemoryIdMapStore, MemoryLedger, MemoryStagingStore } from '../adapters/memory-adapters';
import type { MigrationControllerOptions } from '../controller';
import { MigrationController } from '../controller';
import type { EngineTiming, LedgerRecord, MigrationRecipe, ScopeNode, SfRecord } from '../types';
import { FakeOrg, fakeDescribe, fakeOrgInfo } from './fake-org';

export const SOURCE_ORG = '00Dsrc000000001';
export const TARGET_ORG = '00Dtgt000000001';

export function buildDescribes() {
  return [
    fakeDescribe('User', '005', [
      { name: 'Name', nameField: true },
      { name: 'Username' },
      { name: 'Email', type: 'email' },
      { name: 'FederationIdentifier' },
      { name: 'EmployeeNumber' },
      { name: 'IsActive', type: 'boolean' },
    ]),
    fakeDescribe('Account', '001', [
      { name: 'Name', nameField: true, nillable: false },
      { name: 'ParentId', type: 'reference', referenceTo: ['Account'] },
      { name: 'OwnerId', type: 'reference', referenceTo: ['User'] },
      { name: 'Industry', type: 'picklist' },
      { name: 'Description', type: 'textarea' },
    ]),
    fakeDescribe('Contact', '003', [
      { name: 'LastName', nameField: true, nillable: false },
      { name: 'Email', type: 'email' },
      { name: 'AccountId', type: 'reference', referenceTo: ['Account'], cascadeDelete: true },
      { name: 'ReportsToId', type: 'reference', referenceTo: ['Contact'] },
    ]),
    fakeDescribe('Case', '500', [
      { name: 'Subject', nameField: true },
      { name: 'AccountId', type: 'reference', referenceTo: ['Account'] },
      { name: 'ContactId', type: 'reference', referenceTo: ['Contact'] },
      { name: 'ParentId', type: 'reference', referenceTo: ['Case'] },
    ]),
    fakeDescribe('Detail__c', 'a00', [
      { name: 'Name', nameField: true },
      { name: 'Account__c', type: 'reference', referenceTo: ['Account'], nillable: false, updateable: false },
    ]),
  ];
}

/** What a describe says about the objects that point at each object. Undo looks for records of others with it. */
export function addChildRelationships(org: FakeOrg) {
  org.describes.forEach((describe, sobject) => {
    describe.childRelationships = Array.from(org.describes.values()).flatMap(({ name, fields }) =>
      fields
        .filter(({ name: field, type, referenceTo }) => type === 'reference' && referenceTo?.includes(sobject) && !field.endsWith('ById'))
        .map(({ name: field, ...rest }) => ({
          childSObject: name,
          field,
          relationshipName: `${name}_${field}`,
          cascadeDelete: !!(rest as { cascadeDelete?: boolean }).cascadeDelete,
        })),
    ) as typeof describe.childRelationships;
  });
}

export function child(sobject: string, field: string, children: ScopeNode[] = []): ScopeNode {
  return { id: `${sobject}.${field}`, sobject, via: { kind: 'child', field }, children };
}

export function buildRecipe(overrides: Partial<MigrationRecipe> = {}): MigrationRecipe {
  return {
    schemaVersion: 1,
    id: 'test',
    name: 'Test',
    roots: [
      {
        id: 'accounts',
        sobject: 'Account',
        via: { kind: 'root', where: "Name LIKE 'Acme%'" },
        children: [child('Contact', 'AccountId'), child('Case', 'AccountId'), child('Detail__c', 'Account__c')],
      },
    ],
    objects: {},
    references: {},
    ...overrides,
  } as MigrationRecipe;
}

export interface World {
  source: FakeOrg;
  target: FakeOrg;
  ledger: MemoryLedger;
  staging: MemoryStagingStore;
  idMap: MemoryIdMapStore;
  ids: Record<string, string[]>;
}

/** Every world is a migration of its own to the history, like in the app */
let runCount = 0;

export function buildWorld(accountCount = 3): World {
  const source = new FakeOrg(fakeOrgInfo(SOURCE_ORG, { sandboxName: 'full' }), buildDescribes());
  const target = new FakeOrg(fakeOrgInfo(TARGET_ORG, { sandboxName: 'partial' }), buildDescribes());
  const [owner, missingOwner] = source.seed('User', [
    { Name: 'Ada Owner', Username: 'ada@example.com.full', Email: 'ada@example.com.invalid', IsActive: true },
    { Name: 'Gone User', Username: 'gone@example.com.full', Email: 'gone@example.com', IsActive: true },
  ]);
  target.seed('User', [{ Name: 'Ada Owner', Username: 'ada@example.com.partial', Email: 'ada@example.com.invalid', IsActive: true }]);

  const accounts = source.seed(
    'Account',
    Array.from({ length: accountCount }, (_, i) => ({
      Name: `Acme ${i}`,
      Industry: 'Energy',
      OwnerId: i === 1 ? missingOwner : owner,
      Description: i === 0 ? '{"a":1}' : null,
    })),
  );
  // Acme 1 and Acme 2 are children of Acme 0, and Acme 0 was created first, so the parent exists when they are written
  if (accounts[1]) {
    source.table('Account').get(accounts[1])!.ParentId = accounts[0];
  }
  if (accounts[2]) {
    // A parent created after its child: only a later update can set this lookup
    source.table('Account').get(accounts[0])!.ParentId = accounts[2];
  }
  source.seed('Account', [{ Name: 'Other company' }]);
  const contacts = source.seed(
    'Contact',
    accounts.flatMap((AccountId, i) => [
      { LastName: `Lead ${i}`, Email: `lead${i}@example.com`, AccountId },
      { LastName: `Report ${i}`, Email: `report${i}@example.com`, AccountId },
    ]),
  );
  contacts.forEach((contactId, i) => {
    if (i % 2 === 1) {
      source.table('Contact').get(contactId)!.ReportsToId = contacts[i - 1];
    }
  });
  const cases = source.seed(
    'Case',
    accounts.map((AccountId, i) => ({ Subject: `Case ${i}`, AccountId, ContactId: contacts[i * 2] })),
  );
  const details = source.seed(
    'Detail__c',
    accounts.map((accountId, i) => ({ Name: `Detail ${i}`, Account__c: accountId })),
  );
  return {
    source,
    target,
    ledger: new MemoryLedger(`run-${++runCount}`),
    staging: new MemoryStagingStore(),
    idMap: new MemoryIdMapStore(),
    ids: { accounts, contacts, cases, details },
  };
}

export function createController(
  world: World,
  recipe = buildRecipe(),
  timing: Partial<EngineTiming> = {},
  options: Partial<MigrationControllerOptions> = {},
) {
  return MigrationController.create({
    recipe,
    source: world.source,
    target: world.target,
    ledger: world.ledger,
    staging: world.staging,
    idMap: world.idMap,
    timing: { lostRequestMs: 0, lostRequestPollMs: 1, retryDelayMs: 1, bulkPollMs: 1, ...timing },
    ...options,
  });
}

/** What the review does: shows what will be written, then writes failed and waiting records the way it showed */
export async function approveAndLoad(controller: MigrationController) {
  const preview = await controller.preview();
  await controller.retry(undefined, { approvedReview: preview[0].reviewId, requireReview: true });
  return preview;
}

export function ledgerRows(world: World, sobject?: string): LedgerRecord[] {
  return Array.from(world.ledger.records.values()).filter((row) => !sobject || row.sobject === sobject);
}

export function byName(org: FakeOrg, sobject: string, field: string, value: string): SfRecord {
  const record = org.rows(sobject).find((row) => row[field] === value);
  if (!record) {
    throw new Error(`${sobject} ${value} not found`);
  }
  return record;
}

/** The user says that every record no earlier migration knows is new */
export async function confirmNewRecords(controller: MigrationController) {
  for (const gap of await controller.getHistoryGaps()) {
    await controller.confirmInserts(gap);
  }
}
