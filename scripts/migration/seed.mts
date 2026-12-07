/**
 * Creates (or removes) a named set of test records in a sandbox. Every record carries the marker `JSMIG <fixture>`
 * at the start of its name, which is how it is found again.
 *
 *   pnpm migration:seed tree --org ent1.full
 *   pnpm migration:seed tree --org ent1.partial --wipe
 *   pnpm migration:seed volume --org ent1.full --accounts 2000 --contacts 3
 *
 * The `complex` fixture needs the metadata in `metadata/` deployed first (see the README). It also creates users,
 * and seeds the target with records that already exist so matching has something to find:
 *   pnpm migration:seed complex --org ent1.full --role source
 *   pnpm migration:seed complex --org ent1.partial --role target
 */
import type { RestOrgClient, SfRecord } from '@jetstream/data-migration-engine';
import { toCsv } from '@jetstream/data-migration-engine';
import { getOrgClient, parseArgs } from './lib/orgs.mts';

interface SeedRecord {
  ref: string;
  fields: SfRecord;
  /** field -> ref of another seeded record */
  lookups?: Record<string, string>;
}

interface SeedObject {
  sobject: string;
  markerField: string;
  records: SeedRecord[];
}

const MARKER = 'JSMIG';
const range = (count: number) => Array.from({ length: count }, (_, i) => i);

function treeFixture(marker: string): SeedObject[] {
  const industries = ['Technology', 'Banking', 'Energy', 'Retail'];
  const accounts: SeedRecord[] = range(6).map((i) => ({
    ref: `a${i}`,
    fields: {
      Name: `${marker} Account ${i}`,
      Phone: `555-010${i}`,
      Website: `https://example.com/${i}`,
      Industry: industries[i % industries.length],
      NumberOfEmployees: 10 * (i + 1),
      AnnualRevenue: 1000.5 * (i + 1),
      BillingCity: 'Bozeman',
      BillingState: 'MT',
      // Text that looks like a reference token or JSON must arrive unchanged
      Description:
        i === 0
          ? '{"config":{"enabled":true,"items":[1,2,3]}}'
          : i === 1
            ? '=SUM(1,2) + "quoted", and a\nsecond line'
            : `Notes for account ${i}`,
    },
    // a0 is the root; a1 and a2 are its children; a3 is a grandchild; a4 and a5 stand alone
    lookups: i === 1 || i === 2 ? { ParentId: 'a0' } : i === 3 ? { ParentId: 'a1' } : undefined,
  }));
  const contacts: SeedRecord[] = range(20).map((i) => ({
    ref: `c${i}`,
    fields: {
      FirstName: `First${i}`,
      LastName: `${marker} Contact ${i}`,
      Email: `jsmig.contact${i}@example.com`,
      Title: i % 5 === 0 ? 'Manager' : 'Analyst',
    },
    lookups: { AccountId: `a${i % 5}`, ...(i % 5 !== 0 ? { ReportsToId: `c${i - (i % 5)}` } : {}) },
  }));
  const opportunities: SeedRecord[] = range(10).map((i) => ({
    ref: `o${i}`,
    fields: {
      Name: `${marker} Opportunity ${i}`,
      StageName: i % 2 ? 'Prospecting' : 'Qualification',
      CloseDate: `2027-0${(i % 9) + 1}-15`,
      Amount: 2500 * (i + 1),
    },
    lookups: { AccountId: `a${i % 4}` },
  }));
  const roles: SeedRecord[] = range(10).map((i) => ({
    ref: `r${i}`,
    fields: { Role: 'Decision Maker', IsPrimary: true },
    lookups: { OpportunityId: `o${i}`, ContactId: `c${i}` },
  }));
  const cases: SeedRecord[] = range(15).map((i) => ({
    ref: `k${i}`,
    fields: {
      Subject: `${marker} Case ${i}`,
      Status: 'New',
      Origin: 'Web',
      Priority: i % 3 ? 'Medium' : 'High',
      Description: `Case body ${i}`,
    },
    lookups: { AccountId: `a${i % 5}`, ContactId: `c${i}`, ...(i % 3 ? { ParentId: `k${i - 1}` } : {}) },
  }));
  const tasks: SeedRecord[] = range(10).map((i) => ({
    ref: `t${i}`,
    fields: { Subject: `${marker} Task ${i}`, Status: 'Not Started', Priority: 'Normal', ActivityDate: '2027-03-01' },
    lookups: { WhatId: i % 3 === 0 ? `a${i % 5}` : i % 3 === 1 ? `o${i}` : `k${i}`, WhoId: `c${i}` },
  }));
  return [
    { sobject: 'Account', markerField: 'Name', records: accounts },
    { sobject: 'Contact', markerField: 'LastName', records: contacts },
    { sobject: 'Opportunity', markerField: 'Name', records: opportunities },
    { sobject: 'OpportunityContactRole', markerField: '', records: roles },
    { sobject: 'Case', markerField: 'Subject', records: cases },
    { sobject: 'Task', markerField: 'Subject', records: tasks },
  ];
}

