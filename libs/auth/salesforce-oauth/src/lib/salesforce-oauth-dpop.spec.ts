import { createDpopSigner, generateDpopKey, getDpopKeyThumbprint, importDpopKeyPair } from '@jetstream/salesforce-api';
import { salesforceOauthCallback, salesforceOauthExchangeScratchOrgAuthCode, salesforceOauthInit } from './salesforce-oauth';

const PARAMS = {
  clientId: 'test-client-id',
  redirectUri: 'jetstream://addOrg/oauth/sfdc/callback',
  loginUrl: 'https://login.salesforce.com',
};

const IDENTITY_URL = 'https://login.salesforce.com/id/00D6g000008KX1jEAG/0056g000001yApbAAE';

function jsonResponse(body: unknown, { status = 200, nonce }: { status?: number; nonce?: string } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(nonce ? { 'DPoP-Nonce': nonce } : {}) },
  });
}

function getProofClaims(init: RequestInit | undefined) {
  const proof = new Headers(init?.headers).get('dpop');
  return proof ? JSON.parse(Buffer.from(proof.split('.')[1], 'base64url').toString()) : null;
}

const TOKEN_RESPONSE = {
  access_token: 'bound-access-token',
  refresh_token: 'bound-refresh-token',
  token_type: 'DPoP',
  id: IDENTITY_URL,
  instance_url: 'https://acme.my.salesforce.com',
};

describe('Salesforce OAuth with DPoP', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('binds the authorization code to the key with dpop_jkt', async () => {
    const dpopKeyThumbprint = await getDpopKeyThumbprint(await generateDpopKey());

    const { authorizationUrl } = await salesforceOauthInit({ ...PARAMS, dpopKeyThumbprint });

    expect(authorizationUrl.searchParams.get('dpop_jkt')).toBe(dpopKeyThumbprint);
    expect((await salesforceOauthInit(PARAMS)).authorizationUrl.searchParams.has('dpop_jkt')).toBe(false);
  });

  it('redeems the code with a proof, retries with the nonce Salesforce asks for, and reports the bound tokens', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'use_dpop_nonce' }, { status: 400, nonce: 'server-nonce' }))
      .mockResolvedValueOnce(jsonResponse(TOKEN_RESPONSE, { nonce: 'server-nonce' }))
      .mockResolvedValueOnce(jsonResponse({ sub: IDENTITY_URL, user_id: '0056g000001yApbAAE' }));
    vi.stubGlobal('fetch', fetchMock);
    const { code_verifier, nonce, state } = await salesforceOauthInit(PARAMS);

    const result = await salesforceOauthCallback(
      PARAMS,
      new URLSearchParams({ code: 'test-code', state }),
      { code_verifier, nonce, state },
      { dpopKeyPair: await importDpopKeyPair(await generateDpopKey()) },
    );

    expect(result).toMatchObject({ access_token: 'bound-access-token', isDpopBound: true, dpopNonce: 'server-nonce' });
    const [[, firstTokenRequest], [, secondTokenRequest], [, userInfoRequest]] = fetchMock.mock.calls;
    expect(getProofClaims(firstTokenRequest)).toMatchObject({ htm: 'POST', htu: 'https://login.salesforce.com/services/oauth2/token' });
    expect(getProofClaims(firstTokenRequest)).not.toHaveProperty('nonce');
    expect(getProofClaims(secondTokenRequest)).toMatchObject({ nonce: 'server-nonce' });
    expect(new Headers(userInfoRequest?.headers).get('authorization')).toBe('DPoP bound-access-token');
    expect(getProofClaims(userInfoRequest)).toHaveProperty('ath');
  });

  it('reports bearer tokens as unbound even though a key was offered', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ ...TOKEN_RESPONSE, token_type: 'Bearer' }))
      .mockResolvedValueOnce(jsonResponse({ sub: IDENTITY_URL }));
    vi.stubGlobal('fetch', fetchMock);
    const { code_verifier, nonce, state } = await salesforceOauthInit(PARAMS);

    const result = await salesforceOauthCallback(
      PARAMS,
      new URLSearchParams({ code: 'test-code', state }),
      { code_verifier, nonce, state },
      { dpopKeyPair: await importDpopKeyPair(await generateDpopKey()) },
    );

    expect(result.isDpopBound).toBe(false);
    const userInfoHeaders = new Headers(fetchMock.mock.calls[1][1]?.headers);
    expect(userInfoHeaders.get('authorization')).toBe('Bearer bound-access-token');
    expect(userInfoHeaders.has('dpop')).toBe(false);
  });

  it('redeems a scratch org auth code with a proof and keeps the nonce for the requests that follow', async () => {
    const dpop = createDpopSigner(await generateDpopKey());
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'use_dpop_nonce' }, { status: 400, nonce: 'scratch-nonce' }))
      .mockResolvedValueOnce(jsonResponse(TOKEN_RESPONSE, { nonce: 'scratch-nonce' }));

    const result = await salesforceOauthExchangeScratchOrgAuthCode({
      ...PARAMS,
      loginUrl: 'https://scratch-1234.scratch.my.salesforce.com',
      authCode: 'scratch-auth-code',
      fetchFn,
      dpop,
    });

    expect(result).toMatchObject({ access_token: 'bound-access-token', isDpopBound: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(getProofClaims(fetchFn.mock.calls[1][1])).toMatchObject({
      htu: 'https://scratch-1234.scratch.my.salesforce.com/services/oauth2/token',
      nonce: 'scratch-nonce',
    });
    expect(dpop.getNonce()).toBe('scratch-nonce');
  });

  it('does not retry a scratch org exchange that was refused for any other reason', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ error: 'invalid_grant' }, { status: 400, nonce: 'scratch-nonce' }));

    await expect(
      salesforceOauthExchangeScratchOrgAuthCode({
        ...PARAMS,
        loginUrl: 'https://scratch-1234.scratch.my.salesforce.com',
        authCode: 'scratch-auth-code',
        fetchFn,
        dpop: createDpopSigner(await generateDpopKey()),
      }),
    ).rejects.toThrow('invalid_grant');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
