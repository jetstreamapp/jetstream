import { Prisma } from '@jetstream/prisma';
import { SALESFORCE_CANVAS_ORG_LIMIT } from '@jetstream/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCanvasOrg,
  deleteCanvasOrg,
  isCanvasOrgEntitled,
  listCanvasOrgsForOwner,
  parseMyDomainBase,
  updateCanvasOrg,
} from '../canvas-entitlement.db';

const prismaMock = vi.hoisted(() => {
  const mock = {
    salesforceCanvasOrg: {
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
      findFirstOrThrow: vi.fn(),
    },
    teamEntitlement: {
      count: vi.fn(),
    },
    entitlement: {
      count: vi.fn(),
    },
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
  };
  return mock;
});

// createCanvasOrg must do its lock, count and create on the TRANSACTION client. A separate mock for it (rather than
// handing the root client back) means a statement issued on the root client - outside the lock - fails the tests.
const txMock = vi.hoisted(() => ({
  salesforceCanvasOrg: { count: vi.fn(), create: vi.fn() },
  $executeRaw: vi.fn(),
}));

vi.mock('@jetstream/api-config', () => ({
  prisma: prismaMock,
}));

const PROD_ORG_ID = '00D000000000001AAA';
const SANDBOX_ORG_ID = '00D000000000999AAA';

describe('parseMyDomainBase', () => {
  it('returns the base for a production My Domain URL', () => {
    expect(parseMyDomainBase('https://acme.my.salesforce.com')).toBe('acme');
  });

  it('strips the sandbox suffix to share the production base', () => {
    expect(parseMyDomainBase('https://acme--uat.sandbox.my.salesforce.com')).toBe('acme');
  });

  it('returns null for an unparseable value', () => {
    expect(parseMyDomainBase('not-a-url')).toBeNull();
  });
});

describe('isCanvasOrgEntitled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.teamEntitlement.count.mockResolvedValue(0);
    prismaMock.entitlement.count.mockResolvedValue(0);
  });

  it('grants access when an ACTIVE authorization exists and the user owner holds salesforceCanvas', async () => {
    prismaMock.salesforceCanvasOrg.findMany.mockResolvedValue([{ jetstreamUserId: 'user-1', teamId: null }]);
    prismaMock.entitlement.count.mockResolvedValue(1);

    const result = await isCanvasOrgEntitled(PROD_ORG_ID, 'https://acme.my.salesforce.com');

    expect(result).toBe(true);
    // Only ACTIVE records, matched on the 15-char org id prefix (tolerates 15/18-char ids)
    expect(prismaMock.salesforceCanvasOrg.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'ACTIVE',
          OR: expect.arrayContaining([{ organizationId: { startsWith: PROD_ORG_ID.slice(0, 15) } }]),
        }),
      }),
    );
    expect(prismaMock.entitlement.count).toHaveBeenCalledWith({ where: { userId: 'user-1', salesforceCanvas: true } });
  });

  it('grants access for a team-owned authorization via an ACTIVE team entitlement', async () => {
    prismaMock.salesforceCanvasOrg.findMany.mockResolvedValue([{ jetstreamUserId: null, teamId: 'team-1' }]);
    prismaMock.teamEntitlement.count.mockResolvedValue(1);

    expect(await isCanvasOrgEntitled(PROD_ORG_ID, 'https://acme.my.salesforce.com')).toBe(true);
    expect(prismaMock.teamEntitlement.count).toHaveBeenCalledWith({
      where: { teamId: 'team-1', salesforceCanvas: true, team: { status: 'ACTIVE' } },
    });
    // Team-owned record (DB enforces user XOR team) — only the team entitlement is consulted
    expect(prismaMock.entitlement.count).not.toHaveBeenCalled();
  });

  it('denies access for a team-owned authorization when the team is not ACTIVE', async () => {
    prismaMock.salesforceCanvasOrg.findMany.mockResolvedValue([{ jetstreamUserId: null, teamId: 'inactive-team' }]);
    prismaMock.teamEntitlement.count.mockResolvedValue(0);

    expect(await isCanvasOrgEntitled(PROD_ORG_ID, 'https://acme.my.salesforce.com')).toBe(false);
    expect(prismaMock.teamEntitlement.count).toHaveBeenCalledWith({
      where: { teamId: 'inactive-team', salesforceCanvas: true, team: { status: 'ACTIVE' } },
    });
  });

  it('grants a sandbox access by matching the My Domain base of an entitled production authorization', async () => {
    prismaMock.salesforceCanvasOrg.findMany.mockResolvedValue([{ jetstreamUserId: 'user-1', teamId: null }]);
    prismaMock.entitlement.count.mockResolvedValue(1);

    const result = await isCanvasOrgEntitled(SANDBOX_ORG_ID, 'https://acme--uat.sandbox.my.salesforce.com');

    expect(result).toBe(true);
    expect(prismaMock.salesforceCanvasOrg.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ OR: expect.arrayContaining([{ myDomainBase: 'acme' }]) }) }),
    );
  });

  it('denies access when the authorization exists but the owner is not entitled', async () => {
    prismaMock.salesforceCanvasOrg.findMany.mockResolvedValue([{ jetstreamUserId: 'user-1', teamId: null }]);

    expect(await isCanvasOrgEntitled(PROD_ORG_ID, 'https://acme.my.salesforce.com')).toBe(false);
  });

  it('denies access when no authorization record matches', async () => {
    prismaMock.salesforceCanvasOrg.findMany.mockResolvedValue([]);

    expect(await isCanvasOrgEntitled(PROD_ORG_ID, 'https://acme.my.salesforce.com')).toBe(false);
    expect(prismaMock.entitlement.count).not.toHaveBeenCalled();
  });
});