function volumeFixture(marker: string, accountCount: number, contactsPerAccount: number): SeedObject[] {
  const accounts: SeedRecord[] = range(accountCount).map((i) => ({
    ref: `a${i}`,
    fields: {
      Name: `${marker} Account ${String(i).padStart(7, '0')}`,
      Phone: '555-0100',
      Industry: 'Technology',
      Description: 'x'.repeat(200),
    },
  }));
  const contacts: SeedRecord[] = range(accountCount * contactsPerAccount).map((i) => ({
    ref: `c${i}`,
    fields: { FirstName: 'Volume', LastName: `${marker} Contact ${String(i).padStart(7, '0')}`, Email: `jsmig.volume${i}@example.com` },
    lookups: { AccountId: `a${Math.floor(i / contactsPerAccount)}` },
  }));
  return [
    { sobject: 'Account', markerField: 'Name', records: accounts },
    { sobject: 'Contact', markerField: 'LastName', records: contacts },
  ];
}

type Role = 'source' | 'target';

interface TestUser {
  /** The part of the username before the @, and the alias */
  key: string;
  firstName: string;
  email: string;
  federationId?: string;
  active?: boolean;
}

/**
 * The same six people in both orgs, set up so each one is found in the target a different way (or not at all).
 * `ref` is how the fixture points at them; a ref with no user in an org does not exist there.
 */
const TEST_USERS: { ref: string; why: string; source?: TestUser; target: TestUser[] }[] = [
  {
    ref: 'alice',
    why: 'same username apart from the sandbox suffix',
    source: { key: 'jsmig.alice', firstName: 'Alice', email: 'jsmig.alice@example.com' },
    target: [{ key: 'jsmig.alice', firstName: 'Alice', email: 'jsmig.alice@example.com' }],
  },
  {
    ref: 'bob',
    why: 'different username and email, same federation Id',
    source: { key: 'jsmig.bob', firstName: 'Bob', email: 'jsmig.bob@example.com', federationId: 'jsmig-bob' },
    target: [{ key: 'jsmig.robert', firstName: 'Robert', email: 'jsmig.robert@example.com', federationId: 'jsmig-bob' }],
  },
  {
    ref: 'carol',
    why: 'different username, same email',
    source: { key: 'jsmig.carol', firstName: 'Carol', email: 'jsmig.carol@example.com' },
    target: [{ key: 'jsmig.caroline', firstName: 'Caroline', email: 'jsmig.carol@example.com' }],
  },
  {
    ref: 'dave',
    why: 'only in the source',
    source: { key: 'jsmig.dave', firstName: 'Dave', email: 'jsmig.dave@example.com' },
    target: [],
  },
  {
    ref: 'erin',
    why: 'same username, inactive in the target',
    source: { key: 'jsmig.erin', firstName: 'Erin', email: 'jsmig.erin@example.com' },
    target: [{ key: 'jsmig.erin', firstName: 'Erin', email: 'jsmig.erin@example.com', active: false }],
  },
  {
    ref: 'frank',
    why: 'two users in the target share the email',
    source: { key: 'jsmig.frank', firstName: 'Frank', email: 'jsmig.frank@example.com' },
    target: [
      { key: 'jsmig.frank.one', firstName: 'Frank', email: 'jsmig.frank@example.com' },
      { key: 'jsmig.frank.two', firstName: 'Franklin', email: 'jsmig.frank@example.com' },
    ],
  },
];
const USER_REFS = TEST_USERS.map(({ ref }) => ref);

async function queryAll(client: RestOrgClient, soql: string) {
  const rows: SfRecord[] = [];
  await client.queryPages(soql, async (records) => {
    rows.push(...records);
  });
  return rows;
}

