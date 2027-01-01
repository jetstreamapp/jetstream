import { checkLineage } from '../lineage';
import type { OrgClient, SfRecord } from '../types';
import { FakeOrg, fakeDescribe, fakeOrgInfo } from './fake-org';

function createOrg(orgId: string, isSandbox: boolean | null, users: SfRecord[] = [], profiles: SfRecord[] = []) {
  const org = new FakeOrg({ ...fakeOrgInfo(orgId), isSandbox }, [
    fakeDescribe('User', '005', [{ name: 'Name', nameField: true }]),
    fakeDescribe('Profile', '00e', [{ name: 'Name', nameField: true }]),
  ]);
  org.seed('User', users);
  org.seed('Profile', profiles);
  return org;
}

const createRecords = (prefix: string, instance: string, count: number, year = 2015): SfRecord[] =>
  Array.from({ length: count }, (_, i) => ({
    Id: `${prefix}${instance}${String(i + 1).padStart(9, '0')}AAA`,
    Name: `${instance} ${i}`,
    CreatedDate: `${year}-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
  }));

const PRODUCTION = '00Dprd000000001';
const SANDBOX = '00Dsbx000000001';
const users = createRecords('005', 'prd', 10);
const profiles = createRecords('00e', 'prd', 5);
const refuse = async () => {
  throw new Error('No access');
};

describe('checkLineage', () => {
  it('recognizes a sandbox of the source, which has its users under the same Id', async () => {
    const production = createOrg(PRODUCTION, false, [...users, ...createRecords('005', 'new', 30, 2025)], profiles);
    const sandbox = createOrg(SANDBOX, true, [...users, ...createRecords('005', 'sbx', 4, 2025)], profiles);
    // Users added since the copy are not in the sandbox, but the oldest are
    expect(await checkLineage(production, sandbox)).toEqual({
      relation: 'sandboxOfSource',
      sourceIsSandbox: false,
      targetIsSandbox: true,
    });
  });

  it('does not take two unrelated orgs for related', async () => {
    const other = createOrg(SANDBOX, true, createRecords('005', 'oth', 10), createRecords('00e', 'oth', 5));
    expect((await checkLineage(createOrg(PRODUCTION, false, users, profiles), other)).relation).toBe('notProven');
  });

  it('only suggests it for two sandboxes of the same org, and for an org that does not say what it is', async () => {
    const target = createOrg(SANDBOX, true, users, profiles);
    expect((await checkLineage(createOrg('00Dsib000000001', true, users, profiles), target)).relation).toBe('sharedOrigin');
    expect((await checkLineage(createOrg(PRODUCTION, null, users, profiles), target)).relation).toBe('sharedOrigin');
    expect((await checkLineage(target, createOrg(PRODUCTION, false, users, profiles))).relation).toBe('sharedOrigin');
  });

  it('needs more than one record in common', async () => {
    const target = createOrg(SANDBOX, true, [users[0], ...createRecords('005', 'oth', 9)], [profiles[0]]);
    expect((await checkLineage(createOrg(PRODUCTION, false, users, profiles), target)).relation).toBe('notProven');
  });

  it('ignores records that have the same Id in every org', async () => {
    const universal = ['00e000000000000AAA', '00f000000000000AAA', '00g000000000000AAA'].map((Id) => ({ Id, Name: Id }));
    const relation = await checkLineage(createOrg(PRODUCTION, false, [], universal), createOrg(SANDBOX, true, [], universal));
    expect(relation.relation).toBe('notProven');
  });

  it('is not proven by the org itself', async () => {
    const org = createOrg(PRODUCTION, false, users, profiles);
    expect((await checkLineage(org, org)).relation).toBe('notProven');
  });

  it('goes by the other object when one cannot be read, and proves nothing without access', async () => {
    const production = createOrg(PRODUCTION, false, users, profiles);
    const sandbox = createOrg(SANDBOX, true, users, profiles);
    const readAll = sandbox.queryPages.bind(sandbox);
    sandbox.queryPages = async (soql, ...others) => (soql.includes('FROM User') ? refuse() : readAll(soql, ...others));
    expect((await checkLineage(production, sandbox)).relation).toBe('sandboxOfSource');
    sandbox.queryPages = refuse;
    expect((await checkLineage(production, sandbox)).relation).toBe('notProven');
    const offline = { info: refuse, queryPages: refuse } as unknown as OrgClient;
    expect(await checkLineage(offline, offline)).toEqual({ relation: 'notProven', sourceIsSandbox: null, targetIsSandbox: null });
  });
});