describe('createCanvasOrg', () => {
  const USER_ID = '5b8e0a52-7c1d-4f3a-9e6b-2d4c6f8a0b1c';
  const TEAM_ID = '9f1c3e5a-2b4d-4c6e-8a0f-1b3d5f7a9c2e';

  function mockCreatedRow() {
    txMock.salesforceCanvasOrg.create.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      Promise.resolve({
        id: 'row-1',
        organizationId: data.organizationId,
        instanceUrl: data.instanceUrl,
        myDomainBase: data.myDomainBase,
        orgName: data.orgName ?? null,
        isSandbox: data.isSandbox,
        status: data.status,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      }),
    );
  }

  /** The tagged-template advisory lock call: its SQL text (parameters as `?`) and bound values */
  function getLockStatement() {
    expect(txMock.$executeRaw).toHaveBeenCalledTimes(1);
    const [sqlStrings, ...boundValues] = txMock.$executeRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    return { sql: sqlStrings.join('?'), boundValues };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation((callback: (tx: typeof txMock) => unknown) => callback(txMock));
    txMock.salesforceCanvasOrg.count.mockResolvedValue(0);
    mockCreatedRow();
  });

  it('normalizes the org id to 15 chars, derives instanceUrl, and scopes to the user owner', async () => {
    const result = await createCanvasOrg({
      owner: { type: 'user', userId: USER_ID },
      authorizedByUserId: USER_ID,
      organizationId: PROD_ORG_ID, // 18 chars
      myDomainBase: 'Acme',
    });

    expect(result.organizationId).toBe(PROD_ORG_ID.slice(0, 15));
    expect(result.instanceUrl).toBe('https://acme.my.salesforce.com');
    const createArg = txMock.salesforceCanvasOrg.create.mock.calls[0][0];
    expect(createArg.data).toMatchObject({
      organizationId: PROD_ORG_ID.slice(0, 15),
      myDomainBase: 'acme',
      instanceUrl: 'https://acme.my.salesforce.com',
      isSandbox: false,
      status: 'ACTIVE',
      authorizedByUserId: USER_ID,
      jetstreamUserId: USER_ID,
    });
    expect(createArg.data.teamId).toBeUndefined();
  });

  it('takes the per-owner advisory lock, then counts, then creates - all on the transaction client', async () => {
    await createCanvasOrg({
      owner: { type: 'team', teamId: TEAM_ID },
      authorizedByUserId: USER_ID,
      organizationId: PROD_ORG_ID,
      myDomainBase: 'acme',
    });

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    const lockOrder = txMock.$executeRaw.mock.invocationCallOrder[0];
    const countOrder = txMock.salesforceCanvasOrg.count.mock.invocationCallOrder[0];
    const createOrder = txMock.salesforceCanvasOrg.create.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(countOrder);
    expect(countOrder).toBeLessThan(createOrder);
    expect(txMock.salesforceCanvasOrg.count).toHaveBeenCalledWith({ where: { teamId: TEAM_ID } });
    // nothing may run on the root client, where the lock is not held
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
    expect(prismaMock.salesforceCanvasOrg.count).not.toHaveBeenCalled();
    expect(prismaMock.salesforceCanvasOrg.create).not.toHaveBeenCalled();
  });

  it('keys the lock on the canonical uuid, so another spelling of the same team id takes the same lock', async () => {
    await createCanvasOrg({
      owner: { type: 'team', teamId: TEAM_ID.toUpperCase() },
      authorizedByUserId: USER_ID,
      organizationId: PROD_ORG_ID,
      myDomainBase: 'acme',
    });

    const { sql, boundValues } = getLockStatement();
    // Postgres casts the id to uuid and back to text, which yields one spelling for every accepted input form
    expect(sql).toBe('SELECT pg_advisory_xact_lock(hashtext(? || (?::uuid)::text))');
    expect(boundValues).toEqual(['canvas-org:team:', TEAM_ID.toUpperCase()]);
  });

  it('uses a different lock namespace for a user owner than for a team owner', async () => {
    await createCanvasOrg({
      owner: { type: 'user', userId: USER_ID },
      authorizedByUserId: USER_ID,
      organizationId: PROD_ORG_ID,
      myDomainBase: 'acme',
    });

    expect(getLockStatement().boundValues).toEqual(['canvas-org:user:', USER_ID]);
  });

  it('enforces the org limit and does not create beyond it', async () => {
    txMock.salesforceCanvasOrg.count.mockResolvedValue(SALESFORCE_CANVAS_ORG_LIMIT);

    await expect(
      createCanvasOrg({
        owner: { type: 'team', teamId: TEAM_ID },
        authorizedByUserId: USER_ID,
        organizationId: PROD_ORG_ID,
        myDomainBase: 'acme',
      }),
    ).rejects.toThrow(/limit/i);
    expect(txMock.salesforceCanvasOrg.create).not.toHaveBeenCalled();
  });

  it('surfaces a friendly error when the org is already authorized (unique violation)', async () => {
    txMock.salesforceCanvasOrg.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }),
    );

    await expect(
      createCanvasOrg({
        owner: { type: 'user', userId: USER_ID },
        authorizedByUserId: USER_ID,
        organizationId: PROD_ORG_ID,
        myDomainBase: 'acme',
      }),
    ).rejects.toThrow(/already authorized/i);
  });
});