function assertCreated(what: string, results: { success: boolean; errors: unknown }[]) {
  const failed = results.find(({ success }) => !success);
  if (failed) {
    throw new Error(`${what} failed: ${JSON.stringify(failed.errors)}`);
  }
}

/**
 * Creates the test users that are missing and gives everyone access to the custom objects. Returns the Ids the
 * fixture points at: `u:<ref>` users, `q:<name>` queues and `rt:<name>` record types.
 */
async function prepareOrg(client: RestOrgClient, role: Role): Promise<Map<string, string>> {
  const { sandboxName, userId } = await client.info();
  const refs = new Map<string, string>();
  const toUsername = (key: string) => `${key}@jsmig-jetstream-ent1.example.${sandboxName}`;
  const wanted = TEST_USERS.flatMap(({ ref, source, target }) =>
    (role === 'source' ? (source ? [source] : []) : target).map((user) => ({ ref, user, username: toUsername(user.key) })),
  );

  const [profile] = await queryAll(client, `SELECT Id FROM Profile WHERE Name = 'Standard User'`);
  const existing = await queryAll(
    client,
    `SELECT Id, Username FROM User WHERE Username IN (${wanted.map(({ username }) => `'${username}'`).join(',')})`,
  );
  const idsByUsername = new Map(existing.map(({ Id, Username }) => [String(Username).toLowerCase(), Id as string]));
  const missing = wanted.filter(({ username }) => !idsByUsername.has(username));
  if (missing.length) {
    const results = await client.collections(
      'insert',
      'User',
      missing.map(({ user, username }) => ({
        Username: username,
        FirstName: user.firstName,
        LastName: 'JSMIG Test',
        Email: user.email,
        Alias: user.key.replace(/[^a-z]/g, '').slice(-8),
        FederationIdentifier: user.federationId ?? null,
        ProfileId: profile.Id,
        TimeZoneSidKey: 'America/Denver',
        LocaleSidKey: 'en_US',
        EmailEncodingKey: 'UTF-8',
        LanguageLocaleKey: 'en_US',
      })),
    );
    assertCreated('Creating users', results);
    results.forEach(({ id }, i) => idsByUsername.set(missing[i].username, id as string));
    console.log(`  User: created ${missing.length}`);
  }
  wanted.forEach(({ ref, username }) => {
    // Where the target has two users for one person, the fixture never points at them, so either will do
    refs.set(`u:${ref}`, idsByUsername.get(username) as string);
  });

  const userIds = [userId, ...idsByUsername.values()];
  const permissionSets = await queryAll(client, `SELECT Id FROM PermissionSet WHERE Name IN ('JSMIG_Test', 'JSMIG_Test_Source_Only')`);
  const assigned = new Set(
    (
      await queryAll(
        client,
        `SELECT AssigneeId, PermissionSetId FROM PermissionSetAssignment WHERE PermissionSetId IN (${permissionSets.map(({ Id }) => `'${Id}'`).join(',')})`,
      )
    ).map(({ AssigneeId, PermissionSetId }) => `${AssigneeId}:${PermissionSetId}`),
  );
  const assignments = permissionSets.flatMap(({ Id }) =>
    userIds.filter((assigneeId) => !assigned.has(`${assigneeId}:${Id}`)).map((AssigneeId) => ({ AssigneeId, PermissionSetId: Id })),
  );
  if (assignments.length) {
    assertCreated('Assigning permission sets', await client.collections('insert', 'PermissionSetAssignment', assignments));
  }

  // A user can only be made inactive after the permission set is assigned
  const inactive = wanted
    .filter(({ user }) => user.active === false)
    .map(({ username }) => ({ Id: idsByUsername.get(username), IsActive: false }));
  if (inactive.length) {
    assertCreated('Deactivating users', await client.collections('update', 'User', inactive));
  }

  (await queryAll(client, `SELECT Id, DeveloperName FROM Group WHERE Type = 'Queue' AND DeveloperName LIKE 'JSMIG%'`)).forEach(
    ({ Id, DeveloperName }) => refs.set(`q:${DeveloperName}`, Id),
  );
  (await queryAll(client, `SELECT Id, DeveloperName FROM RecordType WHERE SobjectType = 'JSMIG_Project__c'`)).forEach(
    ({ Id, DeveloperName }) => refs.set(`rt:${DeveloperName}`, Id),
  );
  return refs;
}

