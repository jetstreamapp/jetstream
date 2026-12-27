import { HTTP } from '@jetstream/shared/constants';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exchangeRefreshToken, getApiRequestFactoryFn, RefreshTokenExchangeError } from '../callout-adapter';
import { DpopSigner, resetBulkProofScheme } from '../dpop';
import type { FetchFn } from '../types';

const instanceUrl = 'https://acme.my.salesforce.com';

const sessionInfo = () => ({
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  sfdcClientId: 'client-id',
  instanceUrl,
  apiVersion: '66.0',
  userId: 'user-id',
  organizationId: 'org-id',
});

/** A signer whose proofs spell out what they were signed for, so assertions can read them */
function createFakeSigner() {
  let nonce: string | undefined;
  const dpop: DpopSigner = {
    createProof: vi.fn(
      async ({ method, url, accessToken }) => `proof|${method}|${url}|${accessToken ?? 'no-token'}|${nonce ?? 'no-nonce'}`,
    ),
    getNonce: () => nonce,
    setNonce: (nextNonce) => {
      nonce = nextNonce;
    },
  };
  return dpop;
}

const respond = (status: number, body: string, headers: Record<string, string> = {}) => new Response(body, { status, headers });

const BULK_AUTH_ERROR = `<?xml version="1.0" encoding="UTF-8"?><error xmlns="http://www.force.com/2009/06/asyncapi/dataload"><exceptionCode>InvalidSessionId</exceptionCode><exceptionMessage>Auth token invalid</exceptionMessage></error>`;
const BULK_JOB = `<?xml version="1.0" encoding="UTF-8"?><jobInfo xmlns="http://www.force.com/2009/06/asyncapi/dataload"><id>750</id></jobInfo>`;
const SOAP_DPOP_FAULT = `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><soapenv:Fault><faultcode>sf:INVALID_AUTH_HEADER</faultcode><faultstring>INVALID_AUTH_HEADER</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>`;
const SOAP_ENVELOPE = `<soapenv:Envelope><soapenv:Header><SessionHeader><sessionId>access-token</sessionId></SessionHeader></soapenv:Header><soapenv:Body/></soapenv:Envelope>`;

const getHeaders = (fetchMock: ReturnType<typeof vi.fn>, call: number) => fetchMock.mock.calls[call][1].headers as Record<string, string>;