describe('deleteCanvasOrg', () => {
  beforeEach(() => vi.clearAllMocks());

  it('scopes the delete to the team owner', async () => {
    prismaMock.salesforceCanvasOrg.deleteMany.mockResolvedValue({ count: 1 });

    await deleteCanvasOrg({ owner: { type: 'team', teamId: 'team-1' }, id: 'row-1' });

    expect(prismaMock.salesforceCanvasOrg.deleteMany).toHaveBeenCalledWith({ where: { id: 'row-1', teamId: 'team-1' } });
  });

  it('throws when nothing matches the owner scope', async () => {
    prismaMock.salesforceCanvasOrg.deleteMany.mockResolvedValue({ count: 0 });

    await expect(deleteCanvasOrg({ owner: { type: 'user', userId: 'user-1' }, id: 'row-1' })).rejects.toThrow(/not found/i);
  });
});

const CANVAS_ORG_ROW = {
  id: 'row-1',
  organizationId: '00D000000000001',
  instanceUrl: 'https://acme.my.salesforce.com',
  myDomainBase: 'acme',
  orgName: 'Acme Production',
  isSandbox: false,
  status: 'ACTIVE',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

describe('listCanvasOrgsForOwner', () => {
  beforeEach(() => vi.clearAllMocks());

  it('scopes the query to the user owner and returns parsed rows', async () => {
    prismaMock.salesforceCanvasOrg.findMany.mockResolvedValue([CANVAS_ORG_ROW]);

    const result = await listCanvasOrgsForOwner({ type: 'user', userId: 'user-1' });

    expect(result).toHaveLength(1);
    expect(result[0].organizationId).toBe('00D000000000001');
    expect(prismaMock.salesforceCanvasOrg.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { jetstreamUserId: 'user-1' }, orderBy: { createdAt: 'asc' } }),
    );
  });

  it('scopes the query to the team owner', async () => {
    prismaMock.salesforceCanvasOrg.findMany.mockResolvedValue([]);

    await listCanvasOrgsForOwner({ type: 'team', teamId: 'team-1' });

    expect(prismaMock.salesforceCanvasOrg.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { teamId: 'team-1' } }));
  });
});

describe('updateCanvasOrg', () => {
  beforeEach(() => vi.clearAllMocks());

  it('scopes the update to the owner and returns the refreshed record', async () => {
    prismaMock.salesforceCanvasOrg.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.salesforceCanvasOrg.findFirstOrThrow.mockResolvedValue({ ...CANVAS_ORG_ROW, orgName: 'Renamed', status: 'REVOKED' });

    const result = await updateCanvasOrg({
      owner: { type: 'user', userId: 'user-1' },
      id: 'row-1',
      data: { orgName: 'Renamed', status: 'REVOKED' },
    });

    expect(result.orgName).toBe('Renamed');
    expect(result.status).toBe('REVOKED');
    expect(prismaMock.salesforceCanvasOrg.updateMany).toHaveBeenCalledWith({
      where: { id: 'row-1', jetstreamUserId: 'user-1' },
      data: { orgName: 'Renamed', status: 'REVOKED' },
    });
    // The refreshed read is scoped by the same owner filter for tenant isolation
    expect(prismaMock.salesforceCanvasOrg.findFirstOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'row-1', jetstreamUserId: 'user-1' } }),
    );
  });

  it('throws when nothing matches the owner scope and never reads the record back', async () => {
    prismaMock.salesforceCanvasOrg.updateMany.mockResolvedValue({ count: 0 });

    await expect(updateCanvasOrg({ owner: { type: 'team', teamId: 'team-1' }, id: 'row-1', data: { status: 'REVOKED' } })).rejects.toThrow(
      /not found/i,
    );
    expect(prismaMock.salesforceCanvasOrg.findFirstOrThrow).not.toHaveBeenCalled();
  });
});