/**
 * A migration that exercises most of what the tool handles: standard and custom objects, a master-detail child, a
 * many-to-many junction, lookups within one object (including two records that point at each other), record
 * types, queues, activities on a custom object, a field the target does not have, and owners spread over users
 * who are each found in the target a different way.
 */
function complexSourceFixture(marker: string): SeedObject[] {
  const owner = (i: number) => `u:${USER_REFS[i % USER_REFS.length]}`;
  const accounts: SeedRecord[] = range(8).map((i) => ({
    ref: `a${i}`,
    fields: { Name: `${marker} Account ${i}`, Phone: `555-020${i}`, Industry: i % 2 ? 'Technology' : 'Banking', BillingCity: 'Bozeman' },
    lookups: { OwnerId: owner(i), ...(i >= 1 && i <= 3 ? { ParentId: 'a0' } : {}) },
  }));
  const contacts: SeedRecord[] = range(24).map((i) => ({
    ref: `c${i}`,
    fields: { FirstName: `First${i}`, LastName: `${marker} Contact ${i}`, Email: `jsmig.complex${i}@example.com` },
    lookups: { AccountId: `a${i % 8}`, OwnerId: owner(i + 1), ...(i >= 8 ? { ReportsToId: `c${i % 8}` } : {}) },
  }));
  const opportunities: SeedRecord[] = range(10).map((i) => ({
    ref: `o${i}`,
    fields: { Name: `${marker} Opportunity ${i}`, StageName: 'Prospecting', CloseDate: `2027-0${(i % 9) + 1}-15`, Amount: 1500 * (i + 1) },
    lookups: { AccountId: `a${i % 8}`, OwnerId: owner(i + 2) },
  }));
  const roles: SeedRecord[] = range(10).map((i) => ({
    ref: `r${i}`,
    fields: { Role: 'Decision Maker', IsPrimary: true },
    lookups: { OpportunityId: `o${i}`, ContactId: `c${i}` },
  }));
  // A third are owned by a queue both orgs have, a third by a queue only the source has, a third by users
  const caseOwners = ['q:JSMIG_Support', 'q:JSMIG_Escalations'];
  const cases: SeedRecord[] = range(12).map((i) => ({
    ref: `k${i}`,
    fields: { Subject: `${marker} Case ${i}`, Status: 'New', Origin: 'Web', Priority: 'Medium' },
    lookups: { AccountId: `a${i % 8}`, ContactId: `c${i}`, OwnerId: caseOwners[i % 3] ?? owner(i) },
  }));
  const statuses = ['Planned', 'Active', 'On Hold', 'Done'];
  const projects: SeedRecord[] = range(12).map((i) => ({
    ref: `p${i}`,
    fields: {
      Name: `${marker} Project ${i}`,
      External_Id__c: `PRJ-${String(i).padStart(3, '0')}`,
      Status__c: statuses[i % statuses.length],
      Budget__c: 10000 * (i + 1),
      Start_Date__c: `2027-${String((i % 12) + 1).padStart(2, '0')}-01`,
      Notes__c: `Notes for project ${i}\nwith a second line`,
      Legacy_Code__c: `LEG-${i}`,
    },
    lookups: {
      RecordTypeId: i % 2 ? 'rt:Customer' : 'rt:Internal',
      Account__c: `a${i % 8}`,
      Project_Manager__c: owner(i),
      OwnerId: owner(i + 3),
      // p1 to p3 belong to p0; p4 and p5 point at each other, which can only be written in two passes
      ...(i >= 1 && i <= 3
        ? { Parent_Project__c: 'p0' }
        : i === 4
          ? { Parent_Project__c: 'p5' }
          : i === 5
            ? { Parent_Project__c: 'p4' }
            : {}),
    },
  }));
  const projectTasks: SeedRecord[] = range(36).map((i) => ({
    ref: `pt${i}`,
    fields: { Name: `${marker} Project Task ${i}`, Hours__c: 1.5 * ((i % 6) + 1), Done__c: i % 4 === 0 },
    lookups: {
      Project__c: `p${i % 12}`,
      Assigned_To__c: owner(i),
      Contact__c: `c${i % 24}`,
      ...(i >= 12 ? { Depends_On__c: `pt${i - 12}` } : {}),
    },
  }));
  const colors = ['Red', 'Green', 'Blue'];
  const tags: SeedRecord[] = range(6).map((i) => ({
    ref: `g${i}`,
    fields: { Name: `${marker} Tag ${i}`, Color__c: colors[i % colors.length] },
  }));
  const projectTags: SeedRecord[] = range(20).map((i) => ({
    ref: `j${i}`,
    fields: {},
    lookups: { Project__c: `p${i % 12}`, Tag__c: `g${(i + Math.floor(i / 12)) % 6}` },
  }));
  const activities: SeedRecord[] = range(10).map((i) => ({
    ref: `t${i}`,
    fields: { Subject: `${marker} Task ${i}`, Status: 'Not Started', Priority: 'Normal', ActivityDate: '2027-03-01' },
    lookups: { WhatId: i % 2 ? `p${i}` : `a${i % 8}`, WhoId: `c${i}`, OwnerId: owner(i) },
  }));
  return [
    { sobject: 'Account', markerField: 'Name', records: accounts },
    { sobject: 'Contact', markerField: 'LastName', records: contacts },
    { sobject: 'Opportunity', markerField: 'Name', records: opportunities },
    { sobject: 'OpportunityContactRole', markerField: '', records: roles },
    { sobject: 'Case', markerField: 'Subject', records: cases },
    { sobject: 'JSMIG_Project__c', markerField: 'Name', records: projects },
    { sobject: 'JSMIG_Project_Task__c', markerField: 'Name', records: projectTasks },
    { sobject: 'JSMIG_Tag__c', markerField: 'Name', records: tags },
    { sobject: 'JSMIG_Project_Tag__c', markerField: '', records: projectTags },
    { sobject: 'Task', markerField: 'Subject', records: activities },
  ];
}

