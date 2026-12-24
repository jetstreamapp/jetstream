import type { ApiConnection } from '@jetstream/salesforce-api';
import { salesforceOauthRevoke } from '@jetstream/salesforce-oauth';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AccountScope,
  createOrUpdateSalesforceOrg,
  decryptTokenPortable,
  encryptTokenPortable,
  getOrgGroups,
  getSalesforceOrgById,
  isAccountScopeCurrent,
} from '../persistence.service';
import { AccountChangedError, initConnectionFromOAuthResponse, revokeReplacedOrgTokens } from '../sfdc-oauth.service';

vi.mock('electron-log', () => ({ default: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock('../../config/environment', () => ({ ENV: { DESKTOP_SFDC_CLIENT_ID: 'connected-app-id', DESKTOP_SFDC_ECA_CLIENT_ID: 'eca-id' } }));
vi.mock('@jetstream/salesforce-oauth', () => ({ salesforceOauthRevoke: vi.fn() }));
vi.mock('../persistence.service', () => ({
  createOrUpdateSalesforceOrg: vi.fn((org) => org),
  decryptTokenPortable: vi.fn(() => 'old-access old-refresh'),
  encryptTokenPortable: vi.fn((value: string) => `encrypted:${value}`),
  getOrgGroups: vi.fn(),
  getSalesforceOrgById: vi.fn(),
  isAccountScopeCurrent: vi.fn(() => true),
}));

const accountScope: AccountScope = { sessionId: 'session-a', jetstreamUserId: 'user-a' };

const ORG_GROUP_ID = '0a0f0e0d-1111-4222-8333-444455556666';

const jetstreamConn = {
  sessionInfo: {
    organizationId: '00D000000000001AAA',
    userId: '005000000000001AAA',
    accessToken: 'access',
    refreshToken: 'refresh',
    instanceUrl: 'https://acme.scratch.my.salesforce.com',
  },
  org: {
    identity: vi.fn().mockResolvedValue({
      user_id: '005000000000001AAA',
      organization_id: '00D000000000001AAA',
      username: 'test-abc@example.com',
    }),
  },
  query: { query: vi.fn().mockResolvedValue({ queryResults: { totalSize: 1, records: [{ Name: 'Acme' }] } }) },
} as unknown as ApiConnection;

describe('initConnectionFromOAuthResponse', () => {
  beforeEach(() => {
    vi.mocked(createOrUpdateSalesforceOrg).mockClear();
    vi.mocked(getOrgGroups).mockReturnValue([{ id: ORG_GROUP_ID }] as ReturnType<typeof getOrgGroups>);
  });

  it('places the org in the group it was connected from', async () => {
    await initConnectionFromOAuthResponse({ jetstreamConn, orgGroupId: ORG_GROUP_ID, accountScope, oauthClient: 'CONNECTED_APP' });

    expect(createOrUpdateSalesforceOrg).toHaveBeenCalledWith(
      expect.objectContaining({ uniqueId: '00D000000000001AAA-005000000000001AAA', jetstreamOrganizationId: ORG_GROUP_ID }),
    );
  });

  it('ignores a group that no longer exists', async () => {
    await initConnectionFromOAuthResponse({
      jetstreamConn,
      orgGroupId: 'f9f9f9f9-1111-4222-8333-444455556666',
      accountScope,
      oauthClient: 'CONNECTED_APP',
    });

    expect(vi.mocked(createOrUpdateSalesforceOrg).mock.calls[0][0]).not.toHaveProperty('jetstreamOrganizationId');
  });

  it('leaves the group for the stored org to decide when none was asked for', async () => {
    await initConnectionFromOAuthResponse({ jetstreamConn, accountScope, oauthClient: 'CONNECTED_APP' });

    expect(vi.mocked(createOrUpdateSalesforceOrg).mock.calls[0][0]).not.toHaveProperty('jetstreamOrganizationId');
  });

  describe('when the Jetstream account changes while the org is being connected', () => {
    function changeAccountDuring(call: { mockImplementationOnce: (fn: () => Promise<unknown>) => unknown }, result: unknown) {
      call.mockImplementationOnce(async () => {
        vi.mocked(isAccountScopeCurrent).mockReturnValue(false);
        return result;
      });
    }

    beforeEach(() => {
      vi.mocked(isAccountScopeCurrent).mockReset().mockReturnValue(true);
      vi.mocked(encryptTokenPortable).mockClear();
    });

    it('saves nothing when the account changes during the identity lookup', async () => {
      changeAccountDuring(vi.mocked(jetstreamConn.org.identity) as never, {
        user_id: '005000000000001AAA',
        organization_id: '00D000000000001AAA',
      });

      await expect(initConnectionFromOAuthResponse({ jetstreamConn, accountScope, oauthClient: 'CONNECTED_APP' })).rejects.toBeInstanceOf(
        AccountChangedError,
      );

      expect(encryptTokenPortable).not.toHaveBeenCalled();
      expect(createOrUpdateSalesforceOrg).not.toHaveBeenCalled();
    });

    it('saves nothing when the account changes during the organization query', async () => {
      changeAccountDuring(vi.mocked(jetstreamConn.query.query) as never, { queryResults: { totalSize: 0, records: [] } });

      await expect(initConnectionFromOAuthResponse({ jetstreamConn, accountScope, oauthClient: 'CONNECTED_APP' })).rejects.toThrow(
        'account changed while this org was being connected',
      );

      expect(createOrUpdateSalesforceOrg).not.toHaveBeenCalled();
    });

    it('checks the scope it was started with', async () => {
      await initConnectionFromOAuthResponse({ jetstreamConn, accountScope, oauthClient: 'CONNECTED_APP' });

      expect(isAccountScopeCurrent).toHaveBeenCalledWith(accountScope);
      expect(createOrUpdateSalesforceOrg).toHaveBeenCalledTimes(1);
    });
  });
});

describe('initConnectionFromOAuthResponse oauth client', () => {
  it('saves the app that issued the tokens with the org', async () => {
    vi.mocked(getOrgGroups).mockReturnValue([]);
    await initConnectionFromOAuthResponse({ jetstreamConn, accountScope, oauthClient: 'ECA' });
    expect(createOrUpdateSalesforceOrg).toHaveBeenLastCalledWith(expect.objectContaining({ oauthClient: 'ECA' }));
  });

  it('revokes the tokens of the app an existing org was connected with before it moved to the other app', async () => {
    vi.mocked(getOrgGroups).mockReturnValue([]);
    vi.mocked(salesforceOauthRevoke).mockReset();
    vi.mocked(getSalesforceOrgById).mockReturnValueOnce({
      uniqueId: '00D000000000001AAA-005000000000001AAA',
      accessToken: 'encrypted',
      instanceUrl: 'https://acme.my.salesforce.com',
      oauthClient: null,
    } as ReturnType<typeof getSalesforceOrgById>);

    await initConnectionFromOAuthResponse({ jetstreamConn, accountScope, oauthClient: 'ECA' });

    expect(getSalesforceOrgById).toHaveBeenLastCalledWith('00D000000000001AAA-005000000000001AAA');
    await vi.waitFor(() =>
      expect(salesforceOauthRevoke).toHaveBeenCalledWith(
        { clientId: 'connected-app-id', loginUrl: 'https://acme.my.salesforce.com' },
        'old-refresh',
      ),
    );
  });
});

describe('revokeReplacedOrgTokens', () => {
  const previousOrg = { uniqueId: 'org', accessToken: 'encrypted', instanceUrl: 'https://acme.my.salesforce.com' };

  beforeEach(() => {
    vi.mocked(salesforceOauthRevoke).mockReset();
  });

  it('revokes the old refresh token as the app that issued it when the org moved apps', async () => {
    await revokeReplacedOrgTokens({ ...previousOrg, oauthClient: null } as never, 'ECA');
    expect(decryptTokenPortable).toHaveBeenCalledWith('encrypted');
    expect(salesforceOauthRevoke).toHaveBeenCalledWith(
      { clientId: 'connected-app-id', loginUrl: 'https://acme.my.salesforce.com' },
      'old-refresh',
    );

    await revokeReplacedOrgTokens({ ...previousOrg, oauthClient: 'ECA' } as never, 'CONNECTED_APP');
    expect(salesforceOauthRevoke).toHaveBeenLastCalledWith(
      { clientId: 'eca-id', loginUrl: 'https://acme.my.salesforce.com' },
      'old-refresh',
    );
  });

  it('leaves the tokens alone when the org stayed on the same app', async () => {
    await revokeReplacedOrgTokens({ ...previousOrg, oauthClient: undefined } as never, 'CONNECTED_APP');
    expect(salesforceOauthRevoke).not.toHaveBeenCalled();
  });

  it('only logs a failed revoke', async () => {
    vi.mocked(salesforceOauthRevoke).mockRejectedValue(new Error('unreachable'));
    await expect(revokeReplacedOrgTokens({ ...previousOrg, oauthClient: 'ECA' } as never, 'CONNECTED_APP')).resolves.toBeUndefined();
  });
});
