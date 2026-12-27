/**
 * A refresh token only works with the Salesforce OAuth app that issued it. These tests lock in that both places a
 * stored org's tokens can be refreshed from (the connection itself and the lock-coordinated refresh closure) use the
 * app stored on the org, and that an org is never refreshed with the wrong app when its own is not configured.
 */
import type { UserProfileSession } from '@jetstream/auth/types';
import { ApiConnection, exchangeRefreshToken } from '@jetstream/salesforce-api';
import { HTTP } from '@jetstream/shared/constants';
import type { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as salesforceOrgsDb from '../../db/salesforce-org.db';
import { UserFacingError } from '../../utils/error-handler';
import { addOrgsToLocal, getOrgForRequest } from '../route.middleware';

const mocks = vi.hoisted(() => ({
  isEcaConfigured: true,
}));

vi.mock('@jetstream/api-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/api-config')>()),
  getSalesforceOauthClientConfig: (oauthClient: string | null | undefined) => {
    if (oauthClient !== 'ECA') {
      return { oauthClient: 'CONNECTED_APP', clientId: 'connected-app-key', clientSecret: 'connected-app-secret' };
    }
    if (!mocks.isEcaConfigured) {
      throw new Error('The Salesforce external client app is not configured');
    }
    return { oauthClient: 'ECA', clientId: 'eca-key', clientSecret: 'eca-secret' };
  },
}));

vi.mock('@jetstream/salesforce-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jetstream/salesforce-api')>()),
  ApiConnection: vi.fn(),
  exchangeRefreshToken: vi.fn(),
}));

vi.mock('../../db/user.db', () => ({
  checkUserEntitlement: vi.fn(),
  findActiveTeamAccessProfile: vi.fn(),
}));

vi.mock('../../db/salesforce-org.db', () => ({
  findByUniqueId_UNSAFE: vi.fn(),
  refreshTokensWithLock: vi.fn(),
  updateOrg_UNSAFE: vi.fn(),
}));

vi.mock('../../services/salesforce-org-encryption.service', () => ({
  DUMMY_INVALID_ENCRYPTED_TOKEN: 'invalid',
  decryptAccessToken: vi.fn(async () => ['access-token', 'refresh-token']),
}));

const mockFindOrg = vi.mocked(salesforceOrgsDb.findByUniqueId_UNSAFE);
const mockRefreshTokensWithLock = vi.mocked(salesforceOrgsDb.refreshTokensWithLock);
const mockApiConnection = vi.mocked(ApiConnection);
const mockExchangeRefreshToken = vi.mocked(exchangeRefreshToken);

const user = { id: 'user-1' } as UserProfileSession;

function mockOrg(oauthClient: string | null) {
  mockFindOrg.mockResolvedValue({
    id: 1,
    uniqueId: 'org-1',
    jetstreamUserId2: user.id,
    accessToken: 'encrypted-token',
    instanceUrl: 'https://acme.my.salesforce.com',
    userId: '005000000000001',
    organizationId: '00D000000000001',
    apiVersion: '60.0',
    lastActivityAt: new Date(),
    oauthClient,
  } as unknown as NonNullable<Awaited<ReturnType<typeof salesforceOrgsDb.findByUniqueId_UNSAFE>>>);
}

function getOrg() {
  return getOrgForRequest(user, 'org-1', undefined, false, 'request-1', { webAppAccessCheck: Promise.resolve() });
}

function getConnectionOptions() {
  return mockApiConnection.mock.calls[0][0];
}

/** Behaves like the real coordinator when this caller is the one that refreshes */
function mockRefreshOfStoredOrg(oauthClient: string | null) {
  mockRefreshTokensWithLock.mockImplementation(async ({ callSalesforce }) => {
    const { access_token } = await callSalesforce('stored-refresh-token', { id: 1, oauthClient });
    return { accessToken: access_token, refreshToken: 'stored-refresh-token', refreshed: true };
  });
}

describe('Salesforce OAuth app used for a stored org', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isEcaConfigured = true;
    mockExchangeRefreshToken.mockResolvedValue({ access_token: 'new-access-token' });
  });

  it.each([
    [null, 'connected-app-key', 'connected-app-secret'],
    ['ECA', 'eca-key', 'eca-secret'],
  ])('builds the connection for an org stored as %s with %s', async (oauthClient, clientId, clientSecret) => {
    mockOrg(oauthClient);

    await getOrg();

    expect(getConnectionOptions()).toMatchObject({ sfdcClientId: clientId, sfdcClientSecret: clientSecret });
  });

  it.each([
    [null, 'connected-app-key', 'connected-app-secret'],
    ['ECA', 'eca-key', 'eca-secret'],
  ])('refreshes an org stored as %s with %s', async (oauthClient, clientId, clientSecret) => {
    mockOrg(oauthClient);
    mockRefreshOfStoredOrg(oauthClient);
    await getOrg();

    await getConnectionOptions().refreshTokens?.('access-token');

    expect(mockExchangeRefreshToken).toHaveBeenCalledTimes(1);
    expect(mockExchangeRefreshToken.mock.calls[0][1]).toMatchObject({
      refreshToken: 'stored-refresh-token',
      sfdcClientId: clientId,
      sfdcClientSecret: clientSecret,
    });
  });

  it('refreshes with the app the org was switched to after the connection was built', async () => {
    mockOrg(null);
    mockRefreshOfStoredOrg('ECA');
    await getOrg();

    await getConnectionOptions().refreshTokens?.('access-token');

    expect(mockExchangeRefreshToken.mock.calls[0][1]).toMatchObject({ sfdcClientId: 'eca-key', sfdcClientSecret: 'eca-secret' });
  });

  describe('when the external client app is not configured', () => {
    beforeEach(() => {
      mocks.isEcaConfigured = false;
    });

    it('refuses an org connected with it instead of building a connection that would refresh with the wrong app', async () => {
      mockOrg('ECA');

      await expect(getOrg()).rejects.toBeInstanceOf(UserFacingError);

      expect(mockApiConnection).not.toHaveBeenCalled();
    });

    it('leaves the stored org untouched so it works again once the app is configured', async () => {
      mockOrg('ECA');

      await expect(getOrg()).rejects.toThrow('external client app');

      expect(salesforceOrgsDb.updateOrg_UNSAFE).not.toHaveBeenCalled();
    });

    it('tells an api caller why the org cannot be used instead of a generic connection error', async () => {
      mockOrg('ECA');
      const req = {
        get: (header: string) => (header === HTTP.HEADERS.X_SFDC_ID ? 'org-1' : undefined),
        query: {},
        session: { user },
      } as unknown as Request;
      const res = { locals: { requestId: 'request-1', webAppAccessCheck: Promise.resolve() }, set: vi.fn() } as unknown as Response;
      const next = vi.fn();

      await addOrgsToLocal(req, res, next as NextFunction);

      expect(next).toHaveBeenCalledTimes(1);
      const error: unknown = next.mock.calls[0][0];
      expect(error).toBeInstanceOf(UserFacingError);
      expect((error as Error).message).toContain('external client app, which is temporarily unavailable');
    });

    it('still serves orgs on the connected app', async () => {
      mockOrg(null);

      await getOrg();

      expect(getConnectionOptions()).toMatchObject({ sfdcClientId: 'connected-app-key' });
    });
  });
});