/** What is already in the target before the migration, so matching finds one, none or several records */
function complexTargetFixture(marker: string): SeedObject[] {
  return [
    {
      sobject: 'Account',
      markerField: 'Name',
      records: [
        // Matches by name, with a different phone number: an update
        { ref: 'a0', fields: { Name: `${marker} Account 0`, Phone: '555-9999', Industry: 'Banking' } },
        // Two records with the name of one source record: the tool has to ask which one
        { ref: 'a5a', fields: { Name: `${marker} Account 5`, Phone: '555-0001' } },
        { ref: 'a5b', fields: { Name: `${marker} Account 5`, Phone: '555-0002' } },
      ],
    },
    {
      sobject: 'JSMIG_Tag__c',
      markerField: 'Name',
      // Half of the tags exist already, with the same values
      records: range(3).map((i) => ({ ref: `g${i}`, fields: { Name: `${marker} Tag ${i}`, Color__c: ['Red', 'Green', 'Blue'][i] } })),
    },
    {
      sobject: 'JSMIG_Project__c',
      markerField: 'Name',
      // Found by external Id, not by name
      records: range(2).map((i) => ({
        ref: `p${i}`,
        fields: { Name: `${marker} Project ${i} (old name)`, External_Id__c: `PRJ-00${i}`, Status__c: 'Planned' },
        lookups: { RecordTypeId: 'rt:Internal' },
      })),
    },
  ];
}

/** Children before parents */
const WIPE_ORDER: [string, string][] = [
  ['JSMIG_Project_Task__c', 'Name'],
  ['JSMIG_Project__c', 'Name'],
  ['JSMIG_Tag__c', 'Name'],
  ['Task', 'Subject'],
  ['Event', 'Subject'],
  ['Case', 'Subject'],
  ['Opportunity', 'Name'],
  ['Contact', 'LastName'],
  ['Account', 'Name'],
];

async function wipe(client: RestOrgClient, marker: string) {
  for (const [sobject, field] of WIPE_ORDER) {
    // Cases with a parent case are deleted in several rounds because a parent cannot go before its children
    for (let round = 0; round < 6; round++) {
      const ids: string[] = [];
      try {
        await client.queryPages(`SELECT Id FROM ${sobject} WHERE ${field} LIKE '${marker}%'`, async (records) => {
          ids.push(...records.map(({ Id }) => Id));
        });
      } catch {
        // The custom objects of the complex fixture are not in every org
        break;
      }
      if (!ids.length) {
        break;
      }
      let deleted = 0;
      if (ids.length > 2000) {
        let jobId: string | undefined;
        for (let i = 0; i < ids.length; i += 10000) {
          const batch = await client.bulkSubmit(
            'delete',
            sobject,
            toCsv(
              ['Id'],
              ids.slice(i, i + 10000).map((id) => [id]),
            ),
            { serial: false, jobId },
          );
          jobId = batch.jobId;
          for (;;) {
            const { state } = await client.bulkPoll(batch);
            if (state !== 'queued' && state !== 'inProgress') {
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 3000));
          }
          deleted += (await client.bulkResults(batch)).filter(({ success }) => success).length;
        }
        console.log(`  ${sobject}: deleted ${deleted} of ${ids.length}`);
        continue;
      }
      for (let i = 0; i < ids.length; i += 200) {
        const results = await client.collections(
          'delete',
          sobject,
          ids.slice(i, i + 200).map((Id) => ({ Id })),
        );
        deleted += results.filter(({ success }) => success).length;
      }
      console.log(`  ${sobject}: deleted ${deleted} of ${ids.length}`);
      if (!deleted) {
        break;
      }
    }
  }
}

