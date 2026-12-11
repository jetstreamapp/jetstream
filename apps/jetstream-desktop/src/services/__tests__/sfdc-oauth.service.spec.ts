import type { ApiConnection } from '@jetstream/salesforce-api';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NewOrgDpop, resetOrgDpopNonce } from '../dpop.service';
import {
  AccountScope,
  createOrUpdateSalesforceOrg,
  encryptTokenPortable,
  getOrgGroups,
  isAccountScopeCurrent,
} from '../persistence.service';
import { AccountChangedError, initConnectionFromOAuthResponse } from '../sfdc-oauth.service';

vi.mock('electron-log', () => ({ default: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock('../persistence.service', () => ({
  createOrUpdateSalesforceOrg: vi.fn((org) => org),
  encryptTokenPortable: vi.fn((value: string) => `encrypted:${value}`),
  getOrgGroups: vi.fn(),
  isAccountScopeCurrent: vi.fn(() => true),
  toRendererOrg: ({ accessToken: _accessToken, dpop, ...org }: Record<string, unknown>) => ({
    ...org,
    tokenBinding: dpop ? 'dpop' : 'bearer',
  }),
}));
vi.mock('../dpop.service', () => ({
  serializeNewOrgDpop: vi.fn(() => 'encrypted-dpop'),
  resetOrgDpopNonce: vi.fn(),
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
    await initConnectionFromOAuthResponse({ jetstreamConn, orgGroupId: ORG_GROUP_ID, accountScope });

    expect(createOrUpdateSalesforceOrg).toHaveBeenCalledWith(
      expect.objectContaining({ uniqueId: '00D000000000001AAA-005000000000001AAA', jetstreamOrganizationId: ORG_GROUP_ID }),
      { dpop: null },
    );
  });

  it('saves the DPoP key with the tokens it is bound to and keeps both from the renderer', async () => {
    const dpop = { signer: { getNonce: () => 'nonce' } } as unknown as NewOrgDpop;
    vi.mocked(createOrUpdateSalesforceOrg).mockImplementationOnce((org, options) => ({ ...org, ...options }) as never);

    const savedOrg = await initConnectionFromOAuthResponse({ jetstreamConn, accountScope, dpop });

    expect(createOrUpdateSalesforceOrg).toHaveBeenCalledWith(expect.anything(), { dpop: 'encrypted-dpop' });
    expect(resetOrgDpopNonce).toHaveBeenCalledWith('00D000000000001AAA-005000000000001AAA', dpop);
    expect(savedOrg).toMatchObject({ tokenBinding: 'dpop' });
    expect(savedOrg).not.toHaveProperty('accessToken');
    expect(savedOrg).not.toHaveProperty('dpop');
  });

  it('clears a stored DPoP key when the org is reconnected with bearer tokens', async () => {
    const savedOrg = await initConnectionFromOAuthResponse({ jetstreamConn, accountScope });

    expect(createOrUpdateSalesforceOrg).toHaveBeenCalledWith(expect.anything(), { dpop: null });
    expect(savedOrg).toMatchObject({ tokenBinding: 'bearer' });
  });

  it('ignores a group that no longer exists', async () => {
    await initConnectionFromOAuthResponse({ jetstreamConn, orgGroupId: 'f9f9f9f9-1111-4222-8333-444455556666', accountScope });

    expect(vi.mocked(createOrUpdateSalesforceOrg).mock.calls[0][0]).not.toHaveProperty('jetstreamOrganizationId');
  });

  it('leaves the group for the stored org to decide when none was asked for', async () => {
    await initConnectionFromOAuthResponse({ jetstreamConn, accountScope });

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

      await expect(initConnectionFromOAuthResponse({ jetstreamConn, accountScope })).rejects.toBeInstanceOf(AccountChangedError);

      expect(encryptTokenPortable).not.toHaveBeenCalled();
      expect(createOrUpdateSalesforceOrg).not.toHaveBeenCalled();
    });

    it('saves nothing when the account changes during the organization query', async () => {
      changeAccountDuring(vi.mocked(jetstreamConn.query.query) as never, { queryResults: { totalSize: 0, records: [] } });

      await expect(initConnectionFromOAuthResponse({ jetstreamConn, accountScope })).rejects.toThrow(
        'account changed while this org was being connected',
      );

      expect(createOrUpdateSalesforceOrg).not.toHaveBeenCalled();
    });

    it('checks the scope it was started with', async () => {
      await initConnectionFromOAuthResponse({ jetstreamConn, accountScope });

      expect(isAccountScopeCurrent).toHaveBeenCalledWith(accountScope);
      expect(createOrUpdateSalesforceOrg).toHaveBeenCalledTimes(1);
    });
  });
});
