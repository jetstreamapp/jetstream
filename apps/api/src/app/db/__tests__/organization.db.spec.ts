import { prisma } from '@jetstream/api-config';
import { createDbMock, type DbMock } from '@jetstream/prisma/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getFilters } from './recorded-filters';

/**
 * Deleting an org group with its orgs must be atomic, and only the requesting user's orgs in that group may be deleted.
 * The deleted orgs are returned so the controller can write an ORG_DELETED audit entry for each one.
 */

vi.mock('@jetstream/api-config', async () => {
  const { createDbMock } = await import('./recorded-filters');
  return { prisma: createDbMock() };
});

const prismaMock = prisma as unknown as DbMock;
// A separate client for the transaction, so a statement issued outside of it fails the tests
const txMock = createDbMock();
const orgMock = txMock.orm.public.SalesforceOrg;
const orgGroupMock = txMock.orm.public.JetstreamOrganization;

const { deleteOrgGroupAndAllOrgs } = await import('../organization.db');

const USER_ID = 'user-abc';
const GROUP_ID = 'group-123';

const ORGS_IN_GROUP = [
  {
    uniqueId: 'org-1-unique',
    username: 'admin@org1.com',
    label: 'Org 1',
    orgName: 'Org One',
    loginUrl: 'https://login.salesforce.com',
    instanceUrl: 'https://org1.my.salesforce.com',
    orgIsSandbox: false,
  },
  {
    uniqueId: 'org-2-unique',
    username: 'admin@org2.com',
    label: 'Org 2',
    orgName: 'Org Two',
    loginUrl: 'https://test.salesforce.com',
    instanceUrl: 'https://org2.sandbox.my.salesforce.com',
    orgIsSandbox: true,
  },
];

describe('deleteOrgGroupAndAllOrgs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.transaction.mockImplementation(async (callback: (tx: DbMock) => unknown) => callback(txMock));
    orgMock.all.mockResolvedValue(ORGS_IN_GROUP);
    orgMock.deleteAndCount.mockResolvedValue(ORGS_IN_GROUP.length);
    orgGroupMock.deleteFirst.mockResolvedValue({ id: GROUP_ID, name: 'Group', orgs: [] });
  });

  it('runs every read and delete inside a single transaction', async () => {
    await deleteOrgGroupAndAllOrgs(USER_ID, GROUP_ID);

    expect(prismaMock.transaction).toHaveBeenCalledTimes(1);
    expect(orgMock.all).toHaveBeenCalledTimes(1);
    expect(orgMock.deleteAndCount).toHaveBeenCalledTimes(1);
    expect(orgGroupMock.deleteFirst).toHaveBeenCalledTimes(1);
  });

  it('scopes the org read and delete to the group and the requesting user', async () => {
    await deleteOrgGroupAndAllOrgs(USER_ID, GROUP_ID);

    // The read and the delete share one filtered query
    expect(getFilters(orgMock)).toEqual([{ jetstreamOrganizationId: GROUP_ID, jetstreamUserId2: USER_ID }]);
    expect(getFilters(orgGroupMock)).toEqual([{ userId: USER_ID, id: GROUP_ID }]);
  });

  it('returns the deleted orgs for audit logging', async () => {
    const { deletedOrgs } = await deleteOrgGroupAndAllOrgs(USER_ID, GROUP_ID);

    expect(deletedOrgs).toEqual(ORGS_IN_GROUP);
  });

  it('propagates a failure deleting the group so the transaction rolls back the org deletes', async () => {
    orgGroupMock.deleteFirst.mockRejectedValue(new Error('Record to delete does not exist'));

    await expect(deleteOrgGroupAndAllOrgs(USER_ID, GROUP_ID)).rejects.toThrow('Record to delete does not exist');
  });
});