async function seed(client: RestOrgClient, objects: SeedObject[], existingRefs = new Map<string, string>()) {
  const idsByRef = new Map(existingRefs);
  for (const { sobject, records } of objects) {
    const deferred: { ref: string; field: string; to: string }[] = [];
    const useBulk = records.length > 2000;
    const groupSize = useBulk ? 5000 : 200;
    let jobId: string | undefined;
    for (let i = 0; i < records.length; i += groupSize) {
      const group = records.slice(i, i + groupSize);
      const payloads = group.map(({ ref, fields, lookups = {} }) => {
        const payload: SfRecord = { ...fields };
        Object.entries(lookups).forEach(([field, to]) => {
          if (to.includes(':') && !idsByRef.has(to)) {
            throw new Error(`${sobject} ${ref}: ${to} does not exist in this org. Deploy the metadata first (see the README).`);
          }
          if (idsByRef.has(to)) {
            payload[field] = idsByRef.get(to);
          } else {
            deferred.push({ ref, field, to });
          }
        });
        return payload;
      });
      let results;
      if (useBulk) {
        const header = Object.keys(payloads[0]);
        const batch = await client.bulkSubmit(
          'insert',
          sobject,
          toCsv(
            header,
            payloads.map((payload) => header.map((field) => payload[field])),
          ),
          { serial: false, jobId },
        );
        jobId = batch.jobId;
        for (;;) {
          const { state, message } = await client.bulkPoll(batch);
          if (state === 'completed') {
            break;
          }
          if (state === 'failed' || state === 'notProcessed') {
            throw new Error(`Bulk batch failed: ${message}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 3000));
        }
        results = await client.bulkResults(batch);
        console.log(`    ${sobject}: ${i + group.length}/${records.length}`);
      } else {
        results = await client.collections('insert', sobject, payloads);
      }
      results.forEach((result, index) => {
        if (!result.success || !result.id) {
          throw new Error(`${sobject} ${group[index].ref} was not created: ${JSON.stringify(result.errors)}`);
        }
        idsByRef.set(group[index].ref, result.id);
      });
    }
    // Lookups to records of the same object that were created later in the list
    for (let i = 0; i < deferred.length; i += 200) {
      const results = await client.collections(
        'update',
        sobject,
        deferred.slice(i, i + 200).map(({ ref, field, to }) => ({ Id: idsByRef.get(ref), [field]: idsByRef.get(to) })),
      );
      const failed = results.find(({ success }) => !success);
      if (failed) {
        throw new Error(`${sobject} lookup update failed: ${JSON.stringify(failed.errors)}`);
      }
    }
    console.log(`  ${sobject}: created ${records.length}`);
  }
}

const { flags, positional } = parseArgs();
const [fixture] = positional;
if (!fixture || !flags.org) {
  console.error('Usage: seed.mts <tree|volume|complex> --org <alias> [--wipe] [--role source|target] [--accounts n --contacts n]');
  process.exit(1);
}
const marker = `${MARKER} ${fixture}`;
const client = await getOrgClient(flags.org, { write: true });
console.log(`${flags.wipe ? 'Wiping' : 'Seeding'} "${marker}" in ${flags.org}`);
await wipe(client, marker);
if (!flags.wipe && fixture === 'complex') {
  const role: Role = flags.role === 'target' ? 'target' : 'source';
  const refs = await prepareOrg(client, role);
  await seed(client, role === 'target' ? complexTargetFixture(marker) : complexSourceFixture(marker), refs);
} else if (!flags.wipe) {
  await seed(
    client,
    fixture === 'volume' ? volumeFixture(marker, Number(flags.accounts ?? 1000), Number(flags.contacts ?? 2)) : treeFixture(marker),
  );
}