describe('api requests for DPoP-bound tokens', () => {
  afterEach(() => {
    resetBulkProofScheme();
  });

  it('sends the token with the DPoP scheme and a proof instead of the bearer and session headers', async () => {
    const fetchMock = vi.fn(async () => respond(200, '{"ok":true}'));
    const apiRequest = getApiRequestFactoryFn(fetchMock as unknown as FetchFn)({ dpop: createFakeSigner() });

    await apiRequest({
      sessionInfo: sessionInfo(),
      url: '/services/data/v66.0/limits',
      headers: { DPoP: 'caller-proof', Authorization: 'x' },
    });

    expect(getHeaders(fetchMock, 0)).toMatchObject({
      Authorization: 'DPoP access-token',
      DPoP: `proof|GET|${instanceUrl}/services/data/v66.0/limits|access-token|no-nonce`,
    });
    expect(getHeaders(fetchMock, 0)).not.toHaveProperty(HTTP.HEADERS.X_SFDC_Session);
  });

  it('still sends bearer and session headers when the tokens are not bound', async () => {
    const fetchMock = vi.fn(async () => respond(200, '{"ok":true}'));
    const apiRequest = getApiRequestFactoryFn(fetchMock as unknown as FetchFn)();

    await apiRequest({ sessionInfo: sessionInfo(), url: '/services/data/v66.0/limits', headers: { DPoP: 'caller-proof' } });

    expect(getHeaders(fetchMock, 0)).toMatchObject({ Authorization: 'Bearer access-token', [HTTP.HEADERS.X_SFDC_Session]: 'access-token' });
    expect(getHeaders(fetchMock, 0)).not.toHaveProperty('DPoP');
  });

  it('signs a new proof for the URL of every redirect hop', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(302, '', { Location: '/services/data/v66.0/moved' }))
      .mockResolvedValueOnce(respond(200, '{"ok":true}'));
    const apiRequest = getApiRequestFactoryFn(fetchMock as unknown as FetchFn)({ dpop: createFakeSigner() });

    await apiRequest({ sessionInfo: sessionInfo(), url: '/services/data/v66.0/original' });

    expect(getHeaders(fetchMock, 0).DPoP).toContain('/services/data/v66.0/original');
    expect(getHeaders(fetchMock, 1).DPoP).toContain('/services/data/v66.0/moved');
  });

  it('refreshes after a refused proof, then retries with the new token and the nonce the refresh returned', async () => {
    const dpop = createFakeSigner();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(401, '[{"message":"INVALID_AUTH_HEADER","errorCode":"INVALID_AUTH_HEADER"}]'))
      .mockResolvedValueOnce(respond(200, '{"ok":true}'));
    const refreshTokens = vi.fn(async () => {
      dpop.setNonce('fresh-nonce');
      return { accessToken: 'rotated-token', refreshToken: 'rotated-refresh' };
    });
    const apiRequest = getApiRequestFactoryFn(fetchMock as unknown as FetchFn)({ dpop, refreshTokens });

    await apiRequest({ sessionInfo: sessionInfo(), url: '/services/data/v66.0/limits' });

    expect(refreshTokens).toHaveBeenCalledTimes(1);
    expect(getHeaders(fetchMock, 1)).toMatchObject({
      Authorization: 'DPoP rotated-token',
      DPoP: `proof|GET|${instanceUrl}/services/data/v66.0/limits|rotated-token|fresh-nonce`,
    });
  });

  it('treats the SOAP fault for a refused proof as a reason to refresh, and signs the retried envelope again', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(respond(500, SOAP_DPOP_FAULT)).mockResolvedValueOnce(respond(200, '<Envelope/>'));
    const refreshTokens = vi.fn(async () => ({ accessToken: 'rotated-token', refreshToken: 'rotated-refresh' }));
    const apiRequest = getApiRequestFactoryFn(fetchMock as unknown as FetchFn)({ dpop: createFakeSigner(), refreshTokens });

    await apiRequest({ sessionInfo: sessionInfo(), url: '/services/Soap/m/66.0', method: 'POST', body: SOAP_ENVELOPE, outputType: 'soap' });

    expect(refreshTokens).toHaveBeenCalledTimes(1);
    const retriedBody = fetchMock.mock.calls[1][1].body as string;
    expect(retriedBody).toContain('<sessionId>rotated-token</sessionId>');
    expect(retriedBody).toContain(
      `<DpopProofHeader><proof>proof|POST|${instanceUrl}/services/Soap/m/66.0|rotated-token|no-nonce</proof></DpopProofHeader>`,
    );
    expect(retriedBody.match(/<DpopProofHeader>/g)).toHaveLength(1);
    expect(getHeaders(fetchMock, 1)).not.toHaveProperty('Authorization');
  });

  it('does not refresh on that SOAP fault for bearer tokens, where it is not an expired session', async () => {
    const fetchMock = vi.fn(async () => respond(500, SOAP_DPOP_FAULT));
    const refreshTokens = vi.fn();
    const apiRequest = getApiRequestFactoryFn(fetchMock as unknown as FetchFn)({ refreshTokens });

    await expect(
      apiRequest({ sessionInfo: sessionInfo(), url: '/services/Soap/m/66.0', method: 'POST', body: SOAP_ENVELOPE, outputType: 'soap' }),
    ).rejects.toThrow('INVALID_AUTH_HEADER');
    expect(refreshTokens).not.toHaveBeenCalled();
  });

  describe('Bulk API 1.0 proof scheme', () => {
    const createJob = (apiRequest: ReturnType<ReturnType<typeof getApiRequestFactoryFn>>) =>
      apiRequest({ sessionInfo: sessionInfo(), url: '/services/async/66.0/job', method: 'POST', body: '<jobInfo/>', outputType: 'xml' });

    it('signs for the http form of the URL', async () => {
      const fetchMock = vi.fn(async () => respond(201, BULK_JOB));

      await createJob(getApiRequestFactoryFn(fetchMock as unknown as FetchFn)({ dpop: createFakeSigner() }));

      expect(fetchMock).toHaveBeenCalledWith(`${instanceUrl}/services/async/66.0/job`, expect.anything());
      expect(getHeaders(fetchMock, 0).DPoP).toContain('|http://acme.my.salesforce.com/services/async/66.0/job|');
    });

    it('tries the other scheme before refreshing and remembers the one that worked', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(respond(400, BULK_AUTH_ERROR))
        .mockImplementation(async () => respond(201, BULK_JOB));
      const refreshTokens = vi.fn();
      const apiRequest = getApiRequestFactoryFn(fetchMock as unknown as FetchFn)({ dpop: createFakeSigner(), refreshTokens });

      await createJob(apiRequest);

      expect(getHeaders(fetchMock, 1).DPoP).toContain('|https://acme.my.salesforce.com/services/async/66.0/job|');
      expect(refreshTokens).not.toHaveBeenCalled();

      await createJob(apiRequest);
      expect(getHeaders(fetchMock, 2).DPoP).toContain('|https://acme.my.salesforce.com/services/async/66.0/job|');
    });

    it('refreshes when neither scheme is accepted, and keeps the original scheme', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(respond(400, BULK_AUTH_ERROR))
        .mockResolvedValueOnce(respond(400, BULK_AUTH_ERROR))
        .mockImplementation(async () => respond(201, BULK_JOB));
      const refreshTokens = vi.fn(async () => ({ accessToken: 'rotated-token', refreshToken: 'rotated-refresh' }));

      await createJob(getApiRequestFactoryFn(fetchMock as unknown as FetchFn)({ dpop: createFakeSigner(), refreshTokens }));

      expect(refreshTokens).toHaveBeenCalledTimes(1);
      expect(getHeaders(fetchMock, 2)).toMatchObject({ Authorization: 'DPoP rotated-token' });
      expect(getHeaders(fetchMock, 2).DPoP).toContain('|http://acme.my.salesforce.com/services/async/66.0/job|');
    });

    it('reports an error from the scheme that was accepted, without refreshing, and remembers that scheme', async () => {
      const invalidBatch = BULK_AUTH_ERROR.replace('InvalidSessionId', 'InvalidBatch').replace('Auth token invalid', 'Batch is empty');
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(respond(400, BULK_AUTH_ERROR))
        .mockResolvedValueOnce(respond(400, invalidBatch))
        .mockResolvedValueOnce(respond(201, BULK_JOB));
      const refreshTokens = vi.fn();
      const apiRequest = getApiRequestFactoryFn(fetchMock as unknown as FetchFn)({ dpop: createFakeSigner(), refreshTokens });

      await expect(createJob(apiRequest)).rejects.toThrow('Batch is empty');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(refreshTokens).not.toHaveBeenCalled();

      await createJob(apiRequest);
      expect(getHeaders(fetchMock, 2).DPoP).toContain('|https://acme.my.salesforce.com/services/async/66.0/job|');
    });

    it('does not send a write again when the response to the second attempt is lost', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(respond(400, BULK_AUTH_ERROR))
        .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }));
      const refreshTokens = vi.fn();

      await expect(
        createJob(getApiRequestFactoryFn(fetchMock as unknown as FetchFn)({ dpop: createFakeSigner(), refreshTokens })),
      ).rejects.toThrow('ECONNRESET');

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(refreshTokens).not.toHaveBeenCalled();
    });

    it('does not resend a streamed upload under the other scheme', async () => {
      const fetchMock = vi.fn(async () => respond(400, BULK_AUTH_ERROR));
      const apiRequest = getApiRequestFactoryFn(fetchMock as unknown as FetchFn)({ dpop: createFakeSigner() });
      const body = new ReadableStream<Uint8Array>();

      await expect(
        apiRequest({
          sessionInfo: { ...sessionInfo(), refreshToken: undefined },
          url: '/services/async/66.0/job/750/batch',
          method: 'POST',
          body,
          rawBody: true,
          outputType: 'xml',
        }),
      ).rejects.toThrow('Auth token invalid');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe('exchangeRefreshToken for DPoP-bound tokens', () => {
  const tokenUrl = `${instanceUrl}/services/oauth2/token`;

  it('sends a proof without a token hash and keeps the nonce from the response', async () => {
    const dpop = createFakeSigner();
    const fetchMock = vi.fn(async () => respond(200, '{"access_token":"a","refresh_token":"r"}', { 'DPoP-Nonce': 'nonce-1' }));

    await expect(exchangeRefreshToken(fetchMock as unknown as FetchFn, sessionInfo(), { dpop })).resolves.toEqual({
      access_token: 'a',
      refresh_token: 'r',
    });

    expect(getHeaders(fetchMock, 0).DPoP).toBe(`proof|POST|${tokenUrl}|no-token|no-nonce`);
    expect(dpop.getNonce()).toBe('nonce-1');
  });

  it('retries once with the nonce Salesforce asks for', async () => {
    const dpop = createFakeSigner();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(400, '{"error":"use_dpop_nonce"}', { 'DPoP-Nonce': 'nonce-2' }))
      .mockResolvedValueOnce(respond(200, '{"access_token":"a","refresh_token":"r"}'));

    await exchangeRefreshToken(fetchMock as unknown as FetchFn, sessionInfo(), { dpop });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getHeaders(fetchMock, 1).DPoP).toBe(`proof|POST|${tokenUrl}|no-token|nonce-2`);
  });

  it('reports a grant that is refused for another reason without retrying', async () => {
    const fetchMock = vi.fn(async () => respond(400, '{"error":"invalid_dpop_proof"}'));

    const error = await exchangeRefreshToken(fetchMock as unknown as FetchFn, sessionInfo(), { dpop: createFakeSigner() }).catch(
      (ex) => ex,
    );

    expect(error).toBeInstanceOf(RefreshTokenExchangeError);
    expect(error.oauthError).toBe('invalid_dpop_proof');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends no proof for bearer tokens', async () => {
    const fetchMock = vi.fn(async () => respond(200, '{"access_token":"a"}'));

    await exchangeRefreshToken(fetchMock as unknown as FetchFn, sessionInfo());

    expect(getHeaders(fetchMock, 0)).not.toHaveProperty('DPoP');
  });
});
