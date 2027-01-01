import { AuditLogAction, AuditLogResource } from '@jetstream/audit-logs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { routeDefinition } from '../oauth.controller';

const auditLogMocks = vi.hoisted(() => ({
  createTeamAuditLog: vi.fn(),
}));

const oauthServiceMocks = vi.hoisted(() => ({
  salesforceOauthInit: vi.fn(),
  salesforceOauthCallback: vi.fn(),
}));

const salesforceOrgsDbMocks = vi.hoisted(() => ({
  findByUserId: vi.fn(),
  createOrUpdateSalesforceOrg: vi.fn(),
  findByUniqueId_UNSAFE: vi.fn(),
  updateOrg_UNSAFE: vi.fn(),
}));

const userDbMocks = vi.hoisted(() => ({
  findActiveTeamIdForUser: vi.fn(),
}));

const sfdcEncMocks = vi.hoisted(() => ({
  encryptAccessToken: vi.fn(async () => 'encrypted-token'),
}));

const accessProfileMocks = vi.hoisted(() => ({
  assertOrgConnectAllowed: vi.fn(),
}));

vi.mock('@jetstream/api-config', () => ({
  ENV: {
    JETSTREAM_CLIENT_URL: 'https://client.test',
    SFDC_CONSUMER_KEY: 'key',
    SFDC_CONSUMER_SECRET: 'secret',
    SFDC_CALLBACK_URL: 'https://server.test/oauth/sfdc/callback',
    SFDC_API_VERSION: '60.0',
    LOG_LEVEL: 'info',
  },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  getLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  isSalesforceEcaEnabled: () => false,
  getSalesforceOauthClientConfig: () => ({
    oauthClient: 'CONNECTED_APP',
    clientId: 'key',
    clientSecret: 'secret',
    callbackUrl: 'https://server.test/oauth/sfdc/callback',
  }),
  prisma: {},
  errorTracker: { error: vi.fn(), warn: vi.fn(), critical: vi.fn(), info: vi.fn() },
}));

vi.mock('@jetstream/audit-logs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/audit-logs')>()),
  createTeamAuditLog: auditLogMocks.createTeamAuditLog,
}));

vi.mock('@jetstream/auth/server', () => ({
  getApiAddressFromReq: vi.fn(() => '127.0.0.1'),
}));

vi.mock('@jetstream/salesforce-oauth', () => oauthServiceMocks);

vi.mock('@jetstream/salesforce-api', () => ({
  ApiRequestError: class extends Error {},
  getApiRequestFactoryFn: vi.fn(() => vi.fn()),
  ApiConnection: class {
    sessionInfo: { accessToken: string; refreshToken?: string; instanceUrl: string; organizationId: string; userId: string };
    org = {
      identity: vi.fn(async () => ({
        user_id: '005000000000001',
        email: 'user@example.com',
        organization_id: '00D000000000001',
        username: 'user@sf.example.com',
        display_name: 'SF User',
        photos: { thumbnail: null },
      })),
    };
    query = {
      query: vi.fn(async () => ({
        queryResults: { totalSize: 1, records: [{ Name: 'Acme Org', IsSandbox: false }] },
      })),
    };
    constructor(opts: { accessToken: string; refreshToken?: string; instanceUrl: string; organizationId: string; userId: string }) {
      this.sessionInfo = opts;
    }
  },
}));

vi.mock('@jetstream/prisma', () => ({
  isPrismaError: () => false,
  Prisma: {
    PrismaClientKnownRequestError: class extends Error {},
    PrismaClientUnknownRequestError: class extends Error {},
    PrismaClientValidationError: class extends Error {},
  },
  toTypedPrismaError: () => ({ code: undefined }),
}));

vi.mock('../../db/feature-flags.db', () => ({ checkFeatureFlag: vi.fn() }));
vi.mock('../../db/organization.db', () => ({ findById: vi.fn() }));
vi.mock('../../db/salesforce-org.db', () => salesforceOrgsDbMocks);
vi.mock('../../db/user.db', () => userDbMocks);
vi.mock('../../services/salesforce-org-encryption.service', () => sfdcEncMocks);
vi.mock('../../utils/access-profile.utils', () => accessProfileMocks);

function makeReq(teamMembership: unknown = null) {
  return {
    method: 'GET',
    headers: { cookie: '' },
    params: {},
    query: { code: 'auth-code', state: 'state-1' },
    body: {},
    session: {
      id: 'session-1',
      user: { id: 'user-1', email: 'user@example.com', teamMembership },
      orgAuth: {
        code_verifier: 'verifier',
        nonce: 'nonce',
        state: 'state-1',
        loginUrl: 'https://login.salesforce.com',
        clientUrl: 'https://client.test',
      },
    },
    get: vi.fn(() => 'test-agent'),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ip: '127.0.0.1',
  };
}

function makeRes() {
  return {
    locals: { cookies: {}, requestId: 'req-1', ipAddress: '127.0.0.1' },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    redirect: vi.fn(),
  };
}

describe('oauth.controller - salesforceOauthCallback team audit log resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    oauthServiceMocks.salesforceOauthCallback.mockResolvedValue({
      access_token: 'access-tok',
      refresh_token: 'refresh-tok',
      userInfo: {
        user_id: '005000000000001',
        organization_id: '00D000000000001',
        urls: { custom_domain: 'https://acme.my.salesforce.com' },
      },
    });
    salesforceOrgsDbMocks.findByUserId.mockResolvedValue([]);
    salesforceOrgsDbMocks.createOrUpdateSalesforceOrg.mockResolvedValue({
      created: true,
      org: {
        uniqueId: '00D000000000001-005000000000001',
        username: 'user@sf.example.com',
        orgName: 'Acme Org',
        loginUrl: 'https://acme.my.salesforce.com',
        instanceUrl: 'https://acme.my.salesforce.com',
        orgIsSandbox: false,
      },
    });
    accessProfileMocks.assertOrgConnectAllowed.mockResolvedValue(undefined);
  });

  it('logs the team audit event using active team membership from Postgres even when session teamMembership is stale null', async () => {
    userDbMocks.findActiveTeamIdForUser.mockResolvedValue('team-db-1');
    const req = makeReq(null);
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.salesforceOauthCallback.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(userDbMocks.findActiveTeamIdForUser).toHaveBeenCalledWith('user-1');
    expect(auditLogMocks.createTeamAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        teamId: 'team-db-1',
        action: AuditLogAction.ORG_ADDED,
        resource: AuditLogResource.SALESFORCE_ORG,
      }),
    );
  });

  it('does not log a team audit event when Postgres shows no active team even if session teamMembership is stale non-null', async () => {
    userDbMocks.findActiveTeamIdForUser.mockResolvedValue(null);
    const req = makeReq({ teamId: 'stale-team', role: 'MEMBER', status: 'ACTIVE' });
    const res = makeRes();
    const next = vi.fn();

    await routeDefinition.salesforceOauthCallback.controllerFn()(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(auditLogMocks.createTeamAuditLog).not.toHaveBeenCalled();
  });
});
